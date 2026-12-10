# Portable DeepSeek Harness

This repository reconstructs the live `deepseek-harness` deployment captured
on 2026-08-31. It produces a reusable Harness image plus its authenticated
HTTP/HTTPS gateway and can connect directly to a production router elsewhere
on the LAN, join an existing local router network, or start a managed, pinned
Ollama/router stack.

The image is reproducible configuration, not a `docker commit` snapshot. Plugin
versions and patches are locked in Git; sessions, derived credential hashes,
TLS private keys, request logs, and 58 GB of model blobs are deliberately kept
outside Git.

The captured base-image digests and release workflow target Linux `amd64`.
Destination hosts need Docker Engine with Compose v2; managed Ollama mode also
needs the NVIDIA Container Toolkit.

## Captured configuration

The `0.2.2-rc.5` upgrade reaches canonical `main` only after its required
Linux qualification passes. See the [qualification and rollback record](docs/harness-0.2.2-rc.5-upgrade.md)
for the release decision and test scope. Production verification is a separate
step after an operator updates a selected deployment through Service Portal.

- DeepSeek Harness `0.2.2-rc.5`, official package from tag `dsh-v0.2.2-rc.5`
  at `9c2670d3bce5275e0d1610272958121af87787bb`; pnpm `11.7.0`;
  Docker CLI `29.6.0`. Both package graphs are frozen in Git.
- Node 24 base pinned to `node:24.22.2-bookworm` by digest, unchanged from
  `0.2.2-rc.1`; the `engines.node >= 24.9.0` floor that release introduced
  still holds at `0.2.2-rc.5`.
- Ollama pinned to
  `sha256:77f1a2a54460f0380f2611e1464233d9b82cb6e58afc8f60abec0061049d2d82`.
- One OpenAI Responses route per router at `http://ai-router:11434/v1`
  (`local-ollama`), whose model list **is** the catalog that router publishes at
  `/v1/router/capabilities`: one row per service ID, right now `daytime`,
  `nighttime` and `daisy`, a service published by a second host. Requests send
  those stable service IDs, and a row is titled with the name the router
  publishes for it — Harness invents no model names — with the service ID
  appended in parentheses only when two offered names would read alike. Context,
  slots, modalities and efforts come from the serving model, and the route
  follows the [LLM Router client contract](docs/llm-router-contract.md),
  including its conformance map. An **opt-in** service such as `trial` is never
  selected by Harness, never made a default, and never entered or left by
  itself.
- The model picker shows exactly the models each router publishes, each under the
  title that router publishes for it, with no grouping of Harness's own, plus
  configured external providers. Each model's state (available, offline with its
  configuration, unavailable, router switching configuration, incomplete metadata)
  is recorded with it and shown by whether its row can be chosen — never written
  into its title. A service the router does not publish, the opt-in `trial` on
  today's configuration, has no row at all; naming it still fails with that reason
  instead of being served by a model nobody selected. Saved selections never fall back to another model, and
  a model that returns is selectable again without action. Startup never fails
  because of router state. Startup and discovery refresh preserve external
  defaults, credentials, session history and reasoning choices.
  The built-in DeepSeek adapter remains disabled in the web profile.
- Explicit DSH medium reasoning by default; the raw router default remains
  template-defined. Off, low, medium, and xhigh are supported,
  while the existing minimal, high, and max selectors map to low, xhigh, and
  xhigh respectively.
- Remote mode delegates active-model selection, Responses, tools, reasoning,
  vision, and schema-v2 discovery to the production router at
  `REMOTE_OLLAMA_HOST`.
- Managed mode retains the captured `qwen3.8:27b-mtp-q8_0` Ollama model,
  262,144-token context, persistent keep-alive, one parallel request, one
  loaded model, flash attention, `f16` KV cache, and reasoning-effort mapping.
- The managed-mode vendored router is from
  `astigmatism/local-ai-ollama-router@14be1958e17328afa6eec53b3a153224a9aea078`.
- OpenAI-compatible faster-whisper STT and routed Kokoro/Chatterbox TTS on the
  captured voice host, with separate file-based keys and locked deployment
  metadata in `config/speech.lock.json`.

The locked web profile contains these thirteen plugins:

1. `@zoytown/dsh-token` 0.1.3 with a narrowly anchored session-format-v3
   compatibility patch, installed but disabled by default because its
   inode/device-sensitive refold path and per-frame synchronous Zstandard
   decompression have caused repeatable multi-gigabyte Harness RSS growth
2. `dsh-context` 0.92.0
3. `dsh-local-speech-input` 0.1.0 (local)
4. `dsh-speech-whisper` 0.1.0 (local, in `plugin/dsh-speech-whisper/`), this
   deployment's own faster-whisper recognizer; it registers provider
   `whisper-lan` as the profile's default speech-to-text provider
5. `dsh-loop-detector` 1.0.0 with the captured local patch
6. `dsh-ego-browser` 0.9.11 at `18068f95dc8acab1bc7489b76c201f6147c58a49`,
   with the container adapter for conversation workspaces, persistent shared
   logins, native screenshot attachments and authenticated browser controls
7. `dsh-plugin-task-notification` 0.2.1 at commit
   `f10cd6869b7a50e55780627a6d55bbb310fd59b4`
8. `dsh-session-pin` 0.7.21
9. `dsh-ui-appearance` 0.1.32
10. `dsh-favicon-status` 0.1.0-rc.8 (published without a manifest BOM;
    `0.1.0-rc.9` is held — it injects a `uiSession.sessionStatus` provision
    the rc.5 runtime does not register)
11. `dsh-better-sidebar` 0.26.1 with task views and session file activity;
    terminal and image/PDF rendering use the upstream Harness implementations
12. `dsh-follow-up-suggestions` 0.1.0 (local, in `seed/profile/plugins/`),
    adapted from `shaoeric/dsh-suggest` (MIT) for the 0.2 APIs
13. `dsh-portal-wallpapers` 0.1.0 (local, in `seed/profile/plugins/`), receives
    wallpapers sent from the Service Portal and hands them to Appearance

The profile also disables DeepSeek's keyed web search and installs the captured
keyless DuckDuckGo/Bing fallback provider. See `config/plugins.lock.json` and
`seed/` for the exact manifest, lockfile, provider, and patch, and
[docs/PLUGIN-INVENTORY.md](docs/PLUGIN-INVENTORY.md) for what each plugin does
here, which ones mount through the profile patch instead of the bundle list,
and which are installed but deliberately inactive.

### Session titles, follow-up suggestions, and busy Enter

- **Session titles.** The upstream first-prompt title generator
  (`session-title-llm`) is enabled. DSH shows a first-words fallback right
  away, then replaces it with a model-written title. The title request uses
  the session's own route. Upstream leaves its reasoning effort unset, so a
  resident reasoning model spent the whole 64-token budget thinking and every
  title failed. `scripts/patch-dsh-session-title-reasoning.mjs` requests `off`
  when the route offers it (about a second on the resident model). The 600 s
  deadline also covers waiting behind the session's first request on a
  single-slot provider.
- **Follow-up suggestions.** After an answer completes normally, up to three
  suggested prompts appear beneath the latest Turn. Click one to send it, or
  use the pencil to edit it first. Turn the feature on or off in
  **Settings → General → Suggest follow-up prompts**. Requests use the
  conversation's route with reasoning off. They are aborted as soon as new
  work starts in that Session, or in any Session on the same provider, so
  they never hold the generation slot. Suggestions are not written to the
  Session log. See the plugin
  [README](seed/profile/plugins/dsh-follow-up-suggestions/README.md) for
  configuration, including an optional fixed model.
- **Wallpapers from the Service Portal.** Wallpaper management in the portal has
  **Send to the DeepSeek Harness**: one wallpaper, or a whole slot at once.
  Sends wait in a queue on the portal; the Harness picks them up in the
  background, and they become the browser's background at once through the
  Appearance plugin's own storage — no reload. Received pictures stay
  switchable in **Settings → General → Wallpapers sent from the Service Portal**,
  where the feature can also be turned off. The portal address comes from
  `PORTAL_BASE_URL`, else the host the Harness is served from. See the plugin
  [README](seed/profile/plugins/dsh-portal-wallpapers/README.md) for the three
  routes and for every bound that keeps the queue and the browser bounded.
- **Busy Enter steers.** A prompt sent while the agent is working steers the
  running Turn instead of queueing behind it. Cmd/Ctrl+Enter queues instead.
  The profile sets `ui-conversation.busyEnter: steer`. Remote Web pages (LAN
  and gateway URLs) never read Host settings, so
  `scripts/patch-dsh-busy-enter-steer.mjs` also makes steer the browser
  default. **Settings → General → Send behavior while busy** still switches
  back. On remote pages that choice lasts only until reload.

Token remains installed but its bundle is inactive: its published peer range
excludes Harness 0.2, and its v4 session reader and memory behavior remain
unqualified. `DSH_TOKEN_ENABLED` is retained as a legacy deployment setting but
does not activate Token in this release. Existing Token preferences are archived
by the migration. No compatibility exemption is granted.

After deploying a host with the incident data, run
`./scripts/verify-dsh-token-memory.sh --require-incident-fixture`. It requires
the 52-artifact fixture, samples the Harness Node RSS at startup and across
three 35-second boundaries (longer than the plugin's 30-second refresh), and
fails on monotonic growth, excessive RSS/growth, an OOM flag, a restart or
recreation, or any write to the disabled plugin's durable index.

### Two prices are not an equation

A conversation about hardware quotes says `$1,250` and `$1,699.99` in one
sentence. Harness parses markdown with `micromark-extension-math`, whose
`$…$` rule carries **no adjacency requirement at all**: it opens at the first
`$` and closes at the next one whatever surrounds either delimiter, so that
sentence became a single inline equation holding
`1,250 just got riskier than the Denver ASUS at`. KaTeX lays that out one
character per line, and because commas and letters are valid TeX the renderer's
`throwOnError:false` retry painted it instead of raising, so nothing ever
reported it. The same pair in adjacent table cells mangles a cost table.

`scripts/patch-dsh-markdown-money-math.mjs` gives the shipped bundle pandoc's
`tex_math_dollars` rule - the rule GFM-style renderers use for exactly this
failure: **a `$…$` span is math only when the character after the opening `$`
run is not whitespace, the character before the closing `$` run is not
whitespace, and the character after the closing `$` run is not an ASCII digit.**
Any violation rejects the whole span, so the sentence stays literal text and
scanning resumes one character after the opening `$`. Ambiguity always resolves
to prose; there is no partial math guess.

- Stays text: `$1,250 … $1,699.99`, `costs $5 or $10`, every cell of a price
  table, `$HOME` and `$PATH` in one paragraph, `$ 5`, `5$`, `$ x $`.
- Still math: `$x^2$`, `$a+b$`, `$$x^2$$`. So **no agent formatting rule
  changes**, and `\$` keeps escaping - the patch reuses the shipped escape
  guard, replaces one text tokenizer, and leaves display `$$…$$` blocks,
  `\(…\)`, `\[…\]`, code spans and ```math fences to their own constructs.

`tests/dsh-markdown-money-math-patch.test.mjs` drives the released tokenizer
itself and pins every case above. Drop the patch when a Harness release
registers a guarded math text extension
(`packages/client/ui-primitives/src/markdown/parse.ts` calls `math()` with no
options and no extension point); the image build fails on the drifted anchor
instead of silently dropping the behaviour, and `scripts/verify.sh` proves a
running deployment serves the patched chunk.

## Native terminal workflow

Harness owns the terminal in the right sidebar. Open a conversation,
add a **Terminal** tab, and select Bash. The shell runs inside the container in
that session's workspace. Output streams as it arrives; reconnecting restores
the retained screen, and closing the terminal ends its process. Processes do
not survive a Harness restart.

Agent tools follow the selected preset. Standard uses Bash and background
jobs; Minimal has a persistent Bash session. The upgrade preserves the user's
preset selection. Better Sidebar 0.24.1 no longer supplies `terminal_*` tools.
The native **Agent Browser** tab and Sidebar file activity remain available.

The image compiles the core `node-pty` dependency, then exercises a real PTY.
Authenticated browser qualification checks the terminal tab, incremental output,
reconnect, interactive input, Ctrl-C, session isolation and process cleanup.
For the isolated local browser/terminal/file-preview check:

```sh
docker exec deepseek-harness node /opt/dsh-build/verify-sidebar-client.mjs --live
```

See [the upgrade and rollback procedure](docs/harness-0.2-upgrade.md) before
recreating an existing installation. Rollback requires both the previous image
and the pre-upgrade data snapshot.

## Shared browser and visual validation

The web profile includes `dsh-ego-browser` inside the Harness image. It drives
headless Chromium through the `ego_*` tools and displays it in Better Sidebar's
native **Agent Browser** tab, with live frames and manual mouse/keyboard control.
No additional container or published browser-control port is required.

Conversation defaults and named spaces are scoped to the calling Harness session.
Cookies and site storage are deliberately shared between conversations. Browser
profiles, supporting state and screenshots live under `/data/dsh/ego-browser`,
which the updater snapshots with the rest of Harness state. Desktop-browser
cookie import is unavailable; sign in directly through the ego tab.

`ego_screenshot` returns both a PNG file result and a native Harness image
attachment. The `daytime` service declares image input in the router's catalog
today, and the router accepts image-bearing tool results. A service the document
publishes as text-only never takes another service's image modality: each row's
modalities come from the model that serves it. Actual visual interpretation must
still pass the [visual acceptance procedure](docs/visual-validation-playbook.md)
after deployment.

The adapter validates Harness authentication for stream, input and settings
routes. Chromium uses a local policy proxy for navigation, redirects and
subresources. Its child-process environment has a private browser home without
changing the agent workspace. Idle Chromium is stopped after ten minutes without
an ego tool call or manual input; logins persist, and browsing starts again on demand.

Chromium is installed at `/usr/bin/chromium` in the Harness image. Public web
targets work with the secure default. To validate an application on localhost,
a Docker network, or a trusted LAN, set this deployment-local value in `.env`
and rebuild/restart:

```sh
DSH_BROWSER_ALLOW_PRIVATE_HOSTS=true
```

This setting permits all private hosts and private subresources reachable from
the Harness container; the container adapter does not expose a
per-domain allowlist. Enable it only for trusted validation tasks, keep the
Harness on its existing trusted network boundary, and turn it off for general
browsing. Inside Chromium, `localhost` refers to the Harness container. Use a
Compose service name for a colocated application or `host.docker.internal` on
Docker Desktop for an application served by the host.

See `docs/visual-validation-playbook.md` for acceptance tests and prompts for
local and production validation agents.

## Choose a deployment mode

Remote Ollama mode is the portable default and is intended for deploying
Harness on another machine on the LAN. Compose maps the canonical `ai-router`
name directly to `REMOTE_OLLAMA_HOST`. The production router owns the OpenAI
Responses endpoint, tools, reasoning, vision, capabilities discovery and change
events, and the service IDs of the catalog it publishes; remote mode does not start a
local router service.

```sh
git clone https://github.com/astigmatism/dsh-container.git
cd dsh-container
./scripts/configure.sh --bind-address 192.168.1.50
# Set REMOTE_OLLAMA_HOST in .env to the router host's LAN address.
./scripts/deploy.sh
```

The no-flag deploy command selects remote mode for a new deployment and preserves
an existing recorded mode. Set `SERVICE_PORTAL_URL` in the private `.env` before
installation. The installer creates an operational bundle, builds a pinned
release, snapshots state, and verifies the application and Portal capability.
Existing custom Compose deployments use the explicit adoption procedure in
[portable maintenance](docs/portable-maintenance.md). It preserves their effective
configuration and rejects ambiguous service mappings; topology changes require
an explicit deployment migration.

The container-only default exposes as much of the host filesystem as the
platform permits at the stable Linux path `/host`. Native Windows Compose
mounts the Windows system drive there; native Linux mounts `/`. Existing `.env`
files do not need a platform-specific path. Set `HOST_FILESYSTEM_SOURCE` only
when intentionally limiting Harness to a narrower drive or directory.

Docker Desktop for macOS keeps containers inside a Linux VM and exposes only
locations allowed by its file-sharing settings. `/host` therefore contains the
VM root and its shared host locations (commonly below `/host/host_mnt`), rather
than unrestricted macOS root. Add needed locations in Docker Desktop's file
sharing settings when they are outside the defaults.

The POSIX deployment and maintenance scripts can also run from a WSL 2
distribution with Docker Desktop's WSL integration and Linux containers
enabled. A checkout in the WSL filesystem avoids slow source-code bind mounts.

External Ollama mode matches the source host most closely. It joins an existing
Docker network, and that network must expose the Responses-compatible router
under the alias `ai-router`. Docker bridge networks are local to one Docker
Engine, so this mode is only appropriate when Harness and the existing router
run on the same machine.

```sh
git clone https://github.com/astigmatism/dsh-container.git
cd dsh-container
./scripts/configure.sh --bind-address 192.168.1.50
# Edit OLLAMA_NETWORK in .env if it is not local-ai-ollama_default.
./scripts/deploy.sh --external-ollama
```

Managed Ollama mode is the self-contained option. It adds the pinned Ollama
image, the vendored router, the captured active-model marker, and both models
present on the source host.

```sh
git clone https://github.com/astigmatism/dsh-container.git
cd dsh-container
./scripts/configure.sh --bind-address 192.168.1.50
# Review GPU/model values in .env, especially LLAMA_ARG_TENSOR_SPLIT.
./scripts/deploy.sh --managed-ollama
```

Managed mode requires the NVIDIA Container Toolkit and enough storage/VRAM for
the selected models. Its first start pulls approximately 58 GB. Set
`PULL_OLLAMA_MODELS=0` if the model store is already populated, or edit
`config/ollama-models.txt` if only the active model should be installed. The
source stack selected three GPUs; review both `GPU_DEVICE_IDS` and the captured
`15,10,8` tensor split whenever the destination GPU layout differs.

All modes bind to loopback unless `--bind-address` is supplied. The router's
admin ports remain loopback-only by default even when Harness is exposed on a
trusted LAN.

`DSH_DEPLOYMENT_MODE` starts blank in a newly generated `.env`. Bootstrap accepts
a recorded external, remote, or managed mode and rejects duplicated or conflicting
values. The operational manifest records the selected mode before any cutover.
Subsequent maintenance uses that manifest and rejects a conflicting mode flag;
it does not modify the old checkout's `.env`.

## Move a deployment to another router

Which router a deployment uses is an environment fact, not a property of the
source or of the mode that created it. **`REMOTE_OLLAMA_HOST` in the deployment's
private `.env` is the single authoritative setting**, and every update re-derives
the running configuration from it instead of carrying forward whatever address
the operational model was created with. The application itself always addresses
the router as `http://ai-router:11434/v1`, so moving a consumer re-points that
one name and touches nothing else: no settings, sessions, credentials or models.

```sh
# From a checkout, pointing at the operational bundle (the Service Portal's
# update button runs the same script from inside that bundle):
scripts/update-and-restart.sh router --manifest data/operations/deployment.json
scripts/update-and-restart.sh set-router --router 192.168.1.23 --router-probe \
  --manifest data/operations/deployment.json
scripts/update-and-restart.sh --manifest data/operations/deployment.json   # apply: recreate + verify
```

`set-router` writes the one setting and prints the value to roll back with;
`--router-probe` first requires the new router to answer its capabilities
route, so a consumer is never moved onto a router that is not serving. The same
edit made by hand works identically — nothing else is needed. `router` and
`update --dry-run` both report the decision, the file it came from, and the
address it replaces, without changing anything. The update itself does not
succeed until the recreated container is inspected and found to resolve
`ai-router` to the address the setting names.

Accepted spellings are a bare host (`192.168.1.23`, `router.lan`), a host with
the router port, or a router base URL (`http://192.168.1.23:11434`, optionally
with `/v1`). An optional `REMOTE_OLLAMA_ADMIN_HOST` records the admin base
(defaulted to port 11435 of the same host) for reports and verification. An
endpoint the container could not use — TLS, another port, a name that does not
resolve, or this machine's own loopback — fails before anything is written or
deployed.

The setting is resolved in this order, and a file lower down that disagrees is
reported rather than ignored: an explicit `$DSH_ROUTER_ENV_FILE`, the environment
file recorded by adoption, the deployment `.env` above the operational directory,
the operational record `data/operations/env`, and finally the environment file
imported at adoption. The decision is recorded per deployment in
`data/operations/router.json` and snapshotted with the model, so a rollback
restores the mapping and its explanation together.

Only remote mode reads it. External and managed modes resolve `ai-router` inside
Docker (a shared network, or the bundled router), and an update removes a stale
alias from those deployments rather than leaving one behind.

**Migrating gradually, one consumer at a time.** Several routers can serve the
network at once, and each consumer chooses independently. To move one: probe and
`set-router` on that host, update it, confirm inference and model discovery on
the new router, and only then retire the old router. The old router keeps
serving every other consumer throughout — a move is a client-side re-point, so
the previous router stays the backstop and the rollback is the same command with
the previous value. Never stop a router because "the last known consumer moved";
the deployment list below is how that is checked.

**A consumer must be schema-2 aware before a multi-host router.** Pointing a
revision older than `d2a0332` at a router that publishes several names for one
model lists that model once per name and never resolves the aliases, and the
resident verification fails on the mismatch. Upgrade such a deployment first, then move it. `verify-resident-client.mjs`
and the update verification are the check that both halves agree.

[Router migration](docs/ROUTER_MIGRATION.md) records that precondition, the
ordered per-consumer procedure, and which deployments are on which router today.

## Persisted settings lifecycle

`config/settings.yaml` seeds **one route per router**: `local-ollama`, with one
placeholder model (`daytime`) and placeholder 128K limits until the first
successful discovery. Discovery replaces that route with the catalog its router
publishes — one model row per service ID, titled with the names that router
publishes for them — and rewrites the route's `displayName` to the name the
router publishes for itself (`llm-router` today). `local-everyday` and
`local-trial` are **retired provider IDs**: earlier releases gave each service
its own route, and they now exist only to rewrite persisted selections onto the
catalog route (a session recorded on `local-everyday` becomes `local-ollama`
with model `nighttime`); the rewrite runs first and discovery then unsets the
route itself, on the next sync. The
former 256K selection is retired. Canonical model IDs (which change with every AI
Runtime configuration) are never configured or stored; they appear only as
information in discovery logs. The seeded default is `local-ollama/daytime`;
nothing in a seed, a migration or a verification selects an opt-in service such
as `trial`.

Discovery follows the router as the [client contract](docs/llm-router-contract.md)
requires. At startup it reads `GET /v1/router/capabilities`, then subscribes to
`GET /v1/router/events`. While the stream is down it polls every 30 seconds
with `If-None-Match`, and reconnects with a 3 → 30 second backoff. A stream with
no bytes for 60 seconds counts as dead. Each new `revision` re-synchronizes
immediately, and settings updates push the new states to open pickers. Each
model is evaluated on its own:

| Router state | Picker | Requests |
| --- | --- | --- |
| Listed and `available` with complete metadata | the title the router publishes for that model, verbatim | sent; context budget = `context_window` − `context_safety_reserve` |
| In `offline_services` | that title (or the name it publishes with), row disabled | fail at once, no retries |
| Listed with `available: false`, or no router answering at all | that title, row disabled | fail at once, no retries |
| `accepting_requests: false` (drain or maintenance) | that title, row disabled | wait 2 → 30 s without switching models |
| Metadata incomplete, invalid or warning-bearing | that title, row disabled | fail at once, no retries |

A router publishes models, not categories, so Harness adds nothing to the list and
nothing to a title: no state word, no marker, no qualifier, and no heading of its
own above the list. `router.name` is still recorded as the name of the route — that
is the router naming itself, and it is what settings and verification call the
route — but a menu heading groups the router's models into a category the router
never published, so while one provider supplies the list the rows render
ungrouped, and headings return only when a second provider genuinely exists. What
a model is doing is said by its recorded state and by whether its row can be
chosen, never by editing its name.

One row per entry in `models[]`, addressed by that entry's `service`. Its aliases
are other names for the same model: `nighttime`, `local-active` and the canonical
ID all address the 256K model, `metadata.alias_display_names` says nothing new about
them, and none of them is a second model. A name the document stops mentioning is
not a model either, so its row goes; a selection naming an alias keeps naming that
model under the service the router publishes. Today's router publishes two models,
so the picker is two rows — `Qwen3.8 Flash-Next (256K)` and
`Qwen3.8 Flash-Next IQ3_XXS (64K)` — with the 64K model's `daisy` name addressing it
directly.

The state, label and message above are recorded **per model**, in
`llm-pi-ai.providers.local-ollama.residentStates.<service>`. The route keeps
`residentUnavailable` and `residentState` only for router-wide facts: a router
that answers nothing or publishes an unreadable document, its configuration ID,
the services it offers, and the service its document calls its default.

Limits change only while a model is available. Otherwise its last limits are
kept, marked stale and not acted on. Request errors are classified by the
router's `error.code` before HTTP status. `SERVICE_OFFLINE` and
`MODEL_NOT_FOUND` end the request at once and re-synchronize.
`BACKEND_UNAVAILABLE` uses the provider's bounded retries, after which the
model is marked unavailable. `BACKEND_DRAINING` and `MAINTENANCE_MODE` wait.
Queue keepalive comments count as stream activity, so a request waiting in the
router queue is never abandoned by the idle timer. Every router request carries
`X-Client-Name: deepseek-harness/<instance>`. The instance comes from
`HARNESS_CLIENT_INSTANCE`, then `HARNESS_TLS_IP`, then the container hostname.
Transitions are logged per service, for example
`nighttime: available → offline (flash-next-solo-128k)` and
`trial: unavailable → available`.

A normal image update atomically migrates the repository-owned router route
before Harness launches. The update rewrites retired route IDs onto the catalog
route in settings, defaults and compaction policies, and lists and state-checks
an opt-in service such as `trial` without ever selecting it; which names are
opt-in is the plugin setting `optInServices`, whose default is `[ trial ]`.
Existing sessions move to the
service ID on their next request. It preserves external providers and defaults,
including Bedrock, credential storage, session history and unrelated settings.
Only invalid local settings stop startup. An unreachable router starts Harness
with its stored settings and every model it carries unavailable, and discovery recovers
automatically. See [optional residents and override adoption](docs/optional-residents.md)
for upgrade and rollback guidance, including executable bind mounts that can
otherwise shadow corrected image files. The router archives every generation;
treat conversations with the resident models as passing through a logged
service (contract §12).

`scripts/migrate-resident-models.mjs` uses the same synchronization for explicit
local maintenance and keeps a private backup when it changes a file.

The router route seeds `reasoning: medium` as an explicit DSH preference.
Existing agent,
request and provider choices are preserved; the router's raw `default` remains
template-defined. Output capability maxima are null under the current
unrestricted policy, so no positive request allowance, enabled thinking budget
or total generation deadline is injected. Explicit off and finite allowances
remain caller choices. The installed SDK patch preserves those choices and
leaves connection/progress/stall handling to the router. The build tests actual
installed SDK requests so null cannot become a fallback allowance.

The discovery plugin and both readiness scripts share one resolver and validator.
They accept the legacy exact alias, canonical entries with alias metadata, and
explicit alias rows whose metadata agrees with the canonical target. Unknown,
partial or contradictory output policy fails validation. The remote verifier
compares the persisted context, concurrency, output and effort mappings of every
model the route carries with current router metadata, requires each row's title
and recorded state to be the ones the router publishes, and checks the browser
requirements against the model a browser session would actually use — the saved
selection, or the service the router calls its default. A model the document
publishes as text-only is never required to advertise vision or tools.

Automatic and manual compaction and replay-safe tool pruning remain enabled.
The 70% working-context trigger is the compaction service's own
`thresholdRatio: 0.70`, set once in the managed profile instead of one
`modelPolicies` row per resident, so every model of the router route — including
a service the catalog adds later — compacts at 70% of its own discovered context
budget. Per-model policies left by earlier releases are migrated onto the catalog
route and keep their ratio. Summaries have no injected output quota; full original events remain
in durable session storage. Working-context summaries are lossy. The router
counts actual formatted input and rejects infeasible explicit allowances
without clipping them. See `scripts/patch-unrestricted-policy.mjs` and
`scripts/verify-unrestricted-wire.mjs` for the deployed integration.

The shared DSH overflow classifier is patched to recognize the router's
`CONTEXT_LIMIT_EXCEEDED` code and its “formatted input … exceeds the … token
slot” wording, while retaining all existing context-length/window forms. The
adapter preserves the complete human-readable provider detail but emits the
canonical `CONTEXT_WINDOW_EXCEEDED` failure code. That code is deliberately not
in ordinary retry policy: `compaction-basic` prunes, compacts a balanced durable
region, checkpoints it, and retries from the reduced surface at most once. If
no replacement advances the surface, the original provider failure remains
explicit.

An already-ended failed turn is never resumed automatically during deployment.
After the owner opens that task, the safest explicit recovery is to submit
`/compact`, wait for its successful checkpoint result, and then send
`Continue from where the failed turn stopped.` A normal continuation also runs
the proactive `agent/pre-step` policy before dispatch, but `/compact` makes the
one-time recovery visible and complete while the task is idle.

The Web profile also maintains a semantic-progress ledger for each human turn.
The ledger is held outside the transcript, survives automatic compaction, and
stores only counters, safe action categories, and hashes of canonical tool
semantics or normalized reasoning prefixes. It never records source, prompt,
reasoning, credential, or raw tool-argument text in routine telemetry. Exact
duplicate reads are suppressed once and cancel the turn if immediately retried;
a successful mutation or a new relevant test result advances the progress
epoch and permits a changed file to be read again.

Distinct repository reads and model continuations are not capped by raw action
counts, so broad discovery can inspect as many unique files, ranges, or related
implementation questions as the work requires. Exact duplicate reads are still
suppressed. For implementation requests with write-capable tools, a nonblocking
checkpoint at continuation 12 asks the model to begin implementation when its
discovery is complete, but never cancels a turn merely because it is still
gathering distinct evidence. Normalized reasoning prefixes of at least 128
characters direct on their second occurrence and stop on their third. These
values are centralized under
`dsh-loop-detector` in `seed/profile/managed/cordis.patch.yml`. Diagnosis and review
tasks remain read-only; duplicate-read and reasoning-cycle protection still
applies. Semantic guard cancellations use distinct reason codes and accurately
report whether implementation occurred, while the character-level repetition
detector remains enabled as an independent secondary defense. None of these
policies changes the selected model, reasoning effort, context window, sampling,
or concurrency.

Recognized shell test commands (`pytest`, `python -m pytest`, npm/pnpm/yarn/bun
`test`, `node --test`, and the common Go/Rust/Java/.NET test runners) must run
in the foreground. Background test requests receive an actionable error before
spawning a job. The native shell executor owns the deadline and process-tree
cleanup: `bash-sandbox` defaults foreground commands to 120 seconds and honors
explicit `timeoutMs` requests up to 600 seconds. This default also applies to
other foreground shell commands. The loop detector does not add another timer
or shorten an explicit deadline. Timeout results retain partial stdout/stderr
and spill-file references, with the actual timeout and recovery guidance.
User Stop remains caller cancellation and never counts as a timeout strike.

Two timeouts for the same test invocation without a source mutation or a new
completed-test milestone pause the turn with `repeated_test_timeout`. Simple
pytest invocations normalize runner/verbosity wrappers while retaining test
selectors. Dynamic or compound shell commands use their complete invocation
and working directory; `$f.py` is never mistaken for a literal test filename.
A normal failed assertion provides evidence. The guard survives transcript
compaction and resets on a new human turn. Background development servers keep
their existing policy. Indirect shell scripts and arbitrary custom runners
cannot always be recognized; explicitly bound those commands when diagnosing
a hang. A timeout alone does not establish a deadlock.

These corrections live in this repository's maintained plugin patch and Web
profile, not in manually edited installed packages or upstream Harness source.
Release the committed integration source through the normal update workflow
to every Harness installation: qualify the shipping Linux images in GitHub CI,
then use the normal deployment workflow when a production update is authorized.
Do not start Docker on the Mac for qualification. The frozen plugin
lock and image qualification verify that subsequent builds retain the patch;
upstream upgrades must refresh and requalify it when necessary.

The running status now shows the current step number, time in that step, and
total turn duration. A long turn with advancing steps is distinguishable from
one long step; the clock does not claim that the model is making useful
progress. Reloading the page retains the durable turn/step time anchors.
`useChatNode` is a prop of the memoized `ChatFlow` component, so the build also
verifies the scope of both injected statements. An anchor that survives a
release but matches inside the outer `ChatView` throws `ReferenceError:
useChatNode is not defined` while rendering and blanks the whole transcript;
that now fails the build instead of shipping.

The router route seeds `maxConcurrency: 1`, and discovery sets it to the
published `slots` summed over the **distinct** models the router offers — aliases
of one model share that model's slots, so two names of one model are not two
slots. The router's own per-model queue remains the authority: the client limit
only guarantees that Harness never admits more than the router could serve at
once. The adapter keeps provider gates independent, and the models of one route
may run simultaneously. The router queues
same-backend contention without disturbing an active generation.

Busy/rate-limit, server, transport, and empty-response failures retain at most
two bounded Harness retries; the underlying SDK retry loop is disabled.
Timeout and context-overflow failures are not in that retry set. Unrestricted
local generation has no total client deadline or implicit output quota. The
Harness now honors `streamIdleTimeoutMs` even for unrestricted models (fifteen
minutes in the seeded settings), independently of the router's backend-progress
watchdog. Inactivity expiry and user Stop close the HTTP request and response
body, release the provider slot, and preserve the durable task history. A
stream that continues producing model events resets the inactivity timer.
Existing installations preserve their provider settings; set each provider's
`streamIdleTimeoutMs` to `900000` through Harness settings to adopt this allowance.
The router route sets `cacheRetention: none` so pi-ai omits an unnecessary OpenAI
`prompt_cache_key` field; the production backend still performs its own
volatile slot-prefix caching. Reasoning summaries and opaque signatures are
stored separately in replay state and reconstructed before tool calls on
tool-result continuations.

`scripts/configure.sh` initializes missing legacy settings from
`config/settings.yaml`. On first 0.1.7 startup, the repository migrator moves
those values into `data/dsh/profiles/web/cordis.patch.yml`, maps renamed settings
namespaces, archives `settings.yaml` as `settings.yaml.imported`, and retains
`profile-before-0.1.7.yaml`. Invalid inputs stop startup before Harness launches.

The `dsh-container-profile` bundle under `seed/profile/managed/` owns maintained
defaults. The final writable profile owns user preferences and is never replaced
by runtime synchronization. The `.container-settings-v1.json` receipt prevents
subsequent startup/configuration runs from recreating `settings.yaml`. Settings
may be saved atomically with mode `0600`; `0600`, `0640` and `0644` are accepted
by verification. The service UID must own the file.

The build applies the maintained compaction and pruning policy inside every
shipped agent preset: 70% pressure as the compaction service's own default, so
every model of the router route inherits it, zero extra headroom,
one overflow recovery, and no injected summary-output quota. Host copies stay
disabled to avoid duplicate services. Persisted custom preset definitions retain
precedence over these defaults.

## First login and TLS

The gateway requires a deployment-local username and password. On first setup,
`configure.sh` generates a random password and records it only in the ignored,
mode-0600 `.env` file. It never prints the value. Inspect that file privately
when signing in. No shared login or fallback password is built into the gateway.

Updates automatically migrate an existing gateway login into the private `.env`
before Compose validation. The updater verifies the container's project, checkout,
gateway data mount, and persisted login hash, then saves the same credentials
without printing or rotating them. Configuration, deployment, and boot recovery
use the same preflight. Valid private credentials are retained unchanged.
`python3 scripts/gateway-credentials.py --check .env` checks migration feasibility
without writing anything; the updater's `--dry-run` includes this check.

If the existing gateway cannot be verified or credentials conflict, maintenance
stops before changing services. Provision the login privately with
`./scripts/change-password.py --username YOUR_USER`, which accepts
passwords of at least eight characters, updates only the private `.env`, and
never places the password in shell history. Recreate the gateway with your
normal mode's Compose files (`up -d --no-deps gateway`) to activate the change;
`docker compose restart` alone does not reload environment variables. Startup
converges the private PBKDF2 hash to the configured login, preserving a matching
hash across restarts. Other deployment settings and conversation data remain.

Open `http://HOST:3081/` for the portable, no-certificate-install login. Browser
navigation opens a normal sign-in page and creates an HTTP-only, same-site
session cookie after the stored gateway credentials are accepted. HTTP Basic
Auth remains available for non-browser clients. Sessions last 30 days by
default and are persisted in `data/gateway/sessions.json`, so they survive
gateway restarts until they expire. Override the lifetime in seconds with
`HARNESS_SESSION_TTL_SECONDS` in the private `.env`.

Harness also authenticates its own browser and RPC carrier.
The container entrypoint generates a fresh 32-byte launch token on every
start, stores it as `data/backend-auth/launch-token` with mode `0600`, and supplies
the same value to Harness. The gateway sees that file through a read-only
mount, exchanges it over the shared loopback namespace for Harness's
authority-bound cookie, and adds that cookie only after the existing external
gateway authentication succeeds. The private token and upstream cookie are
never sent to the browser. Deployment verification requires a real HTTPS page
request to pass through both authentication layers, not merely the gateway's
own health endpoint.

HTTPS remains available at `https://HOST:3443/` when browser microphone access
is needed. That optional path requires downloading `http://HOST:3081/ca.crt`
and trusting the local CA on the browser device; ordinary Harness use does not.

## Speech-to-text and text-to-speech

The captured `.env.example` points at the private voice host on `192.168.1.22`.

Dictation is the official Harness **Voice Input** plugin
(`@deepseek-ai/dsh-experimental-voice-input-bundle`), enabled in the profile
bundle list. Its microphone sits between the model selector and Send; clicking
it opens a capture row whose waveform is redrawn 20 times a second from the
measured microphone level, and stopping inserts the transcript at the caret so
it can be edited before sending. Recordings travel to Harness over the same
authenticated carrier every other browser call uses — as 16 kHz mono PCM16 WAV,
never as a browser-side third-party request. Harness hands the recording to the
`whisper-lan` recognizer (`plugin/dsh-speech-whisper`), which forwards it to
faster-whisper with the captured model. The local `sensevoice-local` recognizer
is also in the roster; selecting it needs a one-time ~240 MB model download
through the plugin's own details page and never leaves this machine.

A recording belongs to the person, not to the window: clicking away to another
application, or minimizing the browser, leaves the capture running, and the
transcript arrives when the recording is stopped. Upstream ends a live recording
at the first loss of focus and discards a take whenever recognition fails once,
so this image patches both shapes (`scripts/patch-dsh-voice-background.mjs`): a
take ends on Stop, Escape, a Session switch or a warned page unload, and a failed
recognition is re-sent — the same audio, twice more — before any error is shown.
The ceiling below still applies, so a recording left running in the background
keeps its first five minutes.

Deployment values come from the environment (`STT_BASE_URL`, `STT_MODEL`,
`STT_TIMEOUT_MS`) and are read by this process, which is why
`secrets/stt_api_key` is mounted here as well as into the gateway. An empty URL
or key leaves the recognizer registered but not ready: the microphone then opens
the plugin's own guidance instead of recording, and the browser never sees the
key. The longest accepted recording is the `api-speech-to-text` row in
`seed/profile/managed/cordis.patch.yml`, kept equal to
`STT_MAX_RECORD_SECONDS`.

A maintained deployment reads neither file when it updates: adoption renders
`compose.yaml` and `.env` once into the private operational `compose.json`, and
that file then carries the Harness environment across every update. Adding one of
these names for the first time therefore means editing and reviewing the
operational configuration — see
[`docs/portable-maintenance.md`](docs/portable-maintenance.md) — and
`maintenance/main.py update --dry-run` validates the edit before it is used.
Editing only `.env` moves the gateway's proxy and leaves dictation unconfigured,
which looks like a broken microphone rather than a missing setting. Where the
deployment already bind mounts the host home, `STT_API_KEY_FILE` may name the
credential at its own path instead of mounting the same secret a second time.

The gateway keeps its authenticated `/local-stt/transcriptions` and
`/local-tts/speech` proxies. Dictation no longer needs them — they remain the
deployment's proof that the voice host answers, and the TTS proxy defaults to
model `tts-1` and Kokoro voice `af_heart` when a client omits them.

The home-network STT token is intentionally tracked so a fresh Harness
deployment has working dictation. The distinct TTS token remains ignored:

- `secrets/stt_api_key` — tracked home-network configuration
- `secrets/tts_api_key` — ignored deployment-local configuration

An empty URL or key disables only that speech service. Deployment verification
checks the authenticated disabled response when the STT URL is empty; a
configured URL still requires its key and a healthy backend. The Docker build context
excludes `secrets/`, so neither key is built into an image or returned in the
`/local-stt/config` or `/local-tts/config` responses. Compose mounts the STT
key into Harness and the gateway; the TTS key only into the gateway.

To replace the tracked STT token from an OpenWebUI SQLite database without
printing it:

```sh
./scripts/import-openwebui-stt.py \
  --database /path/to/open-webui/data/webui.db \
  --output ./secrets/stt_api_key
```

To reproduce the full GPU voice stack on a Linux/NVIDIA host, review
`speech/README.md`, copy `speech/.env.example` to `speech/.env`, and deploy
`speech/compose.yaml`. Its source revisions, image digests, model identifiers,
and captured reference test are in `config/speech.lock.json`.

Run a live TTS-to-STT round trip against the configured voice services:

```sh
./scripts/verify-speech.sh
```

Dictation is a required deployment invariant. Image qualification renders the
current Harness composer and fails unless exactly one microphone control mounts
and the retired one is gone. Every `deploy.sh` and `update-and-restart.sh` run
also executes the same check against the deployed browser client with a fake
microphone device: it starts a recording, requires the waveform to be redrawing
from the live signal, requires that recording to survive the page being
backgrounded and losing window focus, requires it to settle into a transcript or
an honest failure row, and then requires the authenticated `/local-stt/config`
route, expected STT model, non-empty private key, and live STT health. An update
cannot be reported successful if any part of that contract is missing.

The replaced microphone (`dsh-local-speech-input`, a DOM-patched button that
recorded to the gateway with no visual feedback) stays installed and selectable
in the plugin manager for one-toggle rollback. Startup performs the substitution
once per data directory, and never again: after that the operator owns which
voice bundles are enabled.

## Moving existing runtime state

Fresh deployment is the safer default. To retain existing sessions and the
same gateway TLS identity, stop the source stack and securely copy ignored runtime
state into the same paths in this checkout. To keep the canonical software and
plugin set, omit installed `node_modules` and `data/dsh/.dsh-plugins/`. Preserve
the writable `profiles/web/cordis.patch.yml`, migration receipt and archived
inputs. For a pre-0.1.7 source, retain `settings.yaml` and its profile patch so
the one-time migration can preserve preferences.

- selected contents of `data/dsh/` — sessions, indexes, and workspace metadata,
  excluding installed dependencies and managed software paths.
- `data/gateway/` — password hash, session store, local CA private key, and certificates.
- `data/router/` and `data/router-runtime/` — managed-router logs and active
  model marker, if using managed mode.
- `data/ollama/` — optional large Ollama store; copying it avoids model pulls.

Do not commit any of those directories. Startup synchronizes managed profile
software and `data/dsh/.dsh-plugins` from the image, while preserving the writable
web profile patch, sessions and workspace data.

## Host maintenance boundary

Harness runs as the configured UID/GID, mounts the broadest portable host
filesystem scope at `/host`, and has the Docker socket. This is Unix root on a
native Linux Docker Engine and the system drive on native Windows Compose. The
`--workspace` configuration option can deliberately narrow that scope while
keeping the container path `/host`. `nvidia-smi` is a constrained disposable
container proxy. `host-exec` is intentionally more powerful on a native Linux
host: it launches a short-lived privileged helper, enters the host namespaces,
and executes as host root.

The Harness process itself runs in headless Linux, so it must not dispatch
assistant-produced paths through `xdg-open` inside the container. The current
upstream release instead maps workspace paths to `dsh-resource://file/`
addresses and opens them in Harness's in-app workspace resource viewer. The
image build verifies that contract against the exact pinned browser bundles;
an upstream layout or behavior change fails the build rather than silently
restoring native host dispatch.

The pinned `dsh-better-sidebar` 0.24.1 viewer also receives a version-checked
build patch. Session-relative resources resolve against the referenced session's
working directory before entering the shared image, text, HTML, PDF, and download
adapter. Restored tabs wait for the session directory to load; absolute paths and
server-side filesystem containment remain unchanged. Image failures display an
error with Retry. Headless hosts keep native application actions disabled without
showing a desktop warning on working in-app preview cards. The build and deployment
checks verify this patch; an upstream version or bundle change requires review.
HTML documents retain the existing opaque-origin sandbox, whose request fence
rejects linked local assets. Full local sites with assets can run in the ego browser tab
when private hosts are enabled.

The CLI's dependency graph is also locked in `config/dsh-runtime.package-lock.json`
and installed with `npm ci`. Pinning only the top-level CLI admits newer internal
prereleases through upstream caret ranges. This lock pins every Harness package
to 0.2.2-rc.5 and Cordis to 4.1.0, using published packages resolved on
2026-12-09. Regenerate and review both locks with any Harness upgrade.

Ordinary `docker compose build` uses the Harness version and upstream commit
pinned in `Dockerfile` on Windows, macOS, and Linux. Legacy `DSH_VERSION` and
`DSH_UPSTREAM_COMMIT` values in `.env` or the calling shell are ignored, so an
older deployment configuration cannot select a runtime incompatible with the
checked-in dependency lock. Keep host-specific `.env` settings when pulling
updates; there is no need to regenerate that file. `HARNESS_IMAGE` remains a
customizable image name/tag, not a runtime version selector. The updater retains
its existing migration of recognized legacy image tags. Deployment verification
checks the installed version and image provenance against the repository pins.
Deliberate Harness upgrades must update the Dockerfile pins, runtime/profile
locks, and version-specific patches together.

Browser access to localhost, container addresses, and LAN destinations is controlled
separately by `DSH_BROWSER_ALLOW_PRIVATE_HOSTS` in the deployment's `.env`.
Set it to `true` for deployments that need to browse their own services, then run
the normal update workflow to recreate the container. This also permits private
subresources. The repository default remains `false`; this switch does not provide
a native desktop or change file-viewer permissions.

Docker Desktop's Linux VM is not the Windows kernel. On Windows, Harness can
manage the mounted Windows files and Docker resources, but `host-exec` cannot
run native Windows programs or administer Windows services. That requires a
separate Windows-native helper rather than a Linux-container setting.

The default Harness permission preset is `danger-full-access`. This is a server
maintenance agent with effective host-root capability, not a multi-tenant web
application. Keep it on loopback, a trusted LAN, or a VPN; do not publish it
directly to the Internet. Review `compose.yaml`, `scripts/host-exec.sh`, and the
gateway code before deployment.

## Boot and auto-start

The operational bundle includes `start-after-network.sh`, which uses its manifest
and generated Compose configuration to recreate and verify the application,
including the Portal button. It shares the updater's lock and recovers interrupted
transactions before another operation. Docker restart policies remain unchanged.

Adoption preserves an existing application-owned boot unit and redirects its
working directory and entrypoint to the operational bundle. Unit contents are
included in recovery snapshots. If the host user bus is unavailable, status
records the required `systemctl --user daemon-reload`; existing enablement remains
in place. No particular host bootstrap service is required. Other boot managers
can invoke the same installed entrypoint once Docker and networking are ready.

The source-tree boot script and installer remain available for legacy installations.
After adoption the source-tree entrypoint delegates to the operational bundle.
See [boot migration and recovery](docs/portable-maintenance.md) before retiring
an old checkout or changing a boot arrangement.

## Operations

Validate the repository and generated Compose configuration:

```sh
./scripts/configure.sh
./scripts/check.sh
```

Every Harness deployment must expose the Service Portal **Update and restart**
button. The shared updater fetches a pinned source release into temporary storage,
builds and verifies images, snapshots application state, and performs a verified
redeployment with automatic rollback. A retained source checkout is not required.
No local override may disable the update capability.

Set the deployment-local `SERVICE_PORTAL_URL` before installation. Existing
installations require one reviewed adoption through `scripts/deploy.sh --adopt`;
this installs a private operational bundle without rewriting checkout contents,
credentials, sessions, or machine-local settings. No production deployment is
implied by a repository update.

See [portable maintenance, custom Compose adoption, and recovery](docs/portable-maintenance.md)
for commands, configuration, external TLS support, and qualification. The existing
remote, external, and managed topologies and intentional model/speech endpoints
remain supported. Use `./scripts/check.sh --host` for checks without Docker;
container qualification runs with `./scripts/check.sh --build` in GitHub CI.

The rebuild refreshes the canonical profile in the image, and container start
synchronizes the runtime software-managed profile from that image. It compares
file contents, repairs changed or missing files, and removes obsolete plugins
while leaving matching dependencies in place. This avoids copying and deleting
thousands of unchanged files on Docker Desktop host mounts at every restart.
Changed files are replaced atomically, and Harness starts only after the full
synchronization succeeds. Saved settings and sessions are outside these managed
directories and remain intact.

Verify a running external, remote, or managed deployment:

```sh
./scripts/verify.sh --external-ollama
./scripts/verify.sh --remote-ollama
./scripts/verify.sh --managed-ollama
```

Routine Compose commands for the default direct-remote mode are standard:

```sh
docker compose ps
docker compose logs -f --tail=200
docker compose restart
docker compose down
```

Recreate the whole project, never one service. The gateway shares the Harness
network namespace (`network_mode: service:harness`) and publishes no ports of
its own, so recreating only `harness` republishes 3081 and 3443 into the
replacement's new namespace while the untouched gateway keeps answering in the
orphaned one. Nothing listens on those ports in the new namespace, so every new
connection is refused outright, and both healthchecks keep reporting the stack
healthy because each probes `127.0.0.1` inside its own namespace. Use the
unscoped form, then confirm the pair still shares one namespace:

```sh
docker compose up -d --force-recreate
docker inspect --format '{{.Name}} {{.State.Pid}} {{.HostConfig.NetworkMode}}' \
  deepseek-harness deepseek-harness-gateway
```

The gateway's mode must name the Harness container ID that is running now. If it
names another ID, the gateway is serving an orphaned namespace and the published
ports are dead even though `docker compose ps` looks correct.

For external mode, include its overlay:

```sh
docker compose -f compose.yaml -f compose.external-ollama.yaml ps
docker compose -f compose.yaml -f compose.external-ollama.yaml logs -f --tail=200
docker compose -f compose.yaml -f compose.external-ollama.yaml down
```

For managed mode, include the overlay:

```sh
docker compose -f compose.yaml -f compose.managed-ollama.yaml ps
docker compose -f compose.yaml -f compose.managed-ollama.yaml logs -f --tail=200
docker compose -f compose.yaml -f compose.managed-ollama.yaml down
```

`docker compose down` removes containers and Compose network state, but not the
ignored `data/`, `secrets/`, images, or mounted host workspace.
