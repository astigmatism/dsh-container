#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
build=0
rehearsals_only=0

# A failing script like this one reports only "Process completed with exit code 1"
# in a check run, and the log is otherwise the only signal. Each stage of the image
# path names itself, so a red run annotates the stage that failed and can be acted
# on without opening a log.
stage_name="source checks"
stage() {
  stage_name=$1
  printf 'check.sh: %s\n' "$1"
}
trap 'status=$?
if [ $status -ne 0 ]; then
  printf "::error::check.sh failed in stage \"%s\" (exit %s)\n" "$stage_name" "$status" >&2
fi' EXIT

# Synthetic credentials belong only to static configuration checks. Do not
# let them conceal missing private credentials in upgrade/recovery tests.
compose_check() {
  HARNESS_AUTH_USERNAME=compose-check-user HARNESS_AUTH_PASSWORD=compose-check-password \
    docker compose "$@"
}

case "${1:-}" in
  '') ;;
  --build) build=1 ;;
  --docker-rehearsals) build=1; rehearsals_only=1 ;;
  --host)
    # No Docker invocation on development hosts. Container qualification is CI-only.
    host_guard=$(mktemp -d)
    trap 'rm -rf "$host_guard"' EXIT HUP INT TERM
    printf '%s\n' '#!/bin/sh' 'echo "Docker is forbidden in --host checks" >&2' 'exit 99' >"$host_guard/docker"
    chmod +x "$host_guard/docker"
    PATH="$host_guard:$PATH"
    export PATH
    for shell_file in "$project_dir"/scripts/*.sh "$project_dir"/tests/*.sh "$project_dir/start-after-network.sh"; do
      sh -n "$shell_file"
    done
    python3 -B "$project_dir/tests/maintenance.test.py"
    python3 -B "$project_dir/tests/router-endpoint.test.py"
    (cd "$project_dir" && python3 -B -c 'from maintenance.qualification import registered_files; registered_files(".")')
    python3 -B "$project_dir/tests/upgrade-recovery.test.py"
    python3 -B "$project_dir/tests/captured-inventory.test.py"
    node --test "$project_dir/tests/external-tls.integration.mjs"
    node --test "$project_dir/tests/verification-inference.test.mjs"
    # LLM Router client contract (docs/llm-router-contract.md): synthetic
    # capabilities documents, event stream and error codes; no live router.
    node --test "$project_dir/tests/llm-router-contract.test.mjs" \
      "$project_dir/tests/router-model-discovery.test.mjs" \
      "$project_dir/tests/router-provider-remote.test.mjs" \
      "$project_dir/tests/resident-settings-migration.test.mjs" \
      "$project_dir/tests/dsh-resident-availability.test.mjs" \
      "$project_dir/tests/dsh-llm-pi-ai-patch.test.mjs" \
      "$project_dir/tests/local-inference-contract.test.mjs" \
      "$project_dir/tests/dsh-context-compaction-policy.test.mjs" \
      "$project_dir/tests/router-client-wire.test.mjs"
    # Service Portal wallpaper hand-off (plugin dsh-portal-wallpapers): host
    # routes against a faked portal, browser half against a faked browser.
    node --test "$project_dir/tests/portal-wallpapers.test.mjs"
    # Deployment-shared appearance (plugin dsh-appearance-sync): host routes,
    # CAS semantics, and media collection against a faked storage domain; the
    # browser half against a faked browser.
    node --test "$project_dir/tests/appearance-sync.test.mjs"
    # Voice input: the Whisper recognizer's transport against a faked speech
    # service, and the one-time bundle substitution that retires the old
    # microphone without ever fighting an operator's later choice.
    node --test "$project_dir/tests/dsh-speech-whisper.test.mjs" \
      "$project_dir/tests/voice-bundle-activation.test.mjs"
    exit 0
    ;;
  -h|--help)
    echo "usage: ./scripts/check.sh [--host | --build | --docker-rehearsals]"
    exit 0
    ;;
  *)
    echo "usage: ./scripts/check.sh [--host | --build | --docker-rehearsals]" >&2
    exit 2
    ;;
esac

sh -n "$project_dir/entrypoint.sh" "$project_dir"/scripts/*.sh "$project_dir"/tests/*.sh

# The boot-service scripts must stay shellcheck-clean. SC1007 is excluded:
# the repository's standard `CDPATH= cd --` idiom is a shellcheck false
# positive.
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -s sh --severity=warning --exclude=SC1007 \
    "$project_dir/start-after-network.sh" \
    "$project_dir/scripts/install-boot-service.sh" \
    "$project_dir/scripts/deploy.sh" \
    "$project_dir/scripts/update-and-restart.sh"
else
  echo "shellcheck is not installed; skipping the shell lint step."
fi

"$project_dir/tests/update-and-restart.test.sh"
"$project_dir/tests/persisted-settings.test.sh"
"$project_dir/tests/deployment-mode.test.sh"
"$project_dir/tests/service-portal.test.sh"
"$project_dir/tests/compose-topology.test.sh"
python3 "$project_dir/tests/gateway-credentials.test.py"
python3 "$project_dir/tests/upgrade-recovery.test.py"
python3 "$project_dir/tests/router-endpoint.test.py"
python3 "$project_dir/tests/runtime-release.test.py"
python3 "$project_dir/tests/captured-inventory.test.py"
python3 "$project_dir/tests/runtime-profile-sync.test.py"
"$project_dir/tests/delegated-gateway.test.sh"
"$project_dir/tests/dictation-validation.test.sh"
"$project_dir/tests/profile-lockfile.test.sh"
"$project_dir/tests/boot-service.test.sh"

python3 - "$project_dir" <<'PY'
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
for relative in (
    "config/active-model.json",
    "config/dsh-runtime.package-lock.json",
    "config/plugins.lock.json",
    "config/speech.lock.json",
    "seed/profile/package.json",
    "seed/profile/pnpm-lock.yaml",
    "ollama-router/package.json",
):
    path = root / relative
    if path.suffix == ".json":
        json.loads(path.read_text(encoding="utf-8"))
for relative in (
    "scripts/change-password.py",
    "scripts/import-openwebui-stt.py",
    "scripts/record-deployment-mode.py",
):
    source = (root / relative).read_text(encoding="utf-8")
    compile(source, relative, "exec")
PY

compose_check --env-file "$project_dir/.env.example" \
  -f "$project_dir/compose.yaml" config --quiet
compose_check --env-file "$project_dir/.env.example" \
  -f "$project_dir/compose.yaml" \
  -f "$project_dir/compose.external-ollama.yaml" \
  config --quiet
compose_check --env-file "$project_dir/.env.example" \
  -f "$project_dir/compose.yaml" \
  -f "$project_dir/compose.remote-ollama.yaml" \
  config --quiet
compose_check --env-file "$project_dir/.env.example" \
  -f "$project_dir/compose.yaml" \
  -f "$project_dir/compose.managed-ollama.yaml" \
  config --quiet
compose_check --env-file "$project_dir/speech/.env.example" \
  -f "$project_dir/speech/compose.yaml" config --quiet

# Syntax-check the JavaScript on the Node that actually ships. A second copy of
# the base-image pin drifts the way this one did: the Dockerfile moved to Node
# 24 and this sweep kept parsing with Node 22.
node_image=$(sed -n 's/^ARG NODE_IMAGE=//p' "$project_dir/Dockerfile")
docker run --rm --network none --read-only --tmpfs /tmp \
  --volume "$project_dir:/src:ro" --workdir /src --entrypoint /bin/sh \
  "$node_image" -eu -c '
    node --check gateway/server.mjs
    node --check plugin/dsh-local-speech/client.js
    node --check plugin/dsh-speech-whisper/index.js
    node --check plugin/dsh-speech-whisper/provider.js
    node --check scripts/reconcile-voice-bundles.mjs
    node --check scripts/verify-dictation-roundtrip.mjs
    node --check scripts/qualification-speech-service.mjs
    node --check seed/profile/plugins/dsh-follow-up-suggestions/client.js
    node --input-type=module --check < seed/profile/plugins/dsh-follow-up-suggestions/index.js
    node --input-type=module --check < seed/profile/plugins/dsh-follow-up-suggestions/suggestions.js
    node --check seed/profile/plugins/dsh-portal-wallpapers/client.js
    node --input-type=module --check < seed/profile/plugins/dsh-portal-wallpapers/index.js
    node --check seed/profile/plugins/dsh-appearance-sync/client.js
    node --input-type=module --check < seed/profile/plugins/dsh-appearance-sync/index.js
    node --check seed/plugins/dsh-web-search-free.js
    node --input-type=module --check < seed/plugins/dsh-router-model-discovery.js
    node --check scripts/patch-dsh-resident-availability.mjs
    node --check scripts/verify-resident-availability.mjs
    node --check scripts/patch-dsh-llm-pi-ai.mjs
    node --check scripts/patch-unrestricted-policy.mjs
    node --check scripts/verify-unrestricted-wire.mjs
    node --check scripts/verify-router-client-wire.mjs
    node --check scripts/verify-dsh-session-control.mjs
    node --check scripts/initialize-sidebar-settings.mjs
    node --check scripts/verify-sidebar-terminal.mjs
    node --check scripts/verify-sidebar-client.mjs
    node --check scripts/verification-browser.mjs
    node --check scripts/verify-file-previews.mjs
    node --check scripts/verify-resident-client.mjs
    node --check scripts/migrate-resident-models.mjs
    node --check scripts/migrate-profile-settings.mjs
    node --check scripts/patch-dsh-session-pin.mjs
    node --check scripts/patch-dsh-appearance.mjs
    node --check scripts/patch-dsh-appearance-presets.mjs
    node --check scripts/patch-dsh-preset-policy.mjs
    node --check scripts/verify-native-terminal-client.mjs
    node --check scripts/verify-session-migration.mjs
    node --check scripts/verify-router-contract.mjs
    node --check scripts/verify-router-startup.mjs
    node --check scripts/verify-dsh-inference-contract.mjs
    node --check scripts/verify-dictation-client.mjs
    node --check scripts/verify-dictation-backend.mjs
    node --check scripts/verify-local-model-profiles.mjs
    node scripts/verify-local-model-profiles.mjs config/settings.yaml
    node --check scripts/verify-dsh-context-compaction.mjs
    node --check scripts/verify-dsh-semantic-progress.mjs
    node --check tests/dsh-native-shell-lifecycle.mjs
    node --check scripts/verify-dsh-token-policy.mjs
    node --check scripts/verify-ego-routes.mjs
    node --check scripts/verify-appearance-sync-routes.mjs
    node --check scripts/qualify-dsh-read-schema.mjs
    node --check scripts/patch-dsh-progress-status.mjs
    node --check scripts/patch-dsh-cancellation-presentation.mjs
    node --check scripts/patch-dsh-native-file-opening.mjs
    node --check scripts/patch-dsh-file-previews.mjs
    node --check scripts/patch-dsh-sidebar-workspace.mjs
    node --check scripts/patch-dsh-web-auth.mjs
    node --check scripts/patch-dsh-web-runtime-compat.mjs
    node --check scripts/patch-dsh-session-title-reasoning.mjs
    node --check scripts/patch-dsh-busy-enter-steer.mjs
    node --check scripts/patch-dsh-voice-background.mjs
    node --check scripts/patch-dsh-token-session-format.mjs
    node --check scripts/patch-dsh-ego-browser.mjs
    node --check scripts/patch-dsh-markdown-money-math.mjs
    node --check ollama-router/src/server.js
    node --test gateway/*.test.mjs
    node --test tests/*.test.mjs
    node --test ollama-router/test/*.test.js
  '

if [ "$build" -eq 1 ]; then
  harness_image=local/dsh-container-check:harness
  gateway_image=local/dsh-container-check:gateway
  router_image=local/dsh-container-check:router

  # Exercise the same restrictive source permissions as a real maintenance
  # fetch, without changing the checkout or copying private deployment state.
  stage "build the harness, gateway, and router images"
  python3 -B "$project_dir/tests/build-private-release.py" \
    "$harness_image" "$gateway_image" "$router_image"

  stage "maintenance, gateway, and router image prerequisites"
  docker run --rm --network none --read-only --user 12345:12345 \
    --entrypoint python3 "$harness_image" -B /opt/dsh-maintenance/main.py self-test
  docker run --rm --network none --read-only --user 12345:12345 \
    --entrypoint node "$gateway_image" --check /opt/dsh-gateway/server.mjs
  docker run --rm --network none --read-only --user 12345:12345 \
    --entrypoint node "$router_image" --check /app/src/server.js

  docker run --rm --network none --read-only --tmpfs /tmp \
    --volume "$project_dir:/src:ro" --entrypoint node "$gateway_image" \
    --test /src/tests/external-tls.integration.mjs

  # The three image builds leave a large BuildKit cache on the runner. Reclaim
  # it before the recovery/maintenance rehearsals, which build their own
  # fixtures, so the overlay filesystem stays within the runner's limits.
  docker builder prune -f >/dev/null 2>&1 || true

  # The recovery and maintenance Docker rehearsals are the heaviest part of the
  # build: each builds its own fixture images and runs throwaway containers.
  # They are isolated into the dedicated `docker-rehearsals` CI job so the
  # required `test-and-build` gate stays light enough to finish reliably on a
  # hosted runner, while the rehearsals still run, in their own job.
  if [ "$rehearsals_only" -eq 1 ]; then
    python3 "$project_dir/tests/upgrade-recovery-docker.test.py" "$harness_image"
    python3 "$project_dir/tests/upgrade-recovery-docker.test.py" "$harness_image" --bundled-cli
    python3 "$project_dir/tests/maintenance-docker.test.py" "$harness_image" "$gateway_image"
    python3 "$project_dir/tests/maintenance-docker.test.py" "$harness_image" "$gateway_image" --external
    python3 "$project_dir/tests/maintenance-docker.test.py" "$harness_image" "$gateway_image" --managed
    python3 "$project_dir/tests/router-endpoint-docker.test.py" "$gateway_image"
    # Reclaim the fixture images and volumes the rehearsals leave behind.
    docker image prune -f >/dev/null 2>&1 || true
    docker volume prune -f >/dev/null 2>&1 || true
    docker builder prune -f >/dev/null 2>&1 || true
    exit 0
  fi

  [ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$harness_image")" = 0.2.2-rc.5 ] || {
    echo "Built image has the wrong Harness version label." >&2
    exit 1
  }
  [ "$(docker image inspect --format '{{ index .Config.Labels "io.astigmatism.deepseek-harness.upstream.commit" }}' "$harness_image")" = 9c2670d3bce5275e0d1610272958121af87787bb ] || {
    echo "Built image has the wrong upstream commit label." >&2
    exit 1
  }
  stage "built image inventory and shipped-bundle markers"
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    -e 'const version = require("/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json").version; if (version !== "0.2.2-rc.5") process.exit(1)'
  docker run --rm --network none --read-only --entrypoint docker "$harness_image" buildx version
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    /opt/dsh-build/patch-dsh-file-previews.mjs --check
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    /opt/dsh-build/patch-dsh-sidebar-workspace.mjs --check
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    /opt/dsh-build/patch-dsh-session-title-reasoning.mjs --check
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    /opt/dsh-build/patch-dsh-busy-enter-steer.mjs --check
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    /opt/dsh-build/patch-dsh-voice-background.mjs --check
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    /opt/dsh-build/patch-dsh-web-runtime-compat.mjs --check
  docker run --rm --network none --read-only --entrypoint node "$harness_image" \
    /opt/dsh-build/patch-dsh-markdown-money-math.mjs --check

  # Use the packaged native executor for deadlines, output capture and actual
  # process-tree cleanup; mock plugin tests alone cannot verify these contracts.
  docker run --rm --network none --read-only --tmpfs /tmp --entrypoint node \
    --env DSH_RUNTIME_ROOT=/usr/local/lib/node_modules/@deepseek-ai/dsh \
    --volume "$project_dir:/src:ro" "$harness_image" \
    /src/tests/dsh-native-shell-lifecycle.mjs

  docker run --rm --network none --user 12345:12345 --entrypoint node \
    --env DSH_TEST_HARNESS=1 --volume "$project_dir:/src:ro" "$harness_image" \
    --test /src/tests/sidebar-settings.test.mjs /src/tests/profile-settings-migration.test.mjs \
      /src/tests/resident-settings-migration.test.mjs /src/tests/profile-02-migration.test.mjs \
      /src/tests/optional-bundle-composition.test.mjs /src/tests/verification-onboarding.test.mjs \
      /src/tests/verification-inference.test.mjs /src/tests/router-client-wire.test.mjs

  # Verify the image with a UID unrelated to the base image's `node` user.
  # rc2 locks package.json even for inventory reads. The immutable seed belongs
  # to the image user; an arbitrary deployment UID owns its synchronized home.
  inventory=$(docker run --rm --user 12345:12345 --entrypoint /bin/sh \
    --tmpfs /data/dsh:uid=12345,gid=12345,mode=0700 \
    --env DSH_HOME=/data/dsh "$harness_image" -eu -c '
      /usr/local/bin/dsh-sync-runtime-profile >/dev/null
      dsh plugin --profile web list
    ')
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
      echo "Built image is missing: $expected" >&2
      exit 1
    }
  done

  docker run --rm --network none --read-only --entrypoint node "$harness_image" --input-type=module -e '
    import { readFile } from "node:fs/promises";
    const conversationPath = "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js";
    const deliverablesPath = "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-deliverables/lib/client.js";
    const tokenPath = "/opt/dsh-seed/profiles/web/node_modules/@zoytown/dsh-token/lib/index.js";
    const egoPath = "/opt/dsh-seed/profiles/web/node_modules/dsh-ego-browser/lib/index.js";
    const connectionPath = "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js";
    const conversation = await readFile(conversationPath, "utf8");
    const deliverables = await readFile(deliverablesPath, "utf8");
    const token = await readFile(tokenPath, "utf8");
    const ego = await readFile(egoPath, "utf8");
    const connection = await readFile(connectionPath, "utf8");
    Function(conversation);
    Function(deliverables);
    for (const [name, source, markers] of [
      ["chat", conversation, [
        "dsh-cancellation-presentation-v2",
        // alpha.5 refactored the turn-error routing predicate to read the reason
        // kind once; the aborted/interrupted/error seat the cancellation patch
        // projects into is unchanged.
        "reason===`aborted`||reason===`interrupted`||reason===`error`",
        "failure.cancellation === void 0 ? {} : { cancellation: failure.cancellation }",
        "Stopped by security hook",
        "dsh-native-file-opening-v2",
        "const FILE_ADDRESS_PREFIX=`dsh-resource://file/`;",
        // 0.2.2-rc.5 resolves the workspace path before building the resource
        // address; the file still opens in the sidebar, never on the Host.
        "const url=fileAddressFor(sessionId,cwd,resolveWorkspacePath(",
        "ctx.sidebarRight.openResource(url)",
      ]],
      ["deliverables", deliverables, [
        "dsh-native-file-opening-v2",
        // 0.2.1-alpha.5 rewrote Deliverables around server-reported Host
        // desktop metadata; produced-file chips still route through the chat
        // resource opener, and the patch verifies the upstream gate. The
        // signature is asserted up to the parameters the container relies on:
        // 0.2.2 appended a trigger-props parameter, and a trailing-parameter
        // addition is not the loss of the opener this marker exists to prove.
        "function producedFileMentions(paths,openFile,label,operations=[]",
        "owner.openFile",
        "verified Deliverables gates open actions on server-reported Host desktop metadata.",
      ]],
    ]) {
      for (const marker of markers) {
        if (!source.includes(marker)) throw new Error(`${name} browser module is missing ${marker}`);
      }
    }
    if (!token.includes("dsh-token-session-format-v3-compat-v1")) {
      throw new Error("dsh-token is missing format v3 compatibility");
    }
    if (!ego.includes("dsh-ego-container-v1")) {
      throw new Error("dsh-ego-browser is missing scoped web transport compatibility");
    }
    if (!connection.includes("dsh-container-web-launch-token-v1")) {
      throw new Error("Harness connection is missing colocated-gateway authentication");
    }
  '

  stage "effective configuration and gateway checks"
  docker run --rm --network none --env DSH_HOME=/opt/dsh-seed \
    --entrypoint /bin/sh "$harness_image" -eu -c '
    dsh --profile web --dump-config | node --input-type=module -e '\''
      import assert from "node:assert/strict";
      import { loaderRow } from "/opt/dsh-build/verify-dsh-token-policy.mjs";
      let source = ""; for await (const chunk of process.stdin) source += chunk;
      assert.match(loaderRow(source, "llm-deepseek"), /^\s*disabled: true\s*$/m);
      console.log("Built-in DeepSeek provider is disabled in the effective web profile.");
    '\''
    dsh --profile web --dump-config \
      | node /opt/dsh-build/verify-dsh-token-policy.mjs --effective-config disabled
  '

  stage "canonical runtime profile synchronization"
  docker run --rm --tmpfs /data/dsh --entrypoint /bin/sh "$harness_image" -eu -c '
    mkdir -p /data/dsh/profiles/web /data/dsh/.dsh-plugins /data/dsh/sessions
    touch /data/dsh/profiles/web/divergent-package /data/dsh/.dsh-plugins/divergent-plugin
    printf preserved >/data/dsh/sessions/preserved-state
    /usr/local/bin/dsh-sync-runtime-profile
    test ! -e /data/dsh/profiles/web/divergent-package
    test ! -e /data/dsh/.dsh-plugins/divergent-plugin
    test "$(cat /data/dsh/sessions/preserved-state)" = preserved
    cmp /opt/dsh-seed/profiles/web/package.json /data/dsh/profiles/web/package.json
    cmp /opt/dsh-seed/.dsh-plugins/dsh-web-search-free.js /data/dsh/.dsh-plugins/dsh-web-search-free.js
    cmp /opt/dsh-seed/.dsh-plugins/dsh-router-model-discovery.js /data/dsh/.dsh-plugins/dsh-router-model-discovery.js
  '

  stage "router startup compatibility"
  docker run --rm --network none --entrypoint node "$harness_image" /opt/dsh-build/verify-router-startup.mjs
  docker run --rm --network none --entrypoint node "$harness_image" /opt/dsh-build/verify-router-startup.mjs --daytime-only

  # Boot smoke check: actually import the plugin tree by starting `dsh web`
  # from the image seed in a throwaway DSH_HOME and require a stable HTTP
  # 200. The inventory grep above would pass a profile whose patched
  # dsh-ego-browser snapshot dropped its dependencies.
  # Session UI needs Chromium to see an attached network interface; its host
  # connection pauses when navigator.onLine is false in network-less builds.
  # Live-Docker evidence staging lives under the project tree, matching the
  # .dsh-delegated-gateway staging precedent: an outer Docker daemon need not
  # see the host /tmp (on some hosts it is a separate tmpfs), where --volume
  # would create the mount point root-owned 0755 and the image's uid
  # 1000(node) could not write canvas.png into it. The project tree is always
  # visible to the daemon, so the chmod below reaches the directory that is
  # actually mounted and no separate root-container widening is needed.
  qualification_artifacts="$project_dir/.dsh-vision-evidence"
  mkdir -p "$qualification_artifacts"
  chmod 0777 "$qualification_artifacts"
  stage "plugin boot verification"
  docker run --rm --env HOME=/ --env DSH_VERIFY_RESIDENT_CATALOG=true \
    --env DSH_EGO_VISION_EVIDENCE=/qualification \
    --volume "$qualification_artifacts:/qualification" --entrypoint /bin/sh "$harness_image" -eu -c '
    /usr/local/bin/dsh-verify-plugin-boot
  '

  stage "persisted settings and service compatibility"
  docker run --rm --tmpfs /data/dsh --entrypoint /bin/sh "$harness_image" -eu -c '
    DSH_CANONICAL_SETTINGS=/opt/dsh-defaults/settings.yaml \
    DSH_RUNTIME_SETTINGS=/data/dsh/settings.yaml \
    DSH_SETTINGS_UID=$(id -u) \
    DSH_SETTINGS_GID=$(id -g) \
      /usr/local/bin/dsh-initialize-persisted-settings
    cmp /opt/dsh-defaults/settings.yaml /data/dsh/settings.yaml
    test "$(stat -c %u /data/dsh/settings.yaml)" = "$(id -u)"
    test "$(stat -c %g /data/dsh/settings.yaml)" = "$(id -g)"
    test "$(stat -c %a /data/dsh/settings.yaml)" = 644
  '

  docker run --rm --user 0:0 --tmpfs /data/dsh --entrypoint /bin/sh "$harness_image" -eu -c '
    service_uid=$(id -u node)
    service_gid=$(id -g node)
    chown "$service_uid:$service_gid" /data/dsh
    : >/data/dsh/settings.yaml
    chown 0:0 /data/dsh/settings.yaml
    chmod 0644 /data/dsh/settings.yaml
    runuser -u node -- env \
      DSH_CANONICAL_SETTINGS=/opt/dsh-defaults/settings.yaml \
      DSH_RUNTIME_SETTINGS=/data/dsh/settings.yaml \
      DSH_SETTINGS_UID="$service_uid" \
      DSH_SETTINGS_GID="$service_gid" \
      /usr/local/bin/dsh-initialize-persisted-settings --replace-empty
    cmp /opt/dsh-defaults/settings.yaml /data/dsh/settings.yaml
    test "$(stat -c %u /data/dsh/settings.yaml)" = "$service_uid"
    test "$(stat -c %g /data/dsh/settings.yaml)" = "$service_gid"
    test "$(stat -c %a /data/dsh/settings.yaml)" = 644
  '
fi

if [ "$build" -eq 1 ]; then
  echo "Repository checks passed with image builds."
else
  echo "Repository checks passed."
fi
