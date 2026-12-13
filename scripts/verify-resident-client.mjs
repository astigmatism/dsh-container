/** Deployment gate for the real model catalog, picker, effort control and inference. */
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { readSettings, residentClientExpectations } from './verify-router-contract.mjs';
import { launchVerificationBrowser, verificationSessionRow } from './verification-browser.mjs';
import { installVerificationOnboarding, clickVerificationTarget } from './verification-onboarding.mjs';
import { verificationPrompt, meterTokens } from './verification-inference.mjs';

const base = process.env.DSH_VERIFY_URL ?? 'http://127.0.0.1:3080';
const profile = process.env.DSH_PROFILE_ROOT ?? '/data/dsh/profiles/web';
const require = createRequire(`${profile}/package.json`);
const { chromium } = require('playwright-core');
const secret = process.env.DSH_BOOT_TOKEN ?? (await readFile('/run/dsh-backend-auth/launch-token', 'utf8')).trim();
const live = process.argv.includes('--live');
const settingsPath = process.env.DSH_VERIFY_SETTINGS ?? resolve(profile, '../../settings.yaml');
const { browser, close } = await launchVerificationBrowser(chromium);
const context = await browser.newContext();
const page = await context.newPage();
let sessionId;
let originalDefault;
let defaultSnapshot;
let lastVerificationDefault;
let fixture;
let workspaceId;
async function rpc(name, request = {}) {
  const method = name.includes('/') ? name : `session/${name}`;
  const response = await context.request.post(`${base}/api/${method}`, { data: {
    type: 'client-request', rpcId: randomUUID(), method,
    payload: { args: name.startsWith('settings/') ? request : name === 'modelCatalog' ? {} : name === 'list' ? { _request: request } : { request } },
  } });
  assert.equal(response.status(), 200, `${name}: HTTP status`);
  const { result } = await response.json();
  assert.equal(result.ok, true, `${name}: ${result.error?.message}`);
  return result.value;
}
// Deployments that also expose operator-configured providers (for example
// Claude via Bedrock) opt in with DSH_VERIFY_EXTRA_PROVIDERS=1. Each persisted
// non-resident provider must then be routable, and its picker group must list
// exactly its configured models in order. No paid inference is sent to them.
const verifyExtras = process.env.DSH_VERIFY_EXTRA_PROVIDERS === '1';
function extraProviders(settings, expected) {
  if (!verifyExtras) return [];
  return Object.entries(settings?.['llm-pi-ai']?.providers ?? {})
    .filter(([provider]) => !expected.some(row => row.provider === provider))
    .map(([provider, source]) => ({ provider, models: (source?.models ?? []).map(row => ({ id: row.id, name: row.name })) }));
}
function compareExtras(extras, catalog, expected) {
  for (const extra of extras) {
    assert.ok(extra.models.length > 0, `${extra.provider} declares at least one model`);
    assert.ok(catalog.routableProviders.includes(extra.provider), `${extra.provider} is routable`);
    const group = catalog.groups.find(candidate => candidate.id === extra.provider);
    assert.deepEqual(group?.models.map(model => model.id), extra.models.map(model => model.id), `${extra.provider} picker models match the profile`);
    for (const [index, model] of extra.models.entries()) {
      if (typeof model.name === 'string') assert.equal(group.models[index].name, model.name, `${extra.provider}/${model.id} display name`);
    }
  }
  if (verifyExtras) assert.equal(catalog.groups.length, expected.length + extras.length, 'no unconfigured provider groups');
}
function compareCatalog(expected, catalog) {
  // One router route carries every model that router publishes, so the
  // comparison is one group with N rows, not N groups of one.
  const routes = new Map();
  for (const row of expected) {
    if (!routes.has(row.provider)) routes.set(row.provider, []);
    routes.get(row.provider).push(row);
  }
  for (const [provider, rows] of routes) {
    const group = catalog.groups.find(candidate => candidate.id === provider);
    assert.ok(group, `${provider} is represented`);
    assert.equal(catalog.failures.some(f => f.id === provider), false);
    // A route stays routable while any one of its models can serve (§4, §5).
    assert.equal(catalog.routableProviders.includes(provider), rows.some(row => row.available),
      `${provider} routable only while a model of it can serve`);
    assert.deepEqual(group.models.map(model => ({ id: model.id, name: model.name, available: model.available !== false })),
      rows.map(row => ({ id: row.model, name: row.name, available: row.available })),
      `${provider} picker models match the catalog the router publishes`);
    for (const row of rows) {
      if (!row.available) continue;
      const model = group.models.find(candidate => candidate.id === row.model);
      assert.equal(model.reasoning?.defaultEffort, row.reasoningEffort, `${provider}/${row.model} default effort`);
    }
  }
}
/** The router may change state while this runs (docs/llm-router-contract.md):
 * wait until persisted states, the router and the served catalog agree. */
async function settledExpectations() {
  const deadline = Date.now() + 120000;
  const notices = new Set();
  for (;;) {
    try {
      const settings = await readSettings(settingsPath);
      const expected = await residentClientExpectations(settings, { live, log: notice => notices.add(notice) });
      // Offline fixtures have no router: discovery must still record a state for every model.
      if (!live) assert.ok(expected.every(row => row.recorded), 'discovery has recorded each resident state');
      const catalog = await rpc('modelCatalog');
      compareCatalog(expected, catalog);
      const extras = extraProviders(settings, expected);
      compareExtras(extras, catalog, expected);
      for (const notice of notices) console.log(notice);
      return { expected, catalog, extras };
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      notices.clear();
      await delay(2000);
    }
  }
}
try {
  await installVerificationOnboarding(page, base);
  await context.request.get(`${base}/?token=${encodeURIComponent(secret)}`);
  const { expected, catalog, extras } = await settledExpectations();
  originalDefault = catalog.default;
  defaultSnapshot = (await rpc('settings/describe')).namespaces.find(row => row.ns === 'agent-default-model');
  const available = expected.filter(row => row.available);
  // An opt-in service (`trial` by default) is listed in the catalog and picker and its
  // recorded state is checked, but verification never selects it: selecting a
  // model saves the next-request default, and only a human may put a session on
  // an opt-in service. It is never a default and never a fallback target.
  const selectable = available.filter(row => !row.optIn);
  const optInRows = available.filter(row => row.optIn);
  // A switching router accepts selection but makes requests wait; only
  // available models answer the live inference check.
  const servable = selectable.filter(row => row.status === 'available');
  if (optInRows.length) console.log(`${optInRows.map(row => `${row.model} (${row.name})`).join(', ')}: opt-in service is listed and state-checked above; verification never selects it or sends inference through it.`);
  if (!selectable.length) console.log(`No resident model is available for verification to select (${expected.map(row => row.name).join(', ')}); selection, effort and inference checks are skipped.`);
  else if (live && servable.length < selectable.length) console.log('A switching router is not asked for inference; its requests would wait.');
  fixture = await mkdtemp('/tmp/dsh-resident-verification-');
  const created = await rpc('workspace/create', { path: fixture });
  workspaceId = created.workspace.workspaceId;
  ({ sessionId } = await rpc('create', { workspaceId }));
  const first = selectable[0];
  if (first) lastVerificationDefault = (await rpc('selectModel', { sessionId, provider: first.provider, model: first.model, reasoningEffort: first.reasoningEffort })).selected;
  // The sidebar omits empty drafts. Materialize this isolated conversation
  // before opening its session-specific model controls. Offline image tests
  // intentionally have no inference endpoint; only live mode requires replies.
  const opening = 'Text-only verification. Do not use tools or access files. Reply with READY.';
  if (live && first?.status === 'available') await verificationPrompt({ rpc, sessionId, text: opening });
  else {
    await rpc('prompt', { sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: opening }] });
    await rpc('cancel', { sessionId });
  }
  const readyDeadline = Date.now() + (live ? 600000 : 90000);
  while ((await rpc('list')).items.find(item => item.sessionId === sessionId)?.running) {
    assert.ok(Date.now() < readyDeadline, 'verification session reached idle');
    await delay(1000);
  }
  const title = `Resident model verification ${sessionId.slice(-8)}`;
  await rpc('rename', { sessionId, title });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  const group = page.getByRole('treeitem').filter({ has: page.getByText(created.workspace.title, { exact: true }) }).first();
  const sessionRow = verificationSessionRow(page, title);
  // Workspace restoration can expand the most recent group while the browser
  // connects. Re-read its state instead of racing that restoration with one
  // blind toggle, and click the label rather than the row's action buttons.
  const navigationDeadline = Date.now() + 30000;
  while (true) {
    assert.ok(Date.now() < navigationDeadline, 'verification session is accessible in its workspace');
    try {
      if (await sessionRow.isVisible()) { await clickVerificationTarget(page, sessionRow, { timeout: 500 }); break; }
      if (await group.count() && await group.getAttribute('aria-expanded') === 'false') {
        await clickVerificationTarget(page, group.getByText(created.workspace.title, { exact: true }), { timeout: 500 });
      }
    } catch (error) { if (error.name !== 'TimeoutError') throw error; }
    await delay(100);
  }
  await page.waitForSelector('[data-composer-input]');
  const trigger = page.getByRole('button', { name: /^Select model/ });
  await clickVerificationTarget(page, trigger);
  await clickVerificationTarget(page, page.getByRole('menuitem', { name: /^Model/ }));
  // The router contract takes a published title verbatim and never renames to
  // break a tie, so two models may publish one title and one title may address
  // more than one picker option. Require exactly one option per model published
  // under that title, and check the availability of every option carrying it.
  const titles = new Map();
  for (const row of expected) {
    if (!titles.has(row.name)) titles.set(row.name, []);
    titles.get(row.name).push(row);
  }
  for (const [name, rows] of titles) {
    const options = page.getByRole('menuitemradio', { name, exact: true });
    await options.first().waitFor();
    const rendered = await options.all();
    assert.equal(rendered.length, rows.length, `one picker option per model published as "${name}"`);
    const disabled = (await Promise.all(rendered.map(option => option.isDisabled()))).sort();
    assert.deepEqual(disabled, rows.map(row => !row.available).sort(), `"${name}" picker availability`);
  }
  const extraNames = extras.flatMap(extra => catalog.groups.find(group => group.id === extra.provider).models.map(model => model.name));
  if (extraNames.length) {
    const pickerNames = await page.getByRole('menuitemradio').allTextContents();
    assert.deepEqual(pickerNames.filter(name => !expected.some(row => row.name === name)), extraNames, 'configured extra models in the rendered picker');
  }
  await clickVerificationTarget(page, trigger);
  if (first) {
    await clickVerificationTarget(page, trigger);
    await clickVerificationTarget(page, page.getByRole('menuitem', { name: /^Effort/ }));
    assert.deepEqual(await page.getByRole('menuitemradio').allTextContents(), ['Off', 'Minimal', 'Low', 'Medium', 'High', 'Xhigh', 'Max']);
    await clickVerificationTarget(page, trigger);
  }
  console.log(`Live Harness catalog and rendered picker include ${expected.map(row => row.name).join(' and ')}${extraNames.length ? ` plus ${extraNames.length} configured ${extras.map(row => row.provider).join(', ')} models` : ''}, with a separate effort control.`);
  // Model selection saves the next-request preference asynchronously. Verify
  // both choices and distinct reasoning settings survive browser reconnection.
  for (const [index, choice] of selectable.entries()) {
    const selection = { provider: choice.provider, model: choice.model, reasoningEffort: index ? 'high' : 'off' };
    assert.deepEqual((await rpc('selectModel', { sessionId, ...selection })).selected, selection);
    lastVerificationDefault = selection;
    const deadline = Date.now() + 15000;
    while (!isDeepStrictEqual((await rpc('modelCatalog')).default, selection)) {
      assert.ok(Date.now() < deadline, 'model and reasoning default persisted'); await delay(100);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-composer-input]');
    assert.deepEqual((await rpc('modelCatalog')).default, selection);
  }
  console.log('Available model selections and separate reasoning preferences survived browser reconnection.');
  if (live) {
    for (const [index, choice] of servable.entries()) {
      lastVerificationDefault = (await rpc('selectModel', { sessionId, provider: choice.provider, model: choice.model, reasoningEffort: 'medium' })).selected;
      const marker = `RESIDENT_${index}_${randomUUID().slice(0, 8)}`;
      await verificationPrompt({ rpc, sessionId, expectedText: marker, text:
        `Text-only model acceptance check. Do not use tools or access files. Reply with exactly ${marker} and no other text.` });
      const meter = page.getByRole('button', { name: /% of context used/ });
      await clickVerificationTarget(page, meter);
      const capacity = meterTokens(choice.contextWindow);
      await page.getByRole('dialog').filter({ hasText: `/ ${capacity}` }).waitFor();
      await page.keyboard.press('Escape');
      console.log(`${choice.name}: live application inference and durable session continuation passed.`);
    }
  }
} catch (error) {
  console.error(String(error?.stack ?? error).split(secret).join('<redacted>'));
  process.exitCode = 1;
} finally {
  if (sessionId) {
    await rpc('cancel', { sessionId }).catch(() => {});
    // Restore raw user-layer fields, including an unavailable default. Do not
    // overwrite a concurrent user's choice or route through selectModel here.
    if (defaultSnapshot && lastVerificationDefault) {
      const current = (await rpc('modelCatalog')).default;
      if (isDeepStrictEqual(current, lastVerificationDefault)) {
        await rpc('settings/mutate', { ns: 'agent-default-model', ops:
          ['provider', 'model', 'reasoningEffort'].map(key => Object.hasOwn(defaultSnapshot.user ?? {}, key)
            ? { op: 'set', path: [key], value: defaultSnapshot.user[key] } : { op: 'unset', path: [key] }) });
      }
    }
    await rpc('workspace/archiveSession', { sessionId }).catch(() => {});
  }
  if (workspaceId) await rpc('workspace/delete', { workspaceId }).catch(() => {});
  if (fixture) await rm(fixture, { recursive: true, force: true });
  await page.unrouteAll({ behavior: 'wait' });
  await close();
}
