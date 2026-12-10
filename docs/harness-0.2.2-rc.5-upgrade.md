# Harness 0.2.2-rc.5 upgrade

Release decision and immutable CI evidence: the cutover is committed on
`upgrade/harness-0.2.2-rc.5` as `d46d0d1`, eight commits ahead of `main`, and
the full image build (harness, gateway, router) is green at that revision. It
reaches canonical `main` only after the required `test-and-build` check passes
on that same revision; a draft or failing branch remains held. This document
records the migration and the acceptance contract, not a completed production
deployment; a host counts as updated only once its dated result appears in the
acceptance record below.

## Immutable inputs

| Component | Candidate |
| --- | --- |
| Harness | `0.2.2-rc.5`, tag `dsh-v0.2.2-rc.5`, commit `9c2670d3bce5275e0d1610272958121af87787bb` |
| Node base image | `node:24.22.2-bookworm`, index digest `8fa96264f302f58bbb13aa7339c541547b56975766ce956c875da149452a3e40` — unchanged from `0.2.2-rc.1` |
| Cordis / Schemastery / Cosmokit | `4.1.0` / `3.19.0` / `1.9.0` (pulled in by the Harness lock) |
| Better Sidebar | `0.26.1` — held (below) |
| Context | `0.92.0` |
| Session Pin | `0.7.21` |
| Appearance | `0.1.32` |
| Favicon Status | `0.1.0-rc.8` — held; `0.1.0-rc.9` is rejected (below) |
| Task Notification | `0.2.1`, commit `f10cd6869b7a50e55780627a6d55bbb310fd59b4` (already current; equals `main`) |
| Token | `0.1.3`, installed but bundle inactive (policy, unchanged) |
| ego-browser | tag `v0.9.11`, commit `18068f95dc8acab1bc7489b76c201f6147c58a49`; the held `v0.8.6` pin was raised by the retry recorded below |
| pi-ai (provider SDK) | `1.9.0` (pulled in by the Harness lock) |
| pnpm | `11.7.0` |

Sources: [Harness release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5),
[omdsh-dev/dsh-ego-browser](https://github.com/omdsh-dev/dsh-ego-browser).
`config/dsh-runtime.package-lock.json` (regenerated, 791 packages, all 340
top-level `@deepseek-ai/dsh*` manifests at `0.2.2-rc.5`) and
`seed/profile/pnpm-lock.yaml` freeze the dependency graphs. Every source-anchor
patch fails the image build on unexpected drift, so the green build is itself
the evidence that the re-anchored patches read the shapes rc.5 actually ships.

The Node base does not move: `0.2.2-rc.5` still declares
`engines.node >= 24.9.0`, the floor `0.2.2-rc.1` introduced, so the base image
and its digest are carried over unchanged.

## What upstream changed and how the container follows

- **The `@deepseek-ai/*` browser client bundles are minified at rc.5.** Every
  `lib/client.js` in the runtime tree ships as a two-to-four physical line
  bundle: identifiers survive, indentation and newlines do not, double-quoted
  string literals become backtick templates, and doc comments are deleted. The
  server-side `lib/index.js`, `typert.host.js`, and `typert.remote-client.js`
  stay pretty-printed, and the pinned third-party packages
  (`dsh-better-sidebar@0.26.1`, `@zoytown/dsh-token@0.1.3`,
  `dsh-ego-browser@0.8.6`) are unchanged, so only the official browser bundles
  moved. The source-anchor chain that reads them was re-anchored to the exact
  minified spelling, one straggler at a time, because each anchor is the
  precise spelling read out of the rc.5 bundle and only the matched `before`
  text changes:
  - **model selection** (`patch-dsh-resident-availability.mjs`,
    `patchClient`): fifteen anchors re-minified, and the dictionary-namespace
    anchor changed kind — the minifier deletes the `/** Dictionary namespace
    owned by this plugin. */` doc comment the patch used to anchor on, so the
    anchor became ``const NS=`model`;`` and the injected helper block re-emits
    that comment above the declaration so the test's `indexOf` slice still
    resolves.
  - **api-remotes** (the same script's `patchCatalogCodec`, against
    `dsh-api-remotes/lib/client.js`, a single 1.16 MB line): the three
    line-anchored regex/`indexOf` anchors were de-line-anchored, and the
    `routable` anchor's `describe(...)` tail was made non-greedy so it stops at
    the field rather than overrunning the rest of the section. The patch output
    is byte-identical to the previous revision on all four targets.
  - **deliverables** (`patch-dsh-file-previews.mjs`): the headless-preview warn
    anchor re-minified, and its replacement comment had to gain a trailing
    newline — the bundle is four physical lines, so the anchor sits mid-line
    inside a ~90 KB line and a `//` comment without a newline swallows the rest
    of the module. Verified empirically: without the newline the file fails to
    parse; with it, it parses.
  The resident-availability test's own regexes and brace-scoped slice were
  raised to the same shapes, and its fixture's `client` content was replaced
  with the rc.5 minified bundle verbatim while its filename stays a capture
  label (see the fixture note under Qualification).
- **The inference contract's replay-state marker gained a third argument.**
  rc.5 calls `toPiReplayState(event.message, requestedModel, prefixDigest)`
  inside `toStreamChunks(events, contextWindow, callerSignal, requestedModel,
  prefixDigest)`. `verify-dsh-inference-contract.mjs`'s marker was the only
  stale one of its twenty-nine; the rest were audited and found current.
- **`dsh-llm@0.2.2-rc.5` gained a `@deepseek-ai/dsh-error` peer.** Its
  `peerDependencies` are now `{"@deepseek-ai/cordis": "~4.1.0",
  "@deepseek-ai/dsh-error": "0.2.2-rc.5"}`. The seed profile did not provide
  it, so the profile's `dsh-llm/lib/index.js` failed to load with
  `ERR_MODULE_NOT_FOUND` during the boot check. Fixed by adding
  `"@deepseek-ai/dsh-error": "0.2.2-rc.5"` to `seed/profile/package.json`,
  regenerating `seed/profile/pnpm-lock.yaml` with pnpm 11.7.0, and adding the
  matching `minimumReleaseAgeExclude` entry. A peer-name diff of the seed lock
  across the bump showed exactly this one new peer and no removals; the four
  peers whose ranges widened (`dsh-client-ui-primitives`, `dsh-session`,
  `react`, `react-dom`) were already unprovided at rc.1 and resolve through the
  runtime's own tree.
- **Favicon Status `0.1.0-rc.9` is rejected, and the pin is held at
  `0.1.0-rc.8`.** rc.9 changed its cordis inject from `["uiSession"]` to
  `["uiSession", "uiSession.sessionStatus"]`. The rc.5 composition provides the
  `uiSession` service — whose object does carry a `sessionStatus` member — but
  registers no separate `uiSession.sessionStatus` provision, and the companion
  package `@deepseek-ai/dsh-client-ui-session-status` has no 0.2.2 release on
  npm (only `0.0.0-stage` and `0.2.3-alpha.1..4`) and is absent from the rc.5
  runtime lock. The plugin's browser fiber therefore waits at state 0 forever
  and the boot check's mount gate times out. This is a permanent wait on an
  unsatisfiable injection, not slowness, so no timeout bump helps. rc.8 is the
  latest version whose inject rc.5 satisfies, and its client reads
  `ctx.uiSession.sessionStatus` as a service member that rc.5 still provides,
  so the tab-favicon feature keeps working. The hold is recorded in
  `config/plugins.lock.json`, `docs/PLUGIN-INVENTORY.md`, and both inventory
  gates.
- **The profile plugin bumps ride with the runtime.** `dsh-context`
  `0.82.2 -> 0.92.0` and `dsh-ui-appearance` `0.1.28 -> 0.1.32`, with the
  matching `minimumReleaseAgeExclude` entries and Dockerfile inventory greps.
  Better Sidebar and ego-browser are deliberately not bumped here.
- **The boot check's canvas evidence now stages under the project tree.** The
  `plugin boot verification` stage exports `DSH_EGO_VISION_EVIDENCE` through a
  bind mount, but a Docker daemon need not see the host `/tmp` — on some hosts
  its own `/tmp` is a separate tmpfs — and where it does not, `--volume`
  creates the mount point root-owned `0755`, which the image's uid
  `1000(node)` has no write bit for, so the `canvas.png` copy failed `EACCES`.
  The evidence directory moved to `$project_dir/.dsh-vision-evidence`, matching
  the existing `.dsh-delegated-gateway` staging precedent and its `.gitignore`
  convention: the project tree is always visible to the daemon, so the stage's
  `chmod 0777` reaches the directory that is actually mounted, and the artifact
  is inspectable from a plain host shell. No separate root-container widening
  is needed.

## Qualification

- The full image build is green at `d46d0d1`: the harness, gateway, and router
  images export, and every Dockerfile stage through `[harness 87/87]` passes,
  including the in-image plugin boot verification — the authenticated web
  profile, the composed browser client, and the ego browser routes.
- The boot verification's mount gate, which is where the rc.9 favicon inject
  surfaced, now passes with the rc.8 pin, and the canvas evidence lands as a
  real 400x200 PNG under the project tree.
- Repository unit tests: 298 passing, none failing, two skipped. The
  resident-availability test's regexes and brace-scoped slice, the
  file-previews patch fixture's synthetic anchor, and the inference-contract
  marker were all raised to the rc.5 shapes they stand for.
- The captured plugin inventory contract (`tests/captured-inventory.test.py`)
  passes: the built-image gate, the deployment verifier, and
  `config/plugins.lock.json` agree on all thirteen captured plugins.
- The source-anchor patches are proven against the real pinned modules by the
  image build itself; a stale anchor fails the build rather than shipping a
  silently unpatched bundle.

## Held pins and open follow-ups

Nothing here blocks this release; each item is deferred work with its evidence
above, listed so a later bump does not have to rediscover it.

1. **Better Sidebar `0.30.1`** — carried over from the `0.2.2-rc.1` record:
   relative-path text previews render no content through the patched
   `resolvePreviewParams`. Teach it the 0.30.1 tab-params shape; the `realpath`
   import guard and the compile-before-write gate are prerequisites, not the
   whole job.
2. **ego-browser `v0.9.11`** — landed on the retry against the `0.26.1`
   pin. The earlier no-frame run was not a frame-handshake regression:
   `0.9.11` moved the watch tab from Better Sidebar's registry into the
   native right sidebar, whose slot injects the pane's session. The
   container adapter now carries that injected session into the tab as
   its scope — the contract the registry tab used to provide — and the
   verification opens the native type through its controller, because
   Better Sidebar's `openTab` service silently ignores a native kind.
   The `0.9.11` source also needed two adapter re-anchors: the Electron
   spawn env block lost a nesting level, and the live-preview input
   chain now ends at the `noteViewport` method.
3. **Favicon Status `0.1.0-rc.9`** — blocked until a Harness train registers a
   `uiSession.sessionStatus` provision. The companion package has no 0.2.2
   release, so this is not a container-side fix; revisit when the runtime ships
   one, or when rc.9's inject is relaxed upstream.
4. **Version-stamped fixtures still carry `0.2.1-alpha.5` capture labels.**
   `tests/fixtures/dsh-resident-availability-0.2.1-alpha.5.json` now holds the
   rc.5 minified bundle in its `client` key while its filename stays a capture
   label, per the convention recorded in
   [docs/harness-0.2.2-upgrade.md](harness-0.2.2-upgrade.md) under Qualification;
   the same applies to `dsh-client-ui-conversation-busy-enter-0.2.1-alpha.5.js`
   and `dsh-session-title-llm-0.2.1-alpha.5.js`. Re-capture them so the label
   is true.
5. **`patch-dsh-web-runtime-compat.mjs` is inert** — carried over: Better
   Sidebar stopped consuming the `webRuntime` cordis service, so the patch
   matches nothing. Kept because it is version-checked and would catch a
   regression if the plugin resumed consuming it.

## Production acceptance (per deployment)

For each deployment (`192.168.1.5` — `samus`, this host, `192.168.1.4`,
`local-ai-voice`), after the Portal update: gateway authentication; resident
models show available and reasoning selections persist across restart; ego
browser opens, controls, and screenshots reach the model; website logins survive
restart; **dictation transcribes and spoken replies play**
(`verify-dictation-client.mjs`, `verify-dictation-backend.mjs`, and the roundtrip
through the speech gateway); sidebar terminal streams; the tab favicon still
paints working/waiting/done; Portal still offers Update and restart and the
update check reports `current`. Record dated results here:

- **2026-12-10 — `192.168.1.7` (pauline-host), revision `7540031`.** The Portal
  update job succeeded: the stack reports `0.2.2-rc.5`, all seven application
  verifications and the gateway dictation-backend check passed inside the job,
  gateway authentication is enforced, both resident models pass live inference
  with reasoning selections that persist, and the Portal update check reports
  `current`. Dictation infrastructure is live: the home Whisper service
  (`large-v3-turbo`) answers the transcription pipeline end to end. Human
  confirmation remains open for spoken dictation through the GUI mic, spoken
  reply playback (the deployment's TTS credential file is empty), ego
  screenshot-to-model, website-login persistence and favicon painting. One
  deployment-side note that any deployment can hit: a saved default selection
  of a text-only service fails the browser-route capability gate, so an update
  holds until the default names a vision-capable model (here: `daisy` →
  `replica-b`). The router client identity was also stabilized by carrying
  `HARNESS_CLIENT_INSTANCE` in the live compose model, so the persisted
  `X-Client-Name` no longer tracks the ephemeral container hostname.

## Rollback

The updater snapshots application state and images and restores both on a
failed cutover. Source-level rollback is a `main` revert followed by a normal
Portal update. Because `0.2.2-rc.5` keeps the `0.2.2-rc.1` Node base image, a
rollback is an application-version change rather than a Node runtime change —
but it is still a real image swap, because the seed profile's frozen graphs and
the runtime lock differ between the two revisions. Verify the restored
container reports the previous version label before declaring the rollback done.