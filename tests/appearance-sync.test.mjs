import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'node:module';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// The platform schema, zod, and storage-domain packages are runtime imports of
// the host half; see the resolver and stubs for why they are faked here.
register('./appearance-sync.resolve.mjs', import.meta.url);

const repo = new URL('../', import.meta.url);
const plugin = new URL('seed/profile/plugins/dsh-appearance-sync/', repo);
const hostModule = await import(new URL('index.js', plugin).href);

/* ------------------------------------------------------------------ *
 * Fixtures                                                            *
 * ------------------------------------------------------------------ */

/** A real PNG's first bytes, for MIME sniffing assertions. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0, 0, 0, 0]);

/** The stock settings shape dsh-ui-appearance 0.1.32 starts from. */
const stockSettings = () => ({
  accent: '', background: '', panel: '', input: '', text: '', border: '', preset: '',
  light: { accent: '', background: '', panel: '', input: '', text: '', border: '', preset: '' },
  dark: { accent: '', background: '', panel: '', input: '', text: '', border: '', preset: '' },
  backgroundImage: '', backgroundVideo: '', imageDark: false,
  backgroundOpacity: 1, backgroundBlur: 0, scrim: 0, surfaceAlpha: 1, sidebarAlpha: 1,
  modalAlpha: 1, popoverAlpha: 1, inputAlpha: 1, codeAlpha: 1, sidebarOpaque: true,
  glassBlur: 0, emphasisAlpha: 0.22,
});

const themed = (overrides) => ({ ...stockSettings(), ...overrides });

/* ------------------------------------------------------------------ *
 * Host half                                                           *
 * ------------------------------------------------------------------ */

/**
 * A storage-domain stand-in with one global slot: `get` serves the current
 * record, `set` replaces it. The real facility validates against the zod
 * schema and orders writes on a chain; the tests drive the plugin's own
 * CAS, so neither is needed here.
 */
function fakeStorageDomain(initial) {
  let state = initial ?? { format: 1, revision: 0, updatedAt: 0, settings: null };
  const writes = [];
  const domain = {
    global: {
      get: () => state,
      set: async (value) => { writes.push(value); state = value; },
    },
    table: () => { throw new Error('the domain declares no tables'); },
    close: async () => {},
  };
  return {
    open: async () => domain,
    state: () => state,
    writes,
    force: (next) => { state = next; },
  };
}

/**
 * The host half against fakes: a real media directory under a temp root, a
 * recorded logger, and the registered routes reachable through `call`.
 */
async function fakeHost({ domain = fakeStorageDomain(), config = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'appearance-sync-test-'));
  const routes = new Map();
  const warnings = [];
  const ctx = {
    effect: (fn) => fn(),
    get: (serviceName) => (serviceName === 'dshHomePath'
      ? (...segments) => join(root, ...segments)
      : undefined),
    logger: { warn: (message) => warnings.push(String(message)) },
    connection: {
      fetch: {
        register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); },
      },
    },
    storageDomain: domain,
  };
  hostModule.apply(ctx, config);
  // The startup reconciliation runs on a microtask after apply; let it finish
  // against whatever the directory holds before a test touches files.
  await settleHost();
  return {
    routes,
    warnings,
    mediaRoot: join(root, 'appearance-sync-media'),
    domain,
    mediaFiles: async () => (await readdir(join(root, 'appearance-sync-media'))).sort(),
    writeMedia: async (key, bytes) => writeFile(join(root, 'appearance-sync-media', key), bytes),
    call: async (path, { method = 'GET', headers = {}, ...rest } = {}) => {
      const route = routes.get(path.split('?')[0]);
      assert.ok(route, `route registered: ${path}`);
      assert.ok(route.methods.includes(method), `${method} allowed on ${path}`);
      const response = await route.fetch(new Request(`https://harness.test${path}`, { method, headers, ...rest }));
      const type = response.headers.get('content-type') || '';
      const body = type.includes('json') ? await response.json() : await response.arrayBuffer();
      return { status: response.status, body, headers: response.headers };
    },
    close: async () => rm(root, { recursive: true, force: true }),
  };
}

const STATE = '/api/appearance-sync/state';
const SETTINGS = '/api/appearance-sync/settings';
const MEDIA = '/api/appearance-sync/media';

test('the host half registers its routes, domain, and config', async () => {
  assert.equal(hostModule.name, 'appearance-sync');
  assert.deepEqual(hostModule.inject, ['connection', 'storageDomain']);
  const host = await fakeHost();
  for (const [path, methods] of [[STATE, ['GET']], [SETTINGS, ['POST']], [MEDIA, ['GET', 'POST']]]) {
    const route = host.routes.get(path);
    assert.ok(route, `route registered: ${path}`);
    assert.deepEqual([...route.methods].sort(), [...methods].sort(), `${path} methods`);
    assert.equal(route.requestBody, 'buffered', `${path} presents its request body`);
  }
  const spec = hostModule.AppearanceDomain;
  assert.equal(spec.name, 'appearance_sync');
  assert.equal(spec.version, 1);
  assert.deepEqual(spec.tables, {});
  assert.equal(spec.global.initial.format, 1);
  assert.equal(spec.global.initial.revision, 0);
  assert.equal(spec.global.initial.settings, null);
  await host.close();
});

test('state reports the empty record and the media index', async () => {
  const host = await fakeHost();
  await host.writeMedia('keepme-abc123', PNG);
  const response = await host.call(STATE);
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.revision, 0);
  assert.equal(response.body.settings, null);
  assert.deepEqual(response.body.mediaKeys, ['keepme-abc123']);
  await host.close();
});

test('a settings write lands by CAS, bumps the revision, and collects orphans', async () => {
  const host = await fakeHost();
  const settings = themed({ accent: '#ff0000', backgroundImage: 'newkey-1' });
  await host.writeMedia('newkey-1', PNG);
  await host.writeMedia('orphan-2', JPEG);
  const response = await host.call(SETTINGS, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 0, settings }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.revision, 1);
  assert.deepEqual(host.domain.state().settings, settings);
  assert.equal(host.domain.state().revision, 1);
  // The referenced key survives; the orphan is collected; the write is durable.
  // Collection is fire-and-forget after the durable write, so let it land.
  await settleHost();
  assert.deepEqual(await host.mediaFiles(), ['newkey-1']);
  assert.equal(host.domain.writes.length, 1);
  await host.close();
});

test('a stale base revision is refused with the current record attached', async () => {
  const domain = fakeStorageDomain();
  domain.force({ format: 1, revision: 3, updatedAt: 123, settings: themed({ accent: '#00ff00' }) });
  const host = await fakeHost({ domain });
  await host.writeMedia('someone-else-1', PNG);
  const response = await host.call(SETTINGS, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 1, settings: themed({ accent: '#ff0000' }) }),
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.code, 'conflict');
  assert.equal(response.body.revision, 3);
  assert.equal(response.body.settings.accent, '#00ff00');
  assert.deepEqual(response.body.mediaKeys, ['someone-else-1']);
  // Nothing was written: the record stands exactly as it was.
  assert.equal(host.domain.state().revision, 3);
  assert.equal(host.domain.writes.length, 0);
  await host.close();
});

test('malformed settings bodies are refused before the domain is touched', async () => {
  const host = await fakeHost();
  const cases = [
    { baseRevision: 'zero', settings: {} },
    { baseRevision: -1, settings: {} },
    { baseRevision: 1.5, settings: {} },
    { settings: {} },
    { baseRevision: 0, settings: [] },
    { baseRevision: 0, settings: null },
  ];
  for (const body of cases) {
    const response = await host.call(SETTINGS, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  const broken = await host.call(SETTINGS, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
  });
  assert.equal(broken.status, 400);
  assert.equal(host.domain.writes.length, 0);
  await host.close();
});

test('an oversized settings body is refused', async () => {
  const host = await fakeHost({ config: { maxSettingsBytes: 64 } });
  // The route allows the nominal cap plus a small parse headroom; go past it.
  const response = await host.call(SETTINGS, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 0, settings: { filler: 'x'.repeat(9000) } }),
  });
  assert.equal(response.status, 413);
  await host.close();
});

test('media uploads validate the key, the size, and store the bytes atomically', async () => {
  const host = await fakeHost();
  const uploaded = await host.call(`${MEDIA}?key=good-key_1`, { method: 'POST', body: PNG });
  assert.equal(uploaded.status, 200);
  assert.equal(uploaded.body.ok, true);
  assert.equal(uploaded.body.key, 'good-key_1');
  assert.equal(uploaded.body.size, PNG.length);
  assert.deepEqual(new Uint8Array(await readFile(join(host.mediaRoot, 'good-key_1'), undefined)), PNG);

  for (const key of ['../escape', 'a/b', '', 'x'.repeat(65), 'key with space']) {
    const refused = await host.call(`${MEDIA}?key=${encodeURIComponent(key)}`, { method: 'POST', body: PNG });
    assert.equal(refused.status, 400, JSON.stringify(key));
  }
  const empty = await host.call(`${MEDIA}?key=empty-one`, { method: 'POST', body: new Uint8Array(0) });
  assert.equal(empty.status, 400);
  assert.equal((await host.mediaFiles()).includes('empty-one'), false);

  const small = await fakeHost({ config: { maxMediaBytes: 8 } });
  const tooLarge = await small.call(`${MEDIA}?key=big-one`, { method: 'POST', body: new Uint8Array(32) });
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(await small.mediaFiles(), []);
  await small.close();
  await host.close();
});

test('media serves with a sniffed type, and 404s a missing blob', async () => {
  const host = await fakeHost();
  const cases = [
    ['sniff-png', PNG, 'image/png'],
    ['sniff-jpeg', JPEG, 'image/jpeg'],
    ['sniff-gif', GIF, 'image/gif'],
    ['sniff-webp', WEBP, 'image/webp'],
    ['sniff-mp4', MP4, 'video/mp4'],
    ['sniff-webm', WEBM, 'video/webm'],
    ['sniff-ogg', OGG, 'video/ogg'],
    ['sniff-unknown', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'application/octet-stream'],
  ];
  for (const [key, bytes, mime] of cases) await host.writeMedia(key, bytes);
  for (const [key, , mime] of cases) {
    const response = await host.call(`${MEDIA}?key=${key}`);
    assert.equal(response.status, 200, key);
    assert.equal(response.headers.get('content-type'), mime, key);
    assert.equal(response.headers.get('content-length'), String((await readFile(join(host.mediaRoot, key))).length));
    assert.equal(response.headers.get('cache-control'), 'private, max-age=3600');
    assert.deepEqual(new Uint8Array(response.body), new Uint8Array(await readFile(join(host.mediaRoot, key))));
  }
  const missing = await host.call(`${MEDIA}?key=nothing-here`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'not-found');
  const badKey = await host.call(`${MEDIA}?key=../etc/passwd`);
  assert.equal(badKey.status, 400);
  await host.close();
});

test('startup reconciliation sweeps orphans and stale temp files, keeps referenced keys', async () => {
  const domain = fakeStorageDomain();
  domain.force({
    format: 1, revision: 4, updatedAt: 456,
    settings: themed({ backgroundImage: 'current-1', backgroundVideo: 'clip-1' }),
  });
  const host = await fakeHost({ domain });
  // Written directly, after apply(): the reconciliation the apply started saw
  // an empty directory, so these stand in for a crash's leftovers. Re-apply is
  // not the path; a second host on the same root is. Instead, assert the
  // reconciliation of a fresh host below, after seeding the directory first.
  await host.writeMedia('current-1', PNG);
  await host.writeMedia('clip-1', MP4);
  await host.writeMedia('orphan-2', GIF);
  await host.writeMedia('orphan-3.tmp-11111111-2222-3333-4444-555555555555', JPEG);
  const rehost = await fakeHostOn(host, { domain });
  await settleHost(rehost);
  assert.deepEqual(await rehost.mediaFiles(), ['clip-1', 'current-1']);
  await rehost.close();
  await host.close();
});

/** A second host instance over the same media root: the startup path again. */
async function fakeHostOn(first, { domain }) {
  const root = first.mediaRoot.slice(0, -'appearance-sync-media'.length - 1);
  const routes = new Map();
  const warnings = [];
  const ctx = {
    effect: (fn) => fn(),
    get: (serviceName) => (serviceName === 'dshHomePath'
      ? (...segments) => join(root, ...segments)
      : undefined),
    logger: { warn: (message) => warnings.push(String(message)) },
    connection: {
      fetch: {
        register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); },
      },
    },
    storageDomain: domain ?? fakeStorageDomain(),
  };
  hostModule.apply(ctx, {});
  return {
    routes, warnings,
    mediaRoot: first.mediaRoot,
    domain: domain ?? fakeStorageDomain(),
    mediaFiles: first.mediaFiles,
    call: first.call,
    close: async () => rm(root, { recursive: true, force: true }),
  };
}

/** Let pending host-side promises (domain open, reconciliation) run. */
const settleHost = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => { setTimeout(resolve, 0); });
};

test('an unavailable domain degrades to storage-unavailable, never a crash', async () => {
  const failing = { open: async () => { throw new Error('medium unreadable'); } };
  const host = await fakeHost({ domain: failing });
  const state = await host.call(STATE);
  assert.equal(state.status, 503);
  assert.equal(state.body.code, 'storage-unavailable');
  const write = await host.call(SETTINGS, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: 0, settings: {} }),
  });
  assert.equal(write.status, 503);
  assert.equal(host.warnings.length >= 1, true, 'the failure is warned about host-side');
  await host.close();
});

test('the media root falls back to DSH_HOME without the dshHomePath service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'appearance-sync-home-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    const routes = new Map();
    const ctx = {
      effect: (fn) => fn(),
      get: () => undefined,
      logger: { warn: () => {} },
      connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => {}; } } },
      storageDomain: fakeStorageDomain(),
    };
    hostModule.apply(ctx, {});
    assert.equal((await readdir(join(root, 'appearance-sync-media'))).length, 0, 'the fallback root is created');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * Browser half                                                        *
 * ------------------------------------------------------------------ */

const settle = async () => {
  for (let i = 0; i < 60; i += 1) await new Promise((resolve) => { setTimeout(resolve, 0); });
};

const waitFor = async (predicate, description) => {
  for (let i = 0; i < 100 && predicate() !== true; i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  }
  assert.equal(predicate(), true, description);
};

/**
 * A minimal browser: enough localStorage, IndexedDB (with `get`, which the
 * appearance plugin's records require), DOM, timers, and fetch to run the
 * client. Its fetch is wired to a real host instance's routes, so a client
 * test exercises the whole loop — client, routes, CAS, and media directory —
 * in one process.
 */
function fakeBrowser({ host, appearance, rawAppearance, syncState, images = {}, videos = {} }) {
  const storage = new Map();
  if (rawAppearance !== undefined) storage.set('dsh-ui-appearance.settings', rawAppearance);
  else if (appearance !== undefined) storage.set('dsh-ui-appearance.settings', JSON.stringify(appearance));
  if (syncState !== undefined) storage.set('dsh-appearance-sync.state', JSON.stringify(syncState));

  const databases = new Map();
  const db = (name) => {
    if (!databases.has(name)) databases.set(name, new Map());
    return databases.get(name);
  };
  const stores = db('dsh-ui-appearance');
  stores.set('images', new Map(Object.entries(images)));
  stores.set('videos', new Map(Object.entries(videos)));

  const dispatched = [];
  const timers = [];
  const listeners = new Map();
  const docListeners = new Map();
  const fetchLog = [];
  let fetchInterceptor = null;
  let nextTimerId = 1;

  const fetchImpl = async (input, options) => {
    const url = new URL(String(input), 'https://harness.test');
    const method = (options?.method ?? 'GET').toUpperCase();
    fetchLog.push({ path: url.pathname, method, key: url.searchParams.get('key') });
    if (fetchInterceptor !== null) await fetchInterceptor(url.pathname, method);
    const route = host.routes.get(url.pathname);
    assert.ok(route, `the client calls a registered route: ${url.pathname}`);
    assert.ok(route.methods.includes(method), `${method} allowed on ${url.pathname}`);
    return route.fetch(new Request(url.href, options));
  };

  /** One IndexedDB request, delivered through the host's promise jobs. */
  const deferred = (run) => {
    const box = {};
    Promise.resolve().then(() => {
      try {
        box.result = run();
        box.onsuccess?.();
      } catch (error) {
        box.onerror?.(error);
      }
    });
    return box;
  };

  const context = {
    console,
    Blob,
    Uint8Array,
    Math, Date, JSON, Number, String, Boolean, Object, Array, Set, Map, Promise,
    Error, TypeError, RangeError, RegExp,
    parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent,
    setTimeout: (fn, ms) => { const id = nextTimerId++; timers.push({ id, fn, ms: ms ?? 0, interval: null }); return id; },
    clearTimeout: (id) => { const at = timers.findIndex((t) => t.id === id); if (at >= 0) timers.splice(at, 1); },
    setInterval: (fn, ms) => { const id = nextTimerId++; timers.push({ id, fn, ms: ms ?? 0, interval: ms ?? 0 }); return id; },
    clearInterval: (id) => { const at = timers.findIndex((t) => t.id === id); if (at >= 0) timers.splice(at, 1); },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: (key) => { storage.delete(key); },
    },
    indexedDB: {
      open(name) {
        const database = db(name);
        const storeOf = (store) => {
          if (!database.has(store)) database.set(store, new Map());
          return database.get(store);
        };
        return {
          result: {
            close: () => {},
            objectStoreNames: { contains: (store) => database.has(store) },
            createObjectStore: (store) => { storeOf(store); },
            transaction: (store) => ({
              objectStore: () => ({
                put: (value, key) => deferred(() => { storeOf(store).set(key, value); }),
                get: (key) => deferred(() => storeOf(store).get(key)),
                delete: (key) => deferred(() => storeOf(store).delete(key)),
              }),
              set oncomplete(fn) { Promise.resolve().then(fn); },
              set onerror(_fn) {},
            }),
          },
          set onsuccess(fn) { Promise.resolve().then(fn); },
          set onerror(_fn) {},
          set onupgradeneeded(_fn) {},
        };
      },
    },
    document: {
      visibilityState: 'visible',
      addEventListener: (type, handler) => { docListeners.set(type, handler); },
      removeEventListener: (type) => { docListeners.delete(type); },
    },
    StorageEvent: class StorageEvent {
      constructor(type, init) { this.type = type; Object.assign(this, init); dispatched.push(init?.key); }
    },
    fetch: fetchImpl,
    addEventListener: (type, handler) => { listeners.set(type, handler); },
    removeEventListener: (type) => { listeners.delete(type); },
    __ModuleLoader__: {
      loaded: new Map(),
      load(module) { this.loaded.set(module.id, module.factory); },
    },
  };
  context.window = context;
  context.globalThis = context;

  runInNewContext(readFileSync(new URL('client.js', plugin)), context, { filename: 'client.js' });
  const factory = context.__ModuleLoader__.loaded.get('dsh-appearance-sync');
  assert.ok(factory, 'the client registers itself with the module loader');

  const descriptor = factory(() => assert.fail('the client requires no platform modules'));
  assert.equal(descriptor.name, 'dsh-appearance-sync');
  // Cross-realm: the VM's Array has its own prototype, so compare by length.
  assert.equal(descriptor.inject.length, 0);
  descriptor.apply({ effect: (fn) => fn() });

  return {
    context,
    storage,
    timers,
    listeners,
    docListeners,
    dispatched,
    fetchLog,
    setFetchInterceptor: (fn) => { fetchInterceptor = fn; },
    appearanceSettings: () => JSON.parse(storage.get('dsh-ui-appearance.settings') ?? 'null'),
    rawAppearance: () => storage.get('dsh-ui-appearance.settings') ?? null,
    syncState: () => JSON.parse(storage.get('dsh-appearance-sync.state') ?? 'null'),
    imageRecords: () => stores.get('images'),
    videoRecords: () => stores.get('videos'),
    fireStorage: (key = 'dsh-ui-appearance.settings') => {
      const handler = listeners.get('storage');
      assert.ok(handler, 'the client listens for storage events');
      handler({ key });
    },
    /** Run every pending one-shot timer whose delay is at most maxMs, once. */
    fireTimers: async (maxMs = Infinity) => {
      const pending = timers.filter((t) => t.interval === null && t.ms <= maxMs);
      for (const t of pending) {
        const at = timers.indexOf(t);
        if (at >= 0) timers.splice(at, 1);
        t.fn();
      }
      await settle();
    },
    /** Run the local-change interval once (it stays armed, as in a browser). */
    fireIntervals: async () => {
      for (const t of timers.filter((entry) => entry.interval !== null)) t.fn();
      await settle();
    },
    /** Fire the debounced tick the client schedules after a local change. */
    fireDebounced: async () => {
      const pending = timers.filter((t) => t.interval === null && t.ms === 1500);
      for (const t of pending) {
        const at = timers.indexOf(t);
        if (at >= 0) timers.splice(at, 1);
        t.fn();
      }
      await settle();
    },
  };
}

test('the client seeds an unseeded deployment: background bytes first, then settings', async () => {
  const host = await fakeHost();
  const browser = fakeBrowser({
    host,
    appearance: themed({ accent: '#ff0000', backgroundImage: 'upload-1', imageDark: true }),
    images: { 'upload-1': { data: new Blob([PNG]), name: 'photo.png' } },
  });
  await browser.fireTimers();
  await waitFor(() => host.domain.state().revision === 1, 'the seed write lands');

  const order = browser.fetchLog.map((entry) => `${entry.method} ${entry.path}`);
  assert.deepEqual(order, ['GET /api/appearance-sync/state', 'POST /api/appearance-sync/media', 'POST /api/appearance-sync/settings'],
    'the background is uploaded before the settings that reference it');
  assert.deepEqual(host.domain.state().settings, browser.appearanceSettings());
  assert.deepEqual(await host.mediaFiles(), ['upload-1']);
  assert.equal(browser.syncState().revision, 1);
  await host.close();
});

test('a stock browser never seeds, not even an older settings shape', async () => {
  const host = await fakeHost();
  const stock = fakeBrowser({ host, appearance: stockSettings() });
  await stock.fireTimers();
  assert.equal(host.domain.state().settings, null, 'defaults do not seed');
  assert.deepEqual(stock.fetchLog.map((entry) => entry.method), ['GET']);

  // An older shape missing fields the current defaults carry is still stock.
  const older = stockSettings();
  delete older.emphasisAlpha;
  delete older.glassBlur;
  delete older.dark;
  const legacyStock = fakeBrowser({ host, appearance: older });
  await legacyStock.fireTimers();
  assert.equal(host.domain.state().settings, null, 'an older stock shape does not seed');
  await host.close();
});

test('a browser with no local section adopts the server record with its background', async () => {
  const host = await fakeHost();
  const settings = themed({ accent: '#00ff00', backgroundImage: 'shared-1' });
  host.domain.force({ format: 1, revision: 2, updatedAt: 999, settings });
  await host.writeMedia('shared-1', PNG);
  const browser = fakeBrowser({ host });
  await browser.fireTimers();
  await waitFor(() => browser.appearanceSettings() !== null, 'the server record is adopted');

  assert.deepEqual(browser.appearanceSettings(), settings);
  assert.equal(browser.syncState().revision, 2);
  assert.ok(browser.dispatched.includes('dsh-ui-appearance.settings'), 'the appearance plugin is woken');
  const record = browser.imageRecords().get('shared-1');
  assert.ok(record, 'the background bytes land in the appearance plugin\'s image store');
  assert.equal(record.name, 'synced');
  assert.equal(record.data.size, PNG.length);
  await host.close();
});

test('a local edit is pushed after a debounced change notice', async () => {
  const host = await fakeHost();
  const before = themed({ accent: '#000000' });
  host.domain.force({ format: 1, revision: 1, updatedAt: 100, settings: before });
  const browser = fakeBrowser({ host, appearance: before, syncState: { revision: 1 } });
  await browser.fireTimers();
  assert.equal(host.domain.state().revision, 1, 'an unchanged browser writes nothing');

  // The user changes the accent in this tab; a same-tab commit makes no
  // storage event, so the client's local-change interval is what notices.
  const after = themed({ accent: '#ff0000' });
  browser.storage.set('dsh-ui-appearance.settings', JSON.stringify(after));
  await browser.fireIntervals();
  await browser.fireDebounced();
  await waitFor(() => host.domain.state().revision === 2, 'the edit lands');
  assert.deepEqual(host.domain.state().settings, after);
  assert.equal(browser.syncState().revision, 2);
  await host.close();
});

test('a concurrent write resolves last-write-wins by one re-push', async () => {
  const host = await fakeHost();
  const mine = themed({ accent: '#ff0000' });
  host.domain.force({ format: 1, revision: 1, updatedAt: 100, settings: themed({ accent: '#000000' }) });
  const browser = fakeBrowser({ host, appearance: mine, syncState: { revision: 1 } });

  // Between this client's read and its write, another browser's record lands.
  let landed = false;
  browser.setFetchInterceptor(async (path) => {
    if (path === '/api/appearance-sync/settings' && landed === false) {
      landed = true;
      host.domain.force({
        format: 1, revision: 2, updatedAt: 101,
        settings: themed({ accent: '#0000ff', backgroundBlur: 7 }),
      });
    }
  });
  await browser.fireTimers();
  await waitFor(() => host.domain.state().revision === 3, 'the re-push lands');
  assert.deepEqual(host.domain.state().settings, mine, 'the re-pushed content wins');
  const writes = browser.fetchLog.filter((entry) => entry.path === '/api/appearance-sync/settings');
  assert.equal(writes.length, 2, 'exactly one retry, no more');
  await host.close();
});

test('an identical concurrent write merges without a second push', async () => {
  const host = await fakeHost();
  const shared = themed({ accent: '#ff0000' });
  host.domain.force({ format: 1, revision: 1, updatedAt: 100, settings: themed({ accent: '#000000' }) });
  const browser = fakeBrowser({ host, appearance: shared, syncState: { revision: 1 } });

  let landed = false;
  browser.setFetchInterceptor(async (path) => {
    if (path === '/api/appearance-sync/settings' && landed === false) {
      landed = true;
      // Another tab of the same browser pushed the very same content.
      host.domain.force({ format: 1, revision: 2, updatedAt: 101, settings: shared });
    }
  });
  await browser.fireTimers();
  await waitFor(() => browser.syncState().revision === 2, 'the client adopts the merged revision');
  const writes = browser.fetchLog.filter((entry) => entry.path === '/api/appearance-sync/settings');
  assert.equal(writes.length, 1, 'no re-push for identical content');
  assert.deepEqual(host.domain.state().settings, shared);
  await host.close();
});

test('an unreachable host keeps the local theme and recovers silently', async () => {
  const host = await fakeHost();
  const settings = themed({ accent: '#ff0000' });
  host.domain.force({ format: 1, revision: 1, updatedAt: 100, settings });
  const browser = fakeBrowser({ host, appearance: settings, syncState: { revision: 1 } });

  // The harness is down: every fetch rejects.
  browser.setFetchInterceptor(async () => { throw new TypeError('Failed to fetch'); });
  await browser.fireTimers();
  await settle();
  assert.deepEqual(browser.appearanceSettings(), settings, 'the local theme is untouched');

  // An edit made while the host is down stays pending, locally.
  const edited = themed({ accent: '#00ff00' });
  browser.storage.set('dsh-ui-appearance.settings', JSON.stringify(edited));
  await browser.fireIntervals();
  await browser.fireDebounced();
  assert.deepEqual(browser.appearanceSettings(), edited, 'the offline edit is kept locally');
  assert.equal(host.domain.state().revision, 1, 'nothing reached the host');

  // The harness returns; the pending edit lands on the next pass.
  browser.setFetchInterceptor(null);
  await browser.fireTimers();
  await waitFor(() => host.domain.state().revision === 2, 'the pending edit lands on recovery');
  assert.deepEqual(host.domain.state().settings, edited);
  await host.close();
});

test('a background the server lost is re-uploaded from any browser holding it', async () => {
  const host = await fakeHost();
  const key = 'lost-1';
  const settings = themed({ backgroundImage: key });
  host.domain.force({ format: 1, revision: 1, updatedAt: 100, settings });
  // The media file is gone (a reset, a crash); the settings still reference it.
  const browser = fakeBrowser({
    host,
    appearance: settings,
    syncState: { revision: 1 },
    images: { [key]: { data: new Blob([PNG]), name: 'photo.png' } },
  });
  await browser.fireTimers();
  for (let i = 0; i < 100 && !(await host.mediaFiles()).includes(key); i += 1) await settle();
  assert.ok((await host.mediaFiles()).includes(key), 'the background is re-uploaded');
  assert.deepEqual((await host.mediaFiles()), [key]);
  const uploads = browser.fetchLog.filter((entry) => entry.path === '/api/appearance-sync/media');
  assert.equal(uploads.length, 1);
  const writes = browser.fetchLog.filter((entry) => entry.path === '/api/appearance-sync/settings');
  assert.equal(writes.length, 0, 'healing media does not rewrite the settings');
  await host.close();
});

test('cleared site data re-adopts the shared record', async () => {
  const host = await fakeHost();
  const settings = themed({ accent: '#ff00ff', backgroundImage: 'shared-2' });
  host.domain.force({ format: 1, revision: 1, updatedAt: 100, settings });
  await host.writeMedia('shared-2', JPEG);
  const browser = fakeBrowser({ host, appearance: settings, syncState: { revision: 1 } });
  await browser.fireTimers();

  // The browser clears its site data: both of its keys are gone.
  browser.storage.delete('dsh-ui-appearance.settings');
  browser.storage.delete('dsh-appearance-sync.state');
  browser.imageRecords().clear();
  await browser.fireTimers();
  await waitFor(() => browser.appearanceSettings() !== null, 'the record is restored');
  assert.deepEqual(browser.appearanceSettings(), settings);
  assert.ok(browser.imageRecords().get('shared-2'), 'the background comes back with it');
  assert.ok(browser.dispatched.includes('dsh-ui-appearance.settings'));
  await host.close();
});

test('a legacy inline data-URL background rides along without an upload', async () => {
  const host = await fakeHost();
  const settings = themed({ accent: '#00ffff', backgroundImage: 'data:image/png;base64,aW1hZ2U=' });
  const browser = fakeBrowser({ host, appearance: settings });
  await browser.fireTimers();
  await waitFor(() => host.domain.state().revision === 1, 'the settings still seed');
  assert.equal(host.domain.state().settings.backgroundImage, 'data:image/png;base64,aW1hZ2U=');
  const uploads = browser.fetchLog.filter((entry) => entry.path === '/api/appearance-sync/media');
  assert.deepEqual(uploads, [], 'a data URL is not an IndexedDB key');
  await host.close();
});

test('a second browser adopts what the first one set', async () => {
  const host = await fakeHost();
  const settings = themed({ accent: '#ff8800', backgroundImage: 'cross-1' });
  const first = fakeBrowser({
    host,
    appearance: settings,
    images: { 'cross-1': { data: new Blob([WEBP]), name: 'wallpaper.webp' } },
  });
  await first.fireTimers();
  await waitFor(() => host.domain.state().revision === 1, 'the first browser seeds');

  // A different machine: no local section, no bookkeeping, empty stores.
  const second = fakeBrowser({ host });
  await second.fireTimers();
  await waitFor(() => second.appearanceSettings() !== null, 'the second browser adopts');
  assert.deepEqual(second.appearanceSettings(), settings);
  const record = second.imageRecords().get('cross-1');
  assert.ok(record, 'the background travels with the theme');
  assert.equal(record.data.size, WEBP.length);
  await host.close();
});

test('a change in another tab wakes this tab through the storage event', async () => {
  const host = await fakeHost();
  const before = themed({ accent: '#000000' });
  host.domain.force({ format: 1, revision: 1, updatedAt: 100, settings: before });
  const browser = fakeBrowser({ host, appearance: before, syncState: { revision: 1 } });
  await browser.fireTimers();

  // Another tab committed the same section it shares; this tab hears about it.
  const after = themed({ accent: '#ffff00' });
  browser.storage.set('dsh-ui-appearance.settings', JSON.stringify(after));
  browser.fireStorage();
  await browser.fireDebounced();
  await waitFor(() => host.domain.state().revision === 2, 'the change propagates');
  assert.deepEqual(host.domain.state().settings, after);
  await host.close();
});

test('the client couples to the appearance plugin\'s storage shape', () => {
  // The seams dsh-ui-appearance 0.1.32 must keep for this plugin to work:
  // the same points tests/portal-wallpapers.test.mjs asserts. If an upgrade
  // moves any of them, this fails here rather than silently stopping the sync.
  const client = readFileSync(new URL('client.js', plugin), 'utf8');
  for (const anchor of [
    "'dsh-ui-appearance.settings'",
    "'dsh-ui-appearance'",
    'APPEARANCE_DB_VERSION = 2',
    "'images'",
    "'videos'",
    "{ data: blob, name: 'synced' }",
  ]) {
    assert.ok(client.includes(anchor), `the client still depends on ${anchor}`);
  }
  const host = readFileSync(new URL('index.js', plugin), 'utf8');
  assert.ok(host.includes('dsh-container-appearance-sync-v1'), 'the host half carries its marker');
  assert.ok(client.includes('dsh-container-appearance-sync-v1'), 'the client half carries its marker');
});