// dsh-appearance-sync: host half.
//
// Makes the Harness Web GUI's appearance a property of the deployment instead
// of a property of each browser. dsh-ui-appearance keeps its settings in the
// browser (localStorage) and its background bytes in the browser (IndexedDB),
// and the harness settings gateway exposes only its hard-coded product
// namespaces to browser clients, so a third-party appearance namespace cannot
// be persisted through it. This plugin owns the server side entirely:
//
//   GET  /api/appearance-sync/state             the shared record + media index
//   POST /api/appearance-sync/settings          CAS write of the settings record
//   POST /api/appearance-sync/media?key=<k>     upload one background blob
//   GET  /api/appearance-sync/media?key=<k>     download one background blob
//
// The shared record lives in the deployment's durable storage domain
// (appearance_sync, a json-backend unit under data/dsh/storages/); the
// background bytes live as plain files under data/dsh/appearance-sync-media/.
// Bytes stay raw files rather than domain records on purpose: the kv facet
// stores JSON documents, so a 200 MB video as base64 would cost a third more
// on disk and a full re-parse at every domain open, while raw files stream
// exactly and keep the domain open cheap. Every accepted settings write and
// once at startup, files no current setting references are collected.
//
// Every route sits behind the same authenticated /api fence as the rest of
// this deployment's plugin routes (the gateway's single sign-in, then the
// harness launch-token boundary). The gateway carries one source-managed
// identity, so there are no per-user themes: the deployment has one, and
// everyone signed in sees it.
//
// The browser half (client.js) moves state in and out of dsh-ui-appearance's
// own storage; this half never renders anything and holds no opinion about
// what the settings mean.
//
// dsh-container-appearance-sync-v1
import { mkdirSync } from 'node:fs';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { z as zod } from 'zod';
import z from '@deepseek-ai/schemastery';

export const name = 'appearance-sync';
export const inject = ['connection', 'storageDomain'];

export const STATE_ROUTE = '/api/appearance-sync/state';
export const SETTINGS_ROUTE = '/api/appearance-sync/settings';
export const MEDIA_ROUTE = '/api/appearance-sync/media';

/**
 * A background record key. dsh-ui-appearance generates keys as
 * `<base36 time>-<base36 random>`, and dsh-portal-wallpapers writes records
 * under its own keys in the same stores; this accepts both and anything else
 * path-safe a future producer could emit, and nothing that could escape the
 * media directory.
 */
export const MEDIA_KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** Matches dsh-ui-appearance's own upload cap for images and videos. */
export const MAX_MEDIA_BYTES = 209715200;
/**
 * The settings record is small (colors, keys, sliders). The cap leaves room
 * for a legacy inline data-URL background; once dsh-ui-appearance migrates it
 * to a record key the record shrinks back to a few kilobytes.
 */
export const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
/** The media index lists at most this many keys; reference-based GC keeps it to two in practice. */
const MEDIA_INDEX_LIMIT = 64;

/** An upload's temporary file name; swept at startup, never by mid-flight GC. */
const TEMP_PATTERN = /\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The durable record. `settings` is the dsh-ui-appearance settings section
 * stored verbatim — this plugin never interprets its fields beyond the two
 * background keys it must reference for collection — and `null` means "the
 * deployment has not been seeded yet".
 */
const StateSchema = zod.object({
  format: zod.literal(1),
  revision: zod.number().int().min(0),
  updatedAt: zod.number(),
  settings: zod.record(zod.string(), zod.any()).nullable(),
});

export const AppearanceDomain = defineDomain({
  name: 'appearance_sync',
  version: 1,
  global: {
    schema: StateSchema,
    initial: { format: 1, revision: 0, updatedAt: 0, settings: null },
  },
  tables: {},
});

export const Config = z.object({
  maxMediaBytes: z.number().default(MAX_MEDIA_BYTES).description(
    'Largest single background blob accepted from a browser, in bytes. Matches dsh-ui-appearance\'s own cap.',
  ),
  maxSettingsBytes: z.number().default(MAX_SETTINGS_BYTES).description(
    'Largest settings record accepted, in bytes. Generous over the typical few kilobytes so a legacy inline data-URL background can ride along until dsh-ui-appearance migrates it to a record key.',
  ),
});

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * Where background bytes live: a plugin-owned directory under the durable
 * Harness home, beside the storage backends' root. The `dshHomePath` service
 * is the canonical source; the environment fallback keeps the plugin usable
 * in a host process that has not mounted it (the dsh-context pattern).
 * @param ctx - Host context.
 * @returns the absolute media directory.
 */
export function resolveMediaRoot(ctx) {
  try {
    const dshHomePath = ctx.get('dshHomePath');
    if (typeof dshHomePath === 'function') {
      const resolved = dshHomePath('appearance-sync-media');
      if (typeof resolved === 'string' && resolved !== '') return resolved;
    }
  } catch (_serviceUnavailable) {}
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh');
  return join(home, 'appearance-sync-media');
}

/**
 * The media type of stored bytes, decided by the bytes themselves: a browser
 * that adopts a background should render it by what it is, not by what the
 * uploading client claimed. Covers the formats dsh-ui-appearance accepts.
 * @param bytes - The stored blob.
 * @returns a MIME type, `application/octet-stream` when unrecognized.
 */
export function sniffMime(bytes) {
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'video/ogg';
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'video/mp4';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return 'application/octet-stream';
}

/**
 * Read a request body with a hard cap: `{ bytes, size }`, or `{ overflow }`.
 * Same shape dsh-portal-wallpapers uses; a browser that posts an absurd
 * payload gets a 413 instead of filling the host.
 * @param body - The request body stream, if any.
 * @param cap - Maximum accepted size in bytes.
 */
async function readCapped(body, cap) {
  const reader = body?.getReader?.();
  if (reader === undefined) return { overflow: true };
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return { overflow: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, size };
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}

/**
 * Register the host half.
 * @param ctx - Host context.
 * @param config - Plugin configuration.
 */
export function apply(ctx, config) {
  const maxMediaBytes = positiveNumber(config?.maxMediaBytes, MAX_MEDIA_BYTES);
  const maxSettingsBytes = positiveNumber(config?.maxSettingsBytes, MAX_SETTINGS_BYTES);
  const mediaRoot = resolveMediaRoot(ctx);
  mkdirSync(mediaRoot, { recursive: true });

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(message);
    } catch (_noLogger) {}
  };

  // Open the durable record once. A failure is contained: the routes report
  // `storage-unavailable`, every browser keeps its local theme, and nothing
  // here can take the harness down.
  const domainReady = ctx.storageDomain.open(AppearanceDomain).then(
    (domain) => domain,
    (error) => {
      warn(`appearance-sync: durable appearance state unavailable: ${String(error)}`);
      return null;
    },
  );

  // A settings write is a read-compare-write. The domain serializes its own
  // writes, but the compare must happen inside the same critical section as
  // the set, so every write takes this plugin's lock first.
  let writeLock = Promise.resolve();
  const serialized = (task) => {
    const result = writeLock.then(task, task);
    writeLock = result.then(() => undefined, () => undefined);
    return result;
  };

  /** The media index: stored keys, sorted, capped. The directory is the index. */
  const listMediaKeys = async () => {
    try {
      const names = await readdir(mediaRoot);
      return names.filter((entry) => MEDIA_KEY.test(entry)).sort().slice(0, MEDIA_INDEX_LIMIT);
    } catch (_unreadable) {
      return [];
    }
  };

  /**
   * Delete media files no current setting references. Mid-flight collection
   * spares upload temp files (an upload renames into place after this runs);
   * the startup reconciliation below sweeps everything unreferenced, temp
   * files included, when nothing can be in flight.
   * @param settings - The settings record whose background keys are kept.
   * @param sweepTemps - Also delete leftover upload temp files.
   */
  const collect = async (settings, sweepTemps) => {
    const keep = new Set();
    for (const field of ['backgroundImage', 'backgroundVideo']) {
      const value = settings?.[field];
      if (typeof value === 'string' && MEDIA_KEY.test(value)) keep.add(value);
    }
    let names;
    try {
      names = await readdir(mediaRoot);
    } catch (_unreadable) {
      return;
    }
    for (const entry of names) {
      if (keep.has(entry)) continue;
      const temp = TEMP_PATTERN.test(entry);
      // Mid-flight collection spares temp files (an upload renames into place
      // after this runs); the startup reconciliation sweeps them, when
      // nothing can be in flight.
      if (temp && sweepTemps !== true) continue;
      // Unknown names are left alone: the directory is plugin-owned, but a
      // conservative GC beats a destructive one over a naming surprise.
      if (!temp && MEDIA_KEY.test(entry) !== true) continue;
      try {
        await rm(join(mediaRoot, entry), { force: true });
      } catch (error) {
        warn(`appearance-sync: media collection failed for "${entry}": ${String(error)}`);
      }
    }
  };

  /** The current record plus the media index, or null when storage is down. */
  const readState = async () => {
    const domain = await domainReady;
    if (domain === null) return null;
    const current = domain.global.get();
    return {
      revision: current.revision,
      updatedAt: current.updatedAt,
      settings: current.settings,
      mediaKeys: await listMediaKeys(),
    };
  };

  async function state() {
    const snapshot = await readState();
    if (snapshot === null) return json({ ok: false, code: 'storage-unavailable' }, 503);
    return json({ ok: true, ...snapshot });
  }

  async function putSettings(request) {
    let payload;
    try {
      payload = await readCapped(request.body, maxSettingsBytes + 8192);
    } catch (_unreadable) {
      return json({ ok: false, code: 'bad-request' }, 400);
    }
    if (payload.overflow === true) return json({ ok: false, code: 'too-large' }, 413);
    let body;
    try {
      body = JSON.parse(new TextDecoder().decode(payload.bytes));
    } catch (_malformed) {
      return json({ ok: false, code: 'bad-request' }, 400);
    }
    const baseRevision = body?.baseRevision;
    const settings = body?.settings;
    if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0) {
      return json({ ok: false, code: 'bad-request' }, 400);
    }
    if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
      return json({ ok: false, code: 'bad-request' }, 400);
    }
    const result = await serialized(async () => {
      const domain = await domainReady;
      if (domain === null) return { code: 'storage-unavailable' };
      const current = domain.global.get();
      if (current.revision !== baseRevision) return { code: 'conflict', current };
      const next = { format: 1, revision: current.revision + 1, updatedAt: Date.now(), settings };
      await domain.global.set(next);
      return { code: 'stored', revision: next.revision };
    });
    if (result.code === 'storage-unavailable') return json({ ok: false, code: 'storage-unavailable' }, 503);
    if (result.code === 'conflict') {
      // Last-write-wins by arrival order: the conflict answer carries the
      // current record so the losing browser can adopt it or re-push once.
      const conflict = {
        revision: result.current.revision,
        updatedAt: result.current.updatedAt,
        settings: result.current.settings,
        mediaKeys: await listMediaKeys(),
      };
      return json({ ok: false, code: 'conflict', ...conflict }, 409);
    }
    // The write is durable; collection must not be able to fail it.
    collect(settings, false).catch((error) => {
      warn(`appearance-sync: media collection failed: ${String(error)}`);
    });
    return json({ ok: true, revision: result.revision });
  }

  async function putMedia(request, query) {
    const key = String(query.get('key') || '');
    if (MEDIA_KEY.test(key) !== true) return json({ ok: false, code: 'bad-key' }, 400);
    let payload;
    try {
      payload = await readCapped(request.body, maxMediaBytes);
    } catch (_unreadable) {
      return json({ ok: false, code: 'bad-request' }, 400);
    }
    if (payload.overflow === true) return json({ ok: false, code: 'too-large' }, 413);
    if (payload.size === 0) return json({ ok: false, code: 'empty' }, 400);
    const target = join(mediaRoot, key);
    const temporary = join(mediaRoot, `${key}.tmp-${randomUUID()}`);
    try {
      await writeFile(temporary, payload.bytes);
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      warn(`appearance-sync: media write failed for "${key}": ${String(error)}`);
      return json({ ok: false, code: 'storage-error' }, 500);
    }
    return json({ ok: true, key, size: payload.size });
  }

  async function getMedia(query) {
    const key = String(query.get('key') || '');
    if (MEDIA_KEY.test(key) !== true) return json({ ok: false, code: 'bad-key' }, 400);
    let bytes;
    try {
      bytes = await readFile(join(mediaRoot, key));
    } catch (_missing) {
      return json({ ok: false, code: 'not-found' }, 404);
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': sniffMime(bytes),
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=3600',
      },
    });
  }

  async function media(request) {
    const query = new URL(request.url).searchParams;
    return request.method === 'POST' ? putMedia(request, query) : getMedia(query);
  }

  // `requestBody` is required by the shared-channel contract, on a GET too:
  // it says how the bridge presents the request body, and a route registered
  // without it answers every call with 400 before the handler is reached.
  const route = (path, methods, fetch) => ctx.effect(
    () => ctx.connection.fetch.register({ path, methods, requestBody: 'buffered', fetch }),
    `appearance-sync: ${path}`,
  );

  route(STATE_ROUTE, ['GET'], state);
  route(SETTINGS_ROUTE, ['POST'], putSettings);
  route(MEDIA_ROUTE, ['GET', 'POST'], media);

  // Startup reconciliation: sweep media orphaned by a crash between a
  // settings write and its collection, and temp files left by an upload that
  // never completed. Nothing can be in flight at this point.
  ctx.effect(() => {
    let cancelled = false;
    void domainReady.then(async (domain) => {
      if (domain === null || cancelled) return;
      await collect(domain.global.get().settings, true);
    }).catch((error) => {
      warn(`appearance-sync: startup media reconciliation failed: ${String(error)}`);
    });
    return () => {
      cancelled = true;
    };
  }, 'appearance-sync: startup media reconciliation');
}