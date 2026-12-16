# syntax=docker/dockerfile:1.7

# This digest is the Node base used by the captured live image. Override the
# argument deliberately when rebuilding against a newer base. Harness
# 0.2.2-rc.1 is the first release that declares `engines.node >= 24.9.0`, so the
# base moves from the Node 22 image to `node:24.22.2-bookworm` (multi-arch index
# digest). 0.2.2-rc.5 declares the same floor, so this step is a runtime bump and
# not a runtime-generation change; the base image does not move. The bookworm
# variant is selected explicitly: a Node upgrade must not also be a Debian
# upgrade, because the image installs Chromium and the native toolchain from that
# distribution.
ARG NODE_IMAGE=node@sha256:8fa96264f302f58bbb13aa7339c541547b56975766ce956c875da149452a3e40
ARG DOCKER_CLI_IMAGE=docker@sha256:d14410ab6f87a2b6c14b7150de787cd7b8bb012a8e900966d6d893e9f7fc49b6

FROM ${DOCKER_CLI_IMAGE} AS docker-cli

FROM ${NODE_IMAGE} AS harness

ARG DSH_VERSION=0.2.2-rc.5
ARG DSH_UPSTREAM_COMMIT=9c2670d3bce5275e0d1610272958121af87787bb
ARG PNPM_VERSION=11.7.0

LABEL org.opencontainers.image.source="https://github.com/astigmatism/dsh-container" \
      org.opencontainers.image.description="Portable DeepSeek Harness maintenance agent" \
      org.opencontainers.image.version="${DSH_VERSION}" \
      io.astigmatism.deepseek-harness.upstream.repository="https://github.com/deepseek-ai/deepseek-harness" \
      io.astigmatism.deepseek-harness.upstream.commit="${DSH_UPSTREAM_COMMIT}"

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
      bash \
      bubblewrap \
      ca-certificates \
      chromium \
      curl \
      fonts-liberation \
      fonts-noto-color-emoji \
      git \
      cmake \
      make \
      g++ \
      jq \
      less \
      openssh-client \
      procps \
      python3 \
      ripgrep \
      util-linux \
    && rm -rf /var/lib/apt/lists/*

COPY config/dsh-runtime.package-lock.json /opt/dsh-build/dsh-runtime.package-lock.json
COPY scripts/install-dsh-runtime.sh /opt/dsh-build/install-dsh-runtime.sh
# Include the build-time installer in the CRLF defense for older Windows
# checkouts, before executing it (runtime entrypoints are normalized below).
RUN sed -i 's/\r$//' /opt/dsh-build/install-dsh-runtime.sh \
    && npm_config_fetch_retries=5 npm install --global "pnpm@${PNPM_VERSION}" \
    && sh /opt/dsh-build/install-dsh-runtime.sh "${DSH_VERSION}" \
    && test "$(node -p "require('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json').version")" = "${DSH_VERSION}"

# DSH is pinned above. Apply the router discovery/error/concurrency boundary,
# visible cancellation provenance, and native-file capability contracts with
# exact source anchors so a future DSH layout change fails the image build
# instead of silently dropping behavior.
COPY scripts/patch-dsh-resident-availability.mjs /opt/dsh-build/patch-dsh-resident-availability.mjs
COPY scripts/patch-dsh-llm-pi-ai.mjs /opt/dsh-build/patch-dsh-llm-pi-ai.mjs
COPY scripts/patch-dsh-preset-policy.mjs /opt/dsh-build/patch-dsh-preset-policy.mjs
COPY scripts/patch-dsh-session-pin.mjs /opt/dsh-build/patch-dsh-session-pin.mjs
COPY scripts/patch-dsh-appearance.mjs /opt/dsh-build/patch-dsh-appearance.mjs
COPY scripts/patch-dsh-appearance-presets.mjs /opt/dsh-build/patch-dsh-appearance-presets.mjs
COPY scripts/patch-unrestricted-policy.mjs /opt/dsh-build/patch-unrestricted-policy.mjs
COPY scripts/verify-unrestricted-wire.mjs /opt/dsh-build/verify-unrestricted-wire.mjs
COPY scripts/verify-router-client-wire.mjs /opt/dsh-build/verify-router-client-wire.mjs
COPY scripts/verify-dsh-inference-contract.mjs /opt/dsh-build/verify-dsh-inference-contract.mjs
COPY scripts/verify-local-model-profiles.mjs /opt/dsh-build/verify-local-model-profiles.mjs
COPY scripts/verify-router-contract.mjs /opt/dsh-build/verify-router-contract.mjs
COPY scripts/verify-router-startup.mjs /opt/dsh-build/verify-router-startup.mjs
COPY scripts/initialize-sidebar-settings.mjs /opt/dsh-build/initialize-sidebar-settings.mjs
COPY scripts/verify-sidebar-terminal.mjs /opt/dsh-build/verify-sidebar-terminal.mjs
COPY scripts/verify-sidebar-client.mjs /opt/dsh-build/verify-sidebar-client.mjs
COPY scripts/verification-browser.mjs /opt/dsh-build/verification-browser.mjs
COPY scripts/verification-onboarding.mjs /opt/dsh-build/verification-onboarding.mjs
COPY scripts/verification-inference.mjs /opt/dsh-build/verification-inference.mjs
COPY scripts/verify-resident-availability.mjs /opt/dsh-build/verify-resident-availability.mjs
COPY scripts/verify-resident-client.mjs /opt/dsh-build/verify-resident-client.mjs
COPY scripts/verify-resident-onboarding.mjs /opt/dsh-build/verify-resident-onboarding.mjs
COPY scripts/migrate-resident-models.mjs /opt/dsh-build/migrate-resident-models.mjs
COPY scripts/verify-dsh-context-compaction.mjs /opt/dsh-build/verify-dsh-context-compaction.mjs
COPY scripts/verify-dsh-semantic-progress.mjs /opt/dsh-build/verify-dsh-semantic-progress.mjs
COPY scripts/verify-dsh-token-policy.mjs /opt/dsh-build/verify-dsh-token-policy.mjs
COPY scripts/verify-ego-routes.mjs /opt/dsh-build/verify-ego-routes.mjs
COPY scripts/verify-appearance-sync-routes.mjs /opt/dsh-build/verify-appearance-sync-routes.mjs
COPY scripts/verify-dsh-playwright-stream.mjs /opt/dsh-build/verify-dsh-playwright-stream.mjs
COPY scripts/patch-dsh-progress-status.mjs /opt/dsh-build/patch-dsh-progress-status.mjs
COPY scripts/patch-dsh-cancellation-presentation.mjs /opt/dsh-build/patch-dsh-cancellation-presentation.mjs
COPY scripts/patch-dsh-native-file-opening.mjs /opt/dsh-build/patch-dsh-native-file-opening.mjs
COPY scripts/patch-dsh-file-previews.mjs /opt/dsh-build/patch-dsh-file-previews.mjs
COPY scripts/patch-dsh-sidebar-workspace.mjs /opt/dsh-build/patch-dsh-sidebar-workspace.mjs
COPY scripts/patch-dsh-web-auth.mjs /opt/dsh-build/patch-dsh-web-auth.mjs
COPY scripts/patch-dsh-web-runtime-compat.mjs /opt/dsh-build/patch-dsh-web-runtime-compat.mjs
COPY scripts/patch-dsh-session-title-reasoning.mjs /opt/dsh-build/patch-dsh-session-title-reasoning.mjs
COPY scripts/patch-dsh-busy-enter-steer.mjs /opt/dsh-build/patch-dsh-busy-enter-steer.mjs
COPY scripts/patch-dsh-voice-background.mjs /opt/dsh-build/patch-dsh-voice-background.mjs
COPY scripts/patch-dsh-token-session-format.mjs /opt/dsh-build/patch-dsh-token-session-format.mjs
COPY scripts/patch-dsh-markdown-money-math.mjs /opt/dsh-build/patch-dsh-markdown-money-math.mjs
COPY plugin/dsh-ego-adapter /opt/dsh-ego-adapter
ENV DSH_EGO_ADAPTER_SOURCE=/opt/dsh-ego-adapter
COPY scripts/patch-dsh-ego-browser.mjs /opt/dsh-build/patch-dsh-ego-browser.mjs
RUN node /opt/dsh-build/patch-dsh-llm-pi-ai.mjs \
    && node /opt/dsh-build/patch-dsh-resident-availability.mjs \
    && node /opt/dsh-build/patch-unrestricted-policy.mjs \
    && node /opt/dsh-build/verify-unrestricted-wire.mjs \
    && node /opt/dsh-build/verify-router-client-wire.mjs \
    && node /opt/dsh-build/verify-dsh-inference-contract.mjs \
    && node /opt/dsh-build/verify-dsh-context-compaction.mjs \
    && node /opt/dsh-build/patch-dsh-cancellation-presentation.mjs \
    && node /opt/dsh-build/patch-dsh-progress-status.mjs \
    && node /opt/dsh-build/patch-dsh-native-file-opening.mjs \
    && node /opt/dsh-build/patch-dsh-web-auth.mjs \
    && node /opt/dsh-build/patch-dsh-web-runtime-compat.mjs \
    && node /opt/dsh-build/patch-dsh-web-runtime-compat.mjs --check \
    && node /opt/dsh-build/patch-dsh-session-title-reasoning.mjs \
    && node /opt/dsh-build/patch-dsh-session-title-reasoning.mjs --check \
    && node /opt/dsh-build/patch-dsh-busy-enter-steer.mjs \
    && node /opt/dsh-build/patch-dsh-busy-enter-steer.mjs --check \
    && node /opt/dsh-build/patch-dsh-voice-background.mjs \
    && node /opt/dsh-build/patch-dsh-voice-background.mjs --check \
    && node /opt/dsh-build/patch-dsh-markdown-money-math.mjs \
    && node /opt/dsh-build/patch-dsh-markdown-money-math.mjs --check \
    && grep -Fq 'dsh-container-web-launch-token-v1' /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

COPY maintenance /opt/dsh-maintenance
COPY scripts/verify-router-contract.mjs /opt/dsh-maintenance/verify-router-contract.mjs
COPY seed/plugins/dsh-router-model-discovery.js /opt/dsh-maintenance/dsh-router-model-discovery.js
LABEL io.dsh.maintenance.schema="1"
# Maintenance fetches source with umask 077. Public image resources must stay
# readable by arbitrary numeric deployment users, independently of source modes.
RUN chmod -R a+rX /opt/dsh-maintenance \
    && python3 -B /opt/dsh-maintenance/main.py self-test

COPY plugin/dsh-local-speech /opt/dsh-local-speech
COPY plugin/dsh-speech-whisper /opt/dsh-speech-whisper
COPY entrypoint.sh /usr/local/bin/dsh-entrypoint
COPY scripts/nvidia-smi-proxy.sh /usr/local/bin/nvidia-smi
COPY scripts/host-exec.sh /usr/local/bin/host-exec
COPY scripts/host-enter.sh /usr/local/bin/host-enter
COPY scripts/sync-runtime-profile.sh /usr/local/bin/dsh-sync-runtime-profile
COPY scripts/initialize-persisted-settings.sh /usr/local/bin/dsh-initialize-persisted-settings
COPY scripts/verify-plugin-boot.sh /usr/local/bin/dsh-verify-plugin-boot
COPY scripts/verify-dictation-client.mjs /opt/dsh-build/verify-dictation-client.mjs
COPY config/settings.yaml /opt/dsh-defaults/settings.yaml
COPY config/legacy-profile-alpha1.yaml /opt/dsh-defaults/legacy-profile-alpha1.yaml
COPY scripts/migrate-harness-02-profile.mjs /opt/dsh-build/migrate-harness-02-profile.mjs
COPY scripts/reconcile-voice-bundles.mjs /opt/dsh-build/reconcile-voice-bundles.mjs
COPY scripts/migrate-profile-settings.mjs /opt/dsh-build/migrate-profile-settings.mjs

RUN node /opt/dsh-build/verify-local-model-profiles.mjs /opt/dsh-defaults/settings.yaml

# Defend existing Windows checkouts that predate .gitattributes. A CRLF
# shebang makes Linux report an existing script as "no such file or directory."
RUN sed -i 's/\r$//' \
      /usr/local/bin/dsh-entrypoint \
      /usr/local/bin/nvidia-smi \
      /usr/local/bin/host-exec \
      /usr/local/bin/host-enter \
      /usr/local/bin/dsh-sync-runtime-profile \
      /usr/local/bin/dsh-initialize-persisted-settings \
      /usr/local/bin/dsh-verify-plugin-boot

# Generate DSH's base web profile, then overlay the repository-authoritative
# plugin manifest, lockfile, local search provider, and loop-detector patch.
ENV DSH_HOME=/opt/dsh-seed

RUN mkdir -p /opt/dsh-seed \
    && dsh --profile web --dump-config >/dev/null

COPY seed/profile/ /opt/dsh-seed/profiles/web/
COPY seed/plugins/ /opt/dsh-seed/.dsh-plugins/

# Compose runs this image with the host's numeric UID, which may not match the
# base image's `node` user. pnpm opens its store index even for read operations.
# node-pty has no Linux prebuild for every supported architecture. Compile it
# here, then discard the compiler; the runtime smoke test requires a real PTY.
RUN --mount=type=cache,target=/root/.cache/pnpm \
    cd /opt/dsh-seed/profiles/web \
    && npm_config_fetch_retries=5 pnpm install --frozen-lockfile --store-dir /opt/dsh-pnpm-store
RUN cd /opt/dsh-seed/profiles/web \
    && node /opt/dsh-build/verify-sidebar-terminal.mjs \
    && node /opt/dsh-build/patch-dsh-resident-availability.mjs --profile-registry /opt/dsh-seed/profiles/web/node_modules/@deepseek-ai \
    && node /opt/dsh-build/patch-dsh-preset-policy.mjs \
    && node /opt/dsh-build/patch-dsh-session-pin.mjs \
    && node /opt/dsh-build/patch-dsh-appearance.mjs \
    && node /opt/dsh-build/patch-dsh-appearance-presets.mjs \
    && node /opt/dsh-build/patch-dsh-appearance-presets.mjs --check \
    && node /opt/dsh-build/patch-dsh-file-previews.mjs \
    && node /opt/dsh-build/patch-dsh-sidebar-workspace.mjs \
    && node /opt/dsh-build/patch-dsh-token-session-format.mjs \
    && node /opt/dsh-build/patch-dsh-ego-browser.mjs \
    && dsh --profile web --dump-config >/dev/null \
    && dsh --profile web --dump-config | node /opt/dsh-build/verify-dsh-context-compaction.mjs --effective-config \
    && dsh --profile web --dump-config | node /opt/dsh-build/verify-dsh-token-policy.mjs --effective-config disabled \
    && node /opt/dsh-build/verify-dsh-semantic-progress.mjs \
    && dsh --profile web --dump-config | node /opt/dsh-build/verify-dsh-semantic-progress.mjs --effective-config \
    && dsh plugin --profile web list >/opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq '@zoytown/dsh-token@0.1.3' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-token-session-format-v3-compat-v1' node_modules/@zoytown/dsh-token/lib/index.js \
    && grep -Fq 'dsh-container-spectrum-presets-v1' node_modules/dsh-ui-appearance/lib/client.js \
    && grep -Fq 'dsh-better-sidebar@0.26.1' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-context@0.92.0' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-favicon-status@0.1.0-rc.8' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-follow-up-suggestions@link:' /opt/dsh-seed/plugin-inventory.txt \
    && dsh --profile web --dump-config | grep -Fq 'name: dsh-follow-up-suggestions' \
    && grep -Fq 'dsh-loop-detector@1.0.0' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-plugin-task-notification@0.2.1' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-ego-browser@0.9.11' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-ego-container-v1' node_modules/dsh-ego-browser/lib/index.js \
    && grep -Fq 'dsh-session-pin@0.7.21' /opt/dsh-seed/plugin-inventory.txt \
    && grep -Fq 'dsh-speech-whisper@link:' /opt/dsh-seed/plugin-inventory.txt \
    && dsh --profile web --dump-config | grep -Fq 'name: dsh-speech-whisper' \
    && dsh --profile web --dump-config | grep -Fq 'defaultProvider: whisper-lan' \
    && dsh --profile web --dump-config | grep -Fq '@deepseek-ai/dsh-experimental-client-ui-voice-input' \
    && dsh --profile web --dump-config | grep -Fq 'maxDurationSeconds: 300' \
    && grep -Fq 'dsh-appearance-sync@link:' /opt/dsh-seed/plugin-inventory.txt \
    && dsh --profile web --dump-config | grep -Fq 'name: dsh-appearance-sync' \
    && grep -Fq 'dsh-container-appearance-sync-v1' node_modules/dsh-appearance-sync/client.js \
    && grep -Fq 'dsh-ui-appearance@0.1.32' /opt/dsh-seed/plugin-inventory.txt \
    && mkdir -p /data \
    && ln -s /opt/dsh-local-speech /data/dsh-local-speech \
    && ln -s /opt/dsh-speech-whisper /data/dsh-speech-whisper \
    && chmod 0755 /usr/local/bin/dsh-entrypoint /usr/local/bin/nvidia-smi /usr/local/bin/host-exec /usr/local/bin/host-enter /usr/local/bin/dsh-sync-runtime-profile /usr/local/bin/dsh-initialize-persisted-settings /usr/local/bin/dsh-verify-plugin-boot \
    && chown -R node:node /opt/dsh-seed /opt/dsh-defaults /opt/dsh-pnpm-store \
    && chmod -R a+rX /opt/dsh-seed /opt/dsh-defaults /opt/dsh-local-speech /opt/dsh-speech-whisper /opt/dsh-ego-adapter \
    && chmod -R a+rwX /opt/dsh-pnpm-store \
    && apt-get purge -y --auto-remove cmake make g++ \
    && rm -rf /var/lib/apt/lists/* /root/.cache/node-gyp

# Boot smoke check: start the web profile in a throwaway DSH_HOME and require
# a stable authenticated HTTP 200. Booting imports the full plugin tree (every bundle's
# loader entry, including dsh-ego-browser's server-side entry that imports
# playwright-core, pngjs, and ws), so this fails the build when the seed
# lockfile's patched-dependency state drops a plugin's dependency graph -
# exactly the state `--dump-config` and `plugin list` above would pass.
COPY scripts/verify-native-terminal-client.mjs /opt/dsh-build/verify-native-terminal-client.mjs
COPY scripts/qualification-ego-host.mjs /opt/dsh-build/qualification-ego-host.mjs
COPY gateway /opt/dsh-qualification/gateway
COPY scripts/verify-dictation-roundtrip.mjs /opt/dsh-build/verify-dictation-roundtrip.mjs
COPY scripts/qualification-speech-service.mjs /opt/dsh-build/qualification-speech-service.mjs
COPY scripts/verify-ego-idle.mjs /opt/dsh-build/verify-ego-idle.mjs
COPY scripts/verify-ego-persistence.mjs /opt/dsh-build/verify-ego-persistence.mjs
COPY scripts/verify-ego-client.mjs /opt/dsh-build/verify-ego-client.mjs
COPY scripts/verify-file-previews.mjs /opt/dsh-build/verify-file-previews.mjs
# The maintenance checkout uses a restrictive umask. Runtime verification runs
# as the service UID, so new non-executable helpers must remain readable.
RUN chmod 0644 /opt/dsh-build/*.mjs && chmod -R a+rX /opt/dsh-qualification
RUN /usr/local/bin/dsh-verify-plugin-boot

ENV DSH_HOME=/data/dsh \
    DSH_TELEMETRY_DISABLED=1 \
    OLLAMA_DSH_API_KEY=local-only \
    NODE_ENV=production

USER node
ENTRYPOINT ["/usr/local/bin/dsh-entrypoint"]

FROM ${NODE_IMAGE} AS gateway

LABEL org.opencontainers.image.source="https://github.com/astigmatism/dsh-container" \
      org.opencontainers.image.description="Authenticated HTTPS gateway for DeepSeek Harness"

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production

RUN apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

COPY gateway/server.mjs gateway/request-trust.mjs gateway/session-auth.mjs gateway/backend-auth.mjs gateway/external-tls.mjs scripts/verify-dictation-backend.mjs /opt/dsh-gateway/
RUN chmod -R a+rX /opt/dsh-gateway

USER node
ENTRYPOINT ["node", "/opt/dsh-gateway/server.mjs"]
