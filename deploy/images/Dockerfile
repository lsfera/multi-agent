# The platform's images (docs/production-plan.md, Part 2). Build from the repository root, one target each:
#   docker build -f deploy/images/Dockerfile --target api     -t agent-api .
#   docker build -f deploy/images/Dockerfile --target worker  -t agent-worker .
#   docker build -f deploy/images/Dockerfile --target console -t agent-console .
#   docker build -f deploy/images/Dockerfile --target content -t agent-content .
#   docker build -f deploy/images/Dockerfile --target gateway -t agent-gateway .
#   docker build -f deploy/images/Dockerfile --target address -t agent-address .   (machines of one's own only)
# (The box has its own: apps/box/Dockerfile.) deploy/release/push.sh builds them all, and `release`, which names them.
#
# api and worker: our code and its third-party code are one bundled file (deploy/bundle/build.mjs). Only Temporal's native
# worker and Cedar's WebAssembly module stay packages, from the lockfile (deploy/modules/*). No source, no tsx, no compiler.
# content: what the platform reads from disk (config, jobs, agent specs, skills, catalogs). Not baked into api or worker:
# every one of them must hold the same copy, so each starts after an init step that copies the one content image to a
# shared volume (`/content`), and the *_DIR settings below point there.
#
# For another kind of processor (--platform linux/amd64,linux/arm64) only the last stage of an image is of that kind: what
# comes before runs on the builder's own, as JavaScript is the same on both. Temporal's native part is the exception.
#
# Bases are pinned by digest: move them on purpose. Not root; nothing writes to the image.
ARG NODE_IMAGE=node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
ARG ALPINE_IMAGE=alpine:3.23@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
WORKDIR /src
RUN npm install --global pnpm@12.30.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps ./apps
COPY deploy/modules ./deploy/modules
# --ignore-scripts: nothing here needs an install script; esbuild, swc and the Vite bundler bring their binaries as packages.
RUN pnpm install --frozen-lockfile --ignore-scripts \
  --filter "@agent-platform/worker..." \
  --filter "@agent-platform/control-api..." \
  --filter "@agent-platform/box..." \
  --filter "@agent-platform/console..." \
  --filter "@agent-platform/api-modules..." \
  --filter "@agent-platform/worker-modules..."

FROM deps AS bundle
COPY deploy/bundle ./deploy/bundle
RUN cd packages/control-api && node --import tsx ../../deploy/bundle/build.mjs api /out
RUN cd apps/worker && node --import tsx ../../deploy/bundle/build.mjs worker /out
RUN pnpm --filter @agent-platform/api-modules deploy --prod --legacy /modules/api \
  && pnpm --filter @agent-platform/worker-modules deploy --prod --legacy /modules/worker

# Temporal's native worker comes for five kinds of machine, 30 MB each: the image keeps its own.
FROM bundle AS worker-modules
ARG TARGETARCH
RUN case "$TARGETARCH" in amd64) keep=x86_64-unknown-linux-gnu ;; arm64) keep=aarch64-unknown-linux-gnu ;; *) exit 1 ;; esac \
  && cd /modules/worker/node_modules/.pnpm/@temporalio+core-bridge@*/node_modules/@temporalio/core-bridge/releases \
  && test -d "$keep" && find . -mindepth 1 -maxdepth 1 ! -name "$keep" -exec rm -r {} +

# ---- api: the control API (8787) and the hook port (8788) ----
FROM ${NODE_IMAGE} AS api
WORKDIR /app
COPY --from=bundle /modules/api/node_modules ./node_modules
COPY --from=bundle /out/api.mjs ./api.mjs
COPY policy ./policy
ENV NODE_ENV=production \
  POLICY_DIR=/app/policy \
  SCOPES_FILE=/content/config/scopes.json \
  JOBS_DIR=/content/jobs \
  CATALOG_DIR=/content/mcp-catalog \
  DB_CATALOG_DIR=/content/db-catalog \
  SKILLS_DIR=/content/skills \
  PEER_CATALOG_DIR=/content/peer-catalog \
  PACKS_DIR=/content/packs
USER node
EXPOSE 8787 8788
ENTRYPOINT ["node", "/app/api.mjs"]

# ---- worker: the generic worker (HEALTH_PORT for its probes) ----
FROM ${NODE_IMAGE} AS worker
WORKDIR /app
COPY --from=worker-modules /modules/worker/node_modules ./node_modules
COPY --from=bundle /out/worker.mjs /out/workflow-bundle.js ./
COPY policy ./policy
ENV NODE_ENV=production \
  WORKFLOW_BUNDLE=/app/workflow-bundle.js \
  POLICY_DIR=/app/policy \
  AGENTS_DIR=/content/agents/specs \
  CATALOG_DIR=/content/mcp-catalog \
  DB_CATALOG_DIR=/content/db-catalog \
  SKILLS_DIR=/content/skills \
  PEER_CATALOG_DIR=/content/peer-catalog
USER node
# A smaller space for new objects: a busy worker takes a quarter less memory for 7% more processor time, which it hardly
# uses. The API gains nothing from it under load (docs/scaling-plan.md, "What was measured").
ENTRYPOINT ["node", "--max-semi-space-size=2", "/app/worker.mjs"]

# ---- console: the built site, behind a web server that runs as nobody; /api, /auth and /hooks are the gateway's ----
FROM deps AS console-build
RUN pnpm --filter @agent-platform/console build

FROM ${NGINX_IMAGE} AS console
COPY --from=console-build /src/apps/console/dist /usr/share/nginx/html
COPY deploy/images/console.nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080

# ---- gateway: one address for the API, the hook port and the console, on every control host (deploy/hosts) and in the dev
# stack; a cluster uses the chart's Ingress for the same routes. Its settings are at the top of gateway.sh. ----
FROM ${NGINX_IMAGE} AS gateway
COPY deploy/images/gateway.sh /docker-entrypoint.d/40-gateway.sh
RUN echo 'include /tmp/gateway.conf;' > /etc/nginx/conf.d/default.conf
EXPOSE 8080 8081 8443 8444

# ---- address: the address that machines of one's own share (deploy/hosts/own-machines.yml). keepalived starts as root, to
# put the address on the machine; Compose takes every other right away from it. ----
FROM ${ALPINE_IMAGE} AS address
RUN apk add --no-cache keepalived
COPY deploy/images/address.sh /address.sh
ENTRYPOINT ["/address.sh"]

# ---- content: copy it to a shared volume, then stop ----
FROM ${ALPINE_IMAGE} AS content
COPY config /content/config
COPY jobs /content/jobs
COPY agents/specs /content/agents/specs
COPY skills /content/skills
COPY db-catalog /content/db-catalog
COPY peer-catalog /content/peer-catalog
COPY mcp-catalog /content/mcp-catalog
COPY packs /content/packs
# As the user of the images that read it (node, 1000).
RUN mkdir /shared && chown 1000:1000 /shared
USER 1000:1000
# The whole job: the volume is the init container's to fill. The copies are this user's (-R, not -a).
ENTRYPOINT ["cp", "-R", "/content/.", "/shared/"]

# ---- release: what an operator installs from (deploy/release/push.sh). It names the images above by their digest, and the
# version of the database that its API wants:   docker run --rm <release> | tar -x -C <folder> ----
FROM deps AS release-files
ARG RELEASE
ARG IMAGES
COPY deploy/hosts/release.sh deploy/hosts/*.yml /release/
RUN version=$(node -e 'import("/src/packages/control-api/src/store/migration-list.ts").then((m) => console.log(m.migrations.length))') \
  && printf 'RELEASE=%s\nDATABASE_VERSION=%s\n%s\n' "${RELEASE:?}" "${version:?}" "${IMAGES:?}" > /release/release.env

FROM ${ALPINE_IMAGE} AS release
COPY --from=release-files /release /release
USER 1000:1000
ENTRYPOINT ["tar", "-c", "-C", "/release", "."]
