#!/usr/bin/env node
/**
 * Non-mutating route gate for the deployment-shared appearance sync.
 *
 * Proves, against a running harness: the authenticated /api fence holds in
 * front of the record, the record answers in its documented shape, media key
 * validation and the missing-blob fact are real statuses, and a stale CAS
 * base revision is refused without changing anything. Same contract as
 * verify-ego-routes.mjs: run it inside the harness container with the launch
 * token the entrypoint or gateway published.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const base = process.env.DSH_VERIFY_URL || `http://127.0.0.1:${process.env.DSH_WEB_PORT || 3080}`;
const secret = process.env.DSH_BOOT_TOKEN
  || (await readFile(process.env.DSH_WEB_LAUNCH_TOKEN_FILE || '/run/dsh-backend-auth/launch-token', 'utf8')).trim();
const authenticated = await fetch(`${base}/?token=${encodeURIComponent(secret)}`, { redirect: 'manual' });
const cookie = authenticated.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
assert.ok(cookie, 'Harness issued its authenticated cookie');

// The fence holds: an unauthenticated caller never reaches the record.
const unauthenticated = await fetch(`${base}/api/appearance-sync/state`, { signal: AbortSignal.timeout(10000) });
assert.ok([401, 403].includes(unauthenticated.status),
  `state route rejected an unauthenticated request (${unauthenticated.status})`);
await unauthenticated.body?.cancel();

// The record answers, in its documented shape.
const state = await fetch(`${base}/api/appearance-sync/state`, { headers: { cookie }, signal: AbortSignal.timeout(10000) });
assert.equal(state.status, 200, 'authenticated state route');
const record = await state.json();
assert.equal(record.ok, true, 'state route reports ok');
assert.equal(typeof record.revision, 'number', 'state carries a revision');
assert.ok(record.settings === null || typeof record.settings === 'object', 'state carries settings or null');
assert.ok(Array.isArray(record.mediaKeys), 'state carries the media index');

// Key validation and the missing-byte fact are real statuses.
const traversal = await fetch(`${base}/api/appearance-sync/media?key=${encodeURIComponent('../../etc/passwd')}`,
  { headers: { cookie }, signal: AbortSignal.timeout(10000) });
assert.equal(traversal.status, 400, 'media route rejects a traversing key');
await traversal.body?.cancel();
const missing = await fetch(`${base}/api/appearance-sync/media?key=appearancesyncnonexistentkey`,
  { headers: { cookie }, signal: AbortSignal.timeout(10000) });
assert.equal(missing.status, 404, 'media route reports a missing blob');
await missing.body?.cancel();

// A stale CAS base is refused without changing anything.
const stale = await fetch(`${base}/api/appearance-sync/settings`, {
  method: 'POST',
  headers: { cookie, 'content-type': 'application/json' },
  body: JSON.stringify({ baseRevision: record.revision + 1000, settings: {} }),
  signal: AbortSignal.timeout(10000),
});
assert.equal(stale.status, 409, 'settings route refuses a stale base revision');
const conflict = await stale.json();
assert.equal(conflict.code, 'conflict', 'conflict carries its code');
// A browser write may land between the read above and this stale POST, so the
// record may already have moved on; the point is that it moved forward.
assert.ok(conflict.revision >= record.revision, 'conflict carries the current revision');

console.log('Verified authenticated appearance-sync routes: fence, record shape, key validation, and CAS refusal.');