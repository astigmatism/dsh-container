#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
if [ -f "$project_dir/data/deployment/runner-image" ] && [ ! -f "$project_dir/data/deployment/adoption.json" ]; then
  exec "$project_dir/data/deployment/scripts/update-and-restart.sh" --verify "$@"
fi
mode=${1:-}
docker_compose_exit=20
configuration_exit=21
provider_exit=22
application_health_exit=23

if [ ! -f "$project_dir/.env" ]; then
  echo "Missing .env; run ./scripts/configure.sh first." >&2
  exit 1
fi

if [ -z "$mode" ]; then
  recorded_mode=$(awk -F= '$1 == "DSH_DEPLOYMENT_MODE" { print substr($0, index($0, "=") + 1); exit }' "$project_dir/.env")
  case "$recorded_mode" in
    external|remote|managed) mode=--$recorded_mode-ollama ;;
    '') mode=--remote-ollama ;;
    *)
      echo "Invalid DSH_DEPLOYMENT_MODE in .env: $recorded_mode" >&2
      exit 2
      ;;
  esac
fi

case "$mode" in
  --external-ollama)
    compose_files="-f $project_dir/compose.yaml -f $project_dir/compose.external-ollama.yaml"
    ;;
  --remote-ollama)
    compose_files="-f $project_dir/compose.yaml -f $project_dir/compose.remote-ollama.yaml"
    ;;
  --managed-ollama)
    compose_files="-f $project_dir/compose.yaml -f $project_dir/compose.managed-ollama.yaml"
    ;;
  *)
    echo "usage: ./scripts/verify.sh [--external-ollama|--remote-ollama|--managed-ollama]" >&2
    exit 2
    ;;
esac

# Paths are controlled by this script and contain no whitespace in the normal
# clone layout. Splitting compose_files is intentional for POSIX sh.
# shellcheck disable=SC2086
compose() { docker compose --env-file "$project_dir/.env" $compose_files "$@"; }

get_env() {
  awk -F= -v wanted="$1" '$1 == wanted { print substr($0, index($0, "=") + 1); exit }' "$project_dir/.env"
}

if ! "$script_dir/verify-persisted-settings.sh"; then
  exit "$configuration_exit"
fi

if ! docker info >/dev/null 2>&1; then
  echo "Docker Engine is unavailable." >&2
  exit "$docker_compose_exit"
fi

if ! compose config --quiet; then
  echo "Docker Compose configuration validation failed." >&2
  exit "$docker_compose_exit"
fi

deadline=$(( $(date +%s) + 180 ))
while :; do
  harness_health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' deepseek-harness 2>/dev/null || true)
  gateway_health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' deepseek-harness-gateway 2>/dev/null || true)
  if [ "$harness_health" = healthy ] && [ "$gateway_health" = healthy ]; then
    break
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    if ! docker info >/dev/null 2>&1; then
      echo "Docker Engine became unavailable while waiting for Harness health." >&2
      exit "$docker_compose_exit"
    fi
    echo "Timed out waiting for Harness health (harness=$harness_health gateway=$gateway_health)." >&2
    compose ps >&2 || true
    exit "$application_health_exit"
  fi
  sleep 2
done

# Match the source used by Compose builds, including deployments whose .env
# still contains obsolete version/provenance values. Image tags are user-owned
# names and do not select the runtime version.
get_release_arg() {
  awk -F= -v wanted="ARG $1" '
    $1 == wanted { sub(/\r$/, ""); print substr($0, index($0, "=") + 1); count++ }
    END { if (count != 1) exit 1 }
  ' "$project_dir/Dockerfile"
}
if ! expected_dsh_version=$(get_release_arg DSH_VERSION) \
  || ! expected_upstream_commit=$(get_release_arg DSH_UPSTREAM_COMMIT) \
  || [ -z "$expected_dsh_version" ] || [ -z "$expected_upstream_commit" ]; then
  echo "Could not read the reviewed Harness version/provenance from Dockerfile." >&2
  exit "$configuration_exit"
fi
deployed_dsh_version=$(docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' deepseek-harness 2>/dev/null || true)
deployed_upstream_commit=$(docker inspect --format '{{ index .Config.Labels "io.astigmatism.deepseek-harness.upstream.commit" }}' deepseek-harness 2>/dev/null || true)
if [ "$deployed_dsh_version" != "$expected_dsh_version" ] \
  || [ "$deployed_upstream_commit" != "$expected_upstream_commit" ]; then
  echo "The deployed Harness image provenance does not match the repository Dockerfile." >&2
  exit "$configuration_exit"
fi
if ! compose exec -T harness node -e \
  'const expected = process.argv[1]; const actual = require("/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json").version; if (actual !== expected) { console.error(`expected ${expected}, found ${actual}`); process.exit(1); }' \
  "$expected_dsh_version"; then
  echo "The deployed Harness package version does not match its image provenance." >&2
  exit "$configuration_exit"
fi
echo "Verified DeepSeek Harness $expected_dsh_version from upstream commit $expected_upstream_commit."

if ! inventory=$(compose exec -T harness dsh plugin --profile web list); then
  if ! docker info >/dev/null 2>&1; then
    echo "Docker Engine became unavailable while reading the plugin inventory." >&2
    exit "$docker_compose_exit"
  fi
  echo "Harness did not return its plugin inventory." >&2
  exit "$application_health_exit"
fi
# The captured inventory is one list, proved identical to the built-image gate's
# by tests/captured-inventory.test.py. Keep both in step when a plugin is bumped.
for expected in \
  '@zoytown/dsh-token@0.1.3' \
  'dsh-better-sidebar@0.26.1' \
  'dsh-context@0.92.0' \
  'dsh-favicon-status@0.1.0-rc.8' \
  'dsh-follow-up-suggestions@link:' \
  'dsh-local-speech-input@link:' \
  'dsh-loop-detector@1.0.0' \
  'dsh-plugin-task-notification@0.2.1' \
  'dsh-portal-wallpapers@link:' \
  'dsh-appearance-sync@link:' \
  'dsh-ego-browser@0.9.11' \
  'dsh-session-pin@0.7.21' \
  'dsh-speech-whisper@link:' \
  'dsh-ui-appearance@0.1.32'
do
  printf '%s\n' "$inventory" | grep -Fq "$expected" || {
    echo "Missing captured plugin: $expected" >&2
    exit "$configuration_exit"
  }
done

if ! compose exec -T harness node /opt/dsh-build/patch-dsh-file-previews.mjs \
  --check --profile /data/dsh/profiles/web; then
  echo "The deployed file preview compatibility patch is missing." >&2
  exit "$configuration_exit"
fi

# The Appearance bundle ships five dark and five light starter presets. The
# repository extends both catalogs across the color spectrum; prove the live
# runtime profile still carries the extension after a container re-sync.
if ! compose exec -T harness node /opt/dsh-build/patch-dsh-appearance-presets.mjs \
  --check --profile /data/dsh/profiles/web; then
  echo "The deployed Spectrum appearance presets are missing." >&2
  exit "$configuration_exit"
fi

# Prove the browser bundle the served index.html actually loads still refuses to
# read two prices as one equation. The asset lives in the image layer, so an
# out-of-tree restore or a container recreated from an older image shows up here
# rather than as a silently mangled transcript.
if ! compose exec -T harness node /opt/dsh-build/patch-dsh-markdown-money-math.mjs --check; then
  echo "The deployed money-safe markdown math patch is missing from the served bundle." >&2
  exit "$configuration_exit"
fi

# Exercise the installed PTY as the service UID and the mounted sidebar API.
# The read-only client probe also works when the user has disabled agent tools.
if ! compose exec -T -e DSH_PROFILE_ROOT=/data/dsh/profiles/web harness \
  node /opt/dsh-build/verify-sidebar-terminal.mjs --native \
  || ! compose exec -T harness node /opt/dsh-build/verify-sidebar-client.mjs; then
  echo "The live-console terminal or browser integration failed verification." >&2
  exit "$application_health_exit"
fi

# Import the patched dsh-ego-browser loader entry from the live runtime
# profile. The image build's boot smoke check proves the seed at build time;
# this proves the re-synced runtime profile still resolves the plugin's
# third-party dependencies (playwright-core, pngjs, ws) at deployment time.
if ! compose exec -T harness node -e \
  "import('file:///data/dsh/profiles/web/node_modules/dsh-ego-browser/lib/index.js').catch((e) => { console.error(e.message); process.exit(1); })"; then
  if ! docker info >/dev/null 2>&1; then
    echo "Docker Engine became unavailable during plugin import verification." >&2
    exit "$docker_compose_exit"
  fi
  echo "The deployed plugin tree failed to import dsh-ego-browser." >&2
  exit "$configuration_exit"
fi

# Load the deployed browser client with its private launch token and require
# the local-speech plugin to mount exactly one accessible control inside the
# current Harness composer. Inventory and source checks cannot detect a UI
# integration that loaded successfully but no longer matches the composer.
if ! compose exec -T harness node /opt/dsh-build/verify-dictation-client.mjs; then
  if ! docker info >/dev/null 2>&1; then
    echo "Docker Engine became unavailable during dictation client verification." >&2
    exit "$docker_compose_exit"
  fi
  echo "The deployed Harness client did not render its local dictation control." >&2
  exit "$application_health_exit"
fi

# Import the deployed loop detector itself (not a source-side helper) and
# require the corrected generated implementation markers. This detects both a
# stale runtime profile and a patch that was present in source but not applied
# by pnpm to the installed package.
if ! compose exec -T harness node --input-type=module -e '
  import { readFile } from "node:fs/promises";
  const path = "/data/dsh/profiles/web/node_modules/dsh-loop-detector/lib/index.js";
  const plugin = await import(`file://${path}`);
  if (plugin.name !== "loop-detector" || typeof plugin.apply !== "function") {
    throw new Error("deployed loop detector exports are invalid");
  }
  const source = await readFile(path, "utf8");
  for (const marker of [
    "hasSemanticSignal",
    "primitivePeriod",
    "if (!hasSemanticSignal(segment)) continue",
    "DUPLICATE_READ_SUPPRESSED",
    "implementation-checkpoint",
    "reasoning_prefix_cycle",
    "Compaction preserved the progress guard state",
  ]) {
    if (!source.includes(marker)) throw new Error(`deployed loop detector is missing ${marker}`);
  }
  console.log("Verified corrected deployed dsh-loop-detector import and source markers.");
'; then
  echo "The deployed loop detector is stale or failed its runtime import probe." >&2
  exit "$configuration_exit"
fi

if ! compose exec -T harness node --input-type=module -e '
  import { readFile } from "node:fs/promises";
  const path = "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js";
  const source = await readFile(path, "utf8");
  if (!source.includes("dsh-container-web-launch-token-v1")) {
    throw new Error("deployed Harness is missing colocated-gateway authentication");
  }
'; then
  echo "The deployed Harness cannot share its launch-token contract with the gateway." >&2
  exit "$configuration_exit"
fi

if ! compose exec -T harness node --input-type=module -e '
  import { readFile } from "node:fs/promises";
  const path = "/data/dsh/profiles/web/node_modules/dsh-ego-browser/lib/index.js";
  const source = await readFile(path, "utf8");
  if (!source.includes("dsh-ego-container-v1")) {
    throw new Error("deployed dsh-ego-browser is missing scoped web transport compatibility");
  }
  console.log("Verified dsh-ego-browser scoped web transport compatibility.");
'; then
  echo "The deployed ego plugin is incompatible with the current web transport scope." >&2
  exit "$configuration_exit"
fi

if ! compose exec -T harness node /opt/dsh-build/verify-ego-routes.mjs; then
  echo "The deployed ego authenticated browser routes is not mounted." >&2
  exit "$application_health_exit"
fi

if ! compose exec -T harness node /opt/dsh-build/verify-appearance-sync-routes.mjs; then
  echo "The deployed appearance-sync routes are not mounted." >&2
  exit "$application_health_exit"
fi

# Exercise the exact installed adapter and pi-ai package, including dynamic
# context/output budgeting and reasoning/tool continuation, rather than
# relying only on checked-in patch markers.
if ! compose exec -T harness node /opt/dsh-build/verify-dsh-inference-contract.mjs; then
  echo "The deployed Harness inference adapter does not satisfy the local router contract." >&2
  exit "$configuration_exit"
fi

# The entrypoint migrates known providers before launch; discovery keeps them current.
# Compare to the current router contract after allowing one synchronization.
profile_deadline=$(( $(date +%s) + 45 ))
while ! profile_output=$(compose exec -T harness node /opt/dsh-build/verify-router-contract.mjs 2>&1); do
  if [ "$(date +%s)" -ge "$profile_deadline" ]; then
    printf '%s\n' "$profile_output" >&2
    echo "The configured router model contracts did not synchronize." >&2
    exit "$provider_exit"
  fi
  sleep 1
done
printf '%s\n' "$profile_output"

if ! compose exec -T harness node /opt/dsh-build/verify-resident-client.mjs --live; then
  echo "The resident model picker or application inference failed verification." >&2
  exit "$application_health_exit"
fi

# Exercise the installed compaction policy and shared context classifier with
# bounded in-memory fixtures, then resolve the live Web composition from its
# bundle layers and require the route-specific automatic policy to be active.
if ! compose exec -T harness node /opt/dsh-build/verify-dsh-context-compaction.mjs; then
  echo "The deployed Harness context-overflow recovery contract is incomplete." >&2
  exit "$configuration_exit"
fi
if ! compose exec -T harness env DSH_PROFILE_ROOT=/data/dsh/profiles/web \
  node /opt/dsh-build/verify-dsh-semantic-progress.mjs; then
  echo "The deployed Harness semantic progress guard is incomplete." >&2
  exit "$configuration_exit"
fi
if ! compose exec -T harness dsh --profile web --dump-config \
  | compose exec -T harness node /opt/dsh-build/verify-dsh-semantic-progress.mjs --effective-config; then
  echo "The effective shell deadline and repeated-test-timeout policy is incomplete." >&2
  exit "$configuration_exit"
fi
if ! compose exec -T harness dsh --profile web --dump-config \
  | compose exec -T harness node /opt/dsh-build/verify-dsh-context-compaction.mjs --effective-config; then
  echo "The effective Web composition does not mount the required compaction policy." >&2
  exit "$configuration_exit"
fi

token_enabled=$(get_env DSH_TOKEN_ENABLED)
[ -n "$token_enabled" ] || token_enabled=false
case "$token_enabled" in
  true) expected_token_policy=enabled ;;
  false) expected_token_policy=disabled ;;
  *)
    echo "DSH_TOKEN_ENABLED must be exactly true or false." >&2
    exit "$configuration_exit"
    ;;
esac
if ! compose exec -T harness dsh --profile web --dump-config \
  | compose exec -T harness node /opt/dsh-build/verify-dsh-token-policy.mjs \
      --effective-config "$expected_token_policy"; then
  echo "The effective token-plugin policy does not match the explicit deployment setting." >&2
  exit "$configuration_exit"
fi

# The browser module is generated from the pinned DSH package during the image
# build. Compile the exact deployed files and require the cancellation and
# in-app workspace-file behavior markers.
if ! compose exec -T harness node --input-type=module -e '
  import { readFile } from "node:fs/promises";
  const path = "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js";
  const source = await readFile(path, "utf8");
  Function(source);
  for (const marker of [
    "dsh-cancellation-presentation-v2",
    "dsh-step-progress-status-v2",
    "event.data.reason.kind===`error`||event.type===`llm/retry`",
    "failure.cancellation === void 0 ? {} : { cancellation: failure.cancellation }",
    "Stopped by user",
    "The session or transport lifecycle ended before this turn completed.",
    "hasInterruptionEvidence(blocks)",
    "dsh-native-file-opening-v2",
    "const FILE_ADDRESS_PREFIX=`dsh-resource://file/`;",
    "const url=fileAddressFor(sessionId,cwd,resolveWorkspacePath(",
    "ctx.sidebarRight.openResource(url)",
  ]) {
    if (!source.includes(marker)) throw new Error(`deployed conversation browser module is missing ${marker}`);
  }
  const deliverablesPath = "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-deliverables/lib/client.js";
  const deliverables = await readFile(deliverablesPath, "utf8");
  Function(deliverables);
  for (const marker of [
    "dsh-native-file-opening-v2",
    // 0.2.0-rc.2 redesign: produced-file chips unconditionally call
    // the in-app resource opener of the chat view; the legacy
    // owner/opener branches no longer exist, and the patch verifies
    // them upstream.
    "function producedFileMentions(paths,openFile,label,operations=[]",
    "owner.openFile",
    "verified Deliverables gates open actions on server-reported Host desktop metadata.",
  ]) {
    if (!deliverables.includes(marker)) throw new Error(`deployed deliverables browser module is missing ${marker}`);
  }
  console.log("Verified visible cancellation provenance and in-app workspace resource opening in the deployed browser modules.");
'; then
  echo "The deployed browser modules are missing cancellation or workspace-resource behavior." >&2
  exit "$configuration_exit"
fi

if ! compose exec -T harness node --input-type=module -e '
  import { readFile } from "node:fs/promises";
  const path = "/data/dsh/profiles/web/node_modules/@zoytown/dsh-token/lib/index.js";
  const source = await readFile(path, "utf8");
  if (!source.includes("dsh-token-session-format-v3-compat-v1")) {
    throw new Error("deployed dsh-token is missing format v3 compatibility");
  }
  console.log("Verified the retained legacy Token shim; v4 opt-in support remains unqualified.");
'; then
  echo "The deployed token plugin is incompatible with the current session format." >&2
  exit "$configuration_exit"
fi

# Reachability uses the capabilities document, never /health (LLM Router
# client contract §7); a pre-contract managed router answers its listing.
if ! compose exec -T harness node -e \
  "const h={'x-client-name':'deepseek-harness/'+(process.env.HARNESS_CLIENT_INSTANCE||require('os').hostname())};fetch('http://ai-router:11434/v1/router/capabilities',{headers:h}).then(async r=>{if(r.status===404)r=await fetch('http://ai-router:11434/v1/models',{headers:h});if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"; then
  if ! docker info >/dev/null 2>&1; then
    echo "Docker Engine became unavailable during model-provider verification." >&2
    exit "$docker_compose_exit"
  fi
  echo "The configured model provider is unavailable or rejected access." >&2
  exit "$provider_exit"
fi

if [ "$mode" = --remote-ollama ]; then
  remote_host=$(get_env REMOTE_OLLAMA_HOST)
  [ -n "$remote_host" ] || remote_host=192.168.1.4
  resolved_hosts=$(compose exec -T harness getent hosts ai-router 2>/dev/null \
    | awk '{ print $1 }' | sort -u)
  if [ "$resolved_hosts" != "$remote_host" ]; then
    echo "Remote mode resolved ai-router to '$resolved_hosts' instead of REMOTE_OLLAMA_HOST '$remote_host'." >&2
    exit "$provider_exit"
  fi
  if ! compose exec -T harness node /opt/dsh-build/verify-router-contract.mjs --mode remote; then
    echo "The direct remote router did not satisfy the configured model contracts." >&2
    exit "$provider_exit"
  fi
fi

# Trusted TLS gateway verification. verify-gateway-tls.sh probes
# https://HARNESS_TLS_IP:HARNESS_HTTPS_PORT/healthz from the caller's network
# namespace on the host. When invoked from an isolated maintenance runner
# (SERVICE_PORTAL_UPDATE_DELEGATED=1 or DSH_UPDATE_DELEGATED=1), 127.0.0.1 in
# the caller is the runner itself, so it instead runs the same trusted probe
# with full certificate-chain and IP verification inside the gateway
# container's network namespace. It exits 20 (Docker unavailable) or 23
# (verification failed); set -e propagates that classification here.
"$script_dir/verify-gateway-tls.sh"

# Prove that an externally authenticated request is also authenticated to the
# new upstream Harness browser/RPC layer. /healthz terminates at the gateway
# and cannot catch a missing backend cookie exchange.
if ! compose exec -T gateway node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { get } from "node:https";
  const authorization = `Basic ${Buffer.from(`${process.env.HARNESS_AUTH_USERNAME}:${process.env.HARNESS_AUTH_PASSWORD}`).toString("base64")}`;
  const request = get({
    hostname: "127.0.0.1",
    port: Number(process.env.HARNESS_HTTPS_PORT || 3443),
    path: "/",
    ca: readFileSync("/data/gateway/tls/ca.crt"),
    headers: { authorization, host: `127.0.0.1:${process.env.HARNESS_PUBLIC_HTTPS_PORT || 3443}` },
  }, (response) => {
    const chunks = [];
    response.on("data", chunk => chunks.push(chunk));
    response.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      process.exit(response.statusCode === 200 && body.includes("DeepSeek Harness") ? 0 : 1);
    });
  });
  request.on("error", () => process.exit(1));
'; then
  echo "The authenticated gateway could not establish its private Harness backend session." >&2
  exit "$application_health_exit"
fi
echo "Verified authenticated gateway-to-Harness browser proxying."

# Verify the authenticated dictation route. Explicitly disabled speech must
# report disabled; a configured service still requires its key and health.
if ! compose exec -T gateway node /opt/dsh-gateway/verify-dictation-backend.mjs; then
  if ! docker info >/dev/null 2>&1; then
    echo "Docker Engine became unavailable during dictation backend verification." >&2
    exit "$docker_compose_exit"
  fi
  echo "The deployed local dictation backend contract is unavailable." >&2
  exit "$application_health_exit"
fi

if [ "$mode" = --managed-ollama ]; then
  if ! compose exec -T ollama ollama show qwen3.8:27b-mtp-q8_0 >/dev/null; then
    if ! docker info >/dev/null 2>&1; then
      echo "Docker Engine became unavailable during managed-model verification." >&2
      exit "$docker_compose_exit"
    fi
    echo "The required managed model is unavailable." >&2
    exit "$provider_exit"
  fi
  if ! compose exec -T ai-router node -e \
    "fetch('http://127.0.0.1:11434/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"; then
    if ! docker info >/dev/null 2>&1; then
      echo "Docker Engine became unavailable during managed-router verification." >&2
      exit "$docker_compose_exit"
    fi
    echo "The managed model router is unavailable." >&2
    exit "$provider_exit"
  fi
fi

if ! compose ps; then
  echo "Docker Compose could not report the verified deployment." >&2
  exit "$docker_compose_exit"
fi
echo "Verified DSH 0.2.2-rc.5, persisted runtime settings, canonical plugins, authenticated HTTPS gateway, and Ollama router reachability."
