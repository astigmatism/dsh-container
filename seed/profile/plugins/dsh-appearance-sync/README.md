# dsh-appearance-sync

Makes the Harness Web GUI's appearance a property of the **deployment**
instead of a property of each browser. Set the theme or the background once,
in any browser on this deployment, and every other browser shows it — after a
reload, after a harness restart, and after clearing site data.

It is a bridge, not a fork: `dsh-ui-appearance` keeps owning rendering and its
own storage, and this plugin moves state between that storage and the host.
The host half stores the settings record in the deployment's durable storage
domain and the background bytes as plain files; the browser half pushes local
edits and adopts server state through the appearance plugin's own
localStorage/IndexedDB seams, waking it with the same synthetic `storage`
event `dsh-portal-wallpapers` uses.

## Why a bridge

The settings gateway exposes only its hard-coded product namespaces to browser
clients, so a third-party appearance namespace cannot be persisted through it,
and `dsh-ui-appearance`'s host half is deliberately empty ("everything runs in
the browser half"). Patching or forking the appearance plugin would add a
third build-time anchor into a package this repository already patches twice
(`patch-dsh-appearance.mjs`, `patch-dsh-appearance-presets.mjs`). The bridge
touches none of its files and depends only on storage points that have been
stable across 0.1.25, 0.1.28 and 0.1.32 — asserted by
`tests/appearance-sync.test.mjs` so an appearance release that moves them
fails CI instead of silently stopping the sync.

## Where the state lives

| What | Where | Form |
|---|---|---|
| The shared settings record | `data/dsh/storages/appearance_sync.json` (single-layout unit of the `appearance_sync` storage domain, json backend) | one global record `{ format, revision, updatedAt, settings }`; `settings` is the appearance plugin's section verbatim, `null` until first seeded |
| Background image/video bytes | `data/dsh/appearance-sync-media/<key>` | raw files, one per record key, MIME sniffed at serve time |
| This browser's sync bookkeeping | `localStorage["dsh-appearance-sync.state"]` | `{ revision }`, rebuildable, never authoritative |

Both server paths sit under the deployment's `data/` tree, so ordinary backups
cover them. The media directory is reconciled against the settings record on
every accepted write and once at startup: a file no current setting references
is deleted, so a year of themes cannot accumulate (at most the two currently
referenced blobs remain).

## Behaviour

- **One shared theme per deployment.** The gateway carries a single
  source-managed login, so there are no per-user themes: everyone signed in to
  this deployment sees the same appearance. All routes sit behind the same
  authenticated `/api` fence as the rest of this deployment's plugin routes.
- **First browser to arrive seeds the deployment.** While the record is
  unseeded, a browser whose settings differ from stock pushes them (its
  background bytes first, then the settings that reference them). A stock
  browser never seeds, so defaults cannot overwrite a real theme. Two browsers
  seeding at once resolve by revision: the first arrival wins, the other
  adopts.
- **Existing browsers converge.** A browser that has never synced takes the
  server record on its first successful poll — that is the point of the
  feature. A browser that clears its site data re-downloads settings and
  background from the server.
- **Last-write-wins, bounded.** Writes carry the last revision the client
  saw; a stale write is refused with the current record attached (409). The
  losing client adopts when the content is identical, and otherwise re-pushes
  once against the fresh revision before adopting whatever remains. Genuine
  near-simultaneous edits from two machines resolve by arrival order.
- **Offline keeps the local theme.** An unreachable host (a restarting
  harness, a failed update) never blanks the UI: local settings stay, the
  change stays pending, and the next successful poll reconciles. Every
  expected failure is silent — no console noise, no red page errors.
- **Multi-tab sync is untouched.** The appearance plugin's own `storage`
  event mechanism still works; this plugin adds listeners beside it and its
  pushes are debounced, so a slider drag produces one server write, not sixty.
- **The portal wallpaper send flow is untouched.** `dsh-portal-wallpapers`
  keeps writing into the appearance plugin's storage exactly as before; this
  plugin observes those writes (like any local edit) and syncs them onward —
  a wallpaper sent from the portal now also reaches browsers that were closed
  when it was sent.

## Failure modes

| Situation | Outcome |
|---|---|
| Host unreachable | Local theme kept; pending change retried on the next poll |
| Harness restarting | Same; the record survives on disk, the theme returns with the host |
| Corrupt or unavailable durable record | Warned once host-side; routes report `storage-unavailable`; every browser keeps its local theme |
| Server lost a referenced background | Adopted settings still apply (colors and effects); any browser still holding the bytes re-uploads it |
| Background larger than the cap | Refused with 413; the appearance plugin's own 200 MB input cap makes this unreachable in practice |
| Legacy inline `data:` URL background | Skipped until the appearance plugin migrates it to a record key; the next tick uploads the key |
| Crash between a settings write and media collection | The startup reconciliation sweeps the orphans |

## Configuration

The `dsh-container-profile` bundle inserts the entry `appearance-sync`. Both
fields have sane defaults; restate them only to change them:

| Field | Default | Meaning |
|---|---|---|
| `maxMediaBytes` | `209715200` (200 MB) | Largest single background blob accepted, matching `dsh-ui-appearance`'s own cap |
| `maxSettingsBytes` | `2097152` (2 MB) | Largest settings record accepted; generous over the typical few kilobytes so a legacy inline data-URL background can ride along until it is migrated |

## Routes

All four sit behind the authenticated `/api` fence:

- `GET /api/appearance-sync/state` → `{ ok, revision, updatedAt, settings | null, mediaKeys }`.
- `POST /api/appearance-sync/settings` `{ baseRevision, settings }` → `200 { ok, revision }`, or `409 { ok: false, code: "conflict", revision, updatedAt, settings, mediaKeys }`; `400` malformed, `413` oversized.
- `POST /api/appearance-sync/media?key=<k>` → raw bytes; `200 { ok, key, size }`, `400` bad key/empty, `413` oversized.
- `GET /api/appearance-sync/media?key=<k>` → the bytes with a sniffed `content-type`; `404` when absent.

Record keys must match `/^[A-Za-z0-9_-]{1,64}$/` — the shape
`dsh-ui-appearance` generates — which also keeps them path-safe as file names.

## Resetting

- **Stop sharing**: disable the `appearance-sync` row (or remove it from
  `seed/profile/managed/cordis.patch.yml`) and redeploy. Browsers fall back to
  their own localStorage, which the last sync kept equal to the server, so
  nothing visually changes.
- **Forget the shared theme**: stop the stack, delete
  `data/dsh/storages/appearance_sync.json` and `data/dsh/appearance-sync-media/`,
  start the stack; the next customized browser re-seeds (first arrival wins
  again).

## The coupling, and where it was checked

The browser half writes into another plugin's storage, so it depends on
`dsh-ui-appearance` keeping that storage shape: the database
`dsh-ui-appearance` version 2 with its `images` and `videos` stores, records
of `{ data, name }` under keys of its own format, the
`dsh-ui-appearance.settings` section read through localStorage (which is what
makes a synthetic event enough), and the stock defaults the seeding guard
compares against. `tests/appearance-sync.test.mjs` asserts every one of those
points against the installed package, the way
`tests/portal-wallpapers.test.mjs` does for the same seams — re-read its
`lib/client.js` and `lib/index.js` against the version in
`config/plugins.lock.json` when raising Appearance.

## Not covered

- The harness light/dark **preference** (`ui-theme`) is a product setting and
  already persists in the host user-settings document, shared across
  browsers; this plugin does not touch it.
- `dsh-portal-wallpapers`' per-browser placement preferences stay per browser.
- Videos stay the appearance plugin's own business beyond moving their bytes;
  the portal has no video wallpapers.