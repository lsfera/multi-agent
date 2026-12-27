# The platform's images (docs/production-plan.md, Part 2). Build from the repository root, one target each:
#   docker build -f deploy/images/Dockerfile --target api     -t agent-api .
#   docker build -f deploy/images/Dockerfile --target worker  -t agent-worker .
#   docker build -f deploy/images/Dockerfile --target console -t agent-console .
#   docker build -f deploy/images/Dockerfile --target manual  -t agent-manual .
#   docker build -f deploy/images/Dockerfile --target content -t agent-content .      (--build-arg "TENANTS=acme": only theirs)
#   docker build -f deploy/images/Dockerfile --target gateway -t agent-gateway .
#   docker build -f deploy/images/Dockerfile --target installer -t agent-installer .
#   docker build -f deploy/images/Dockerfile --target address -t agent-address .   (machines of one's own only)
#   docker build -f deploy/images/Dockerfile --target database -t agent-database . (the same)
# (The box has its own: apps/box/Dockerfile.) deploy/release/push.sh builds them all, and `release`, which names them.
#
# api and worker: our code and its third-party code are one bundled file (deploy/bundle/build.mjs). Only Temporal's native
# worker and Cedar's WebAssembly module stay packages, from the lockfile (deploy/modules/*). No source, no tsx, no compiler.
# content: what the platform reads from disk (config, tenants, agent specs, skills, catalogs). Not baked into api or worker:
# every one of them must hold the same copy, so each starts after an init step that copies the one content image to a
# shared volume (`/content`), and api.env and worker.env point there.
#
# Settings, the later before the earlier: api.env or worker.env, then /settings/env if there is one (deploy/hosts/release.sh
# puts it there, with the secrets as files), then the container's environment. The first two are read by Node as it starts.
#
# For another kind of processor (--platform linux/amd64,linux/arm64) only the last stage of an image is of that kind: what
# comes before runs on the builder's own, as JavaScript is the same on both. Temporal's native part is the exception.
#
# Bases are pinned by digest: move them on purpose. Not root; nothing writes to the image.
ARG NODE_IMAGE=node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
ARG DOCKER_CLI_IMAGE=docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439
ARG ALPINE_IMAGE=alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
ARG POSTGRES_IMAGE=pgvector/pgvector:pg16@sha256:e6d8e5e37ceb25639628e11ca011b90ff6f2b7beb9c2698b2575f3b0038a4c30
ARG ETCD_IMAGE=quay.io/coreos/etcd:v3.6.18@sha256:e7cdad1d740f7bc56a7a7e74fcb25a69da77cf73794d9c196023c9d848fc084f

# ---- node, nginx, alpine: what the images stand on, brought up to date ----
# A base image lags the fixes of what is in it: for weeks nginx's had a version with known holes, which nginx.org had long
# mended. So a build takes the newest packages of the same system, and leaves out what nothing here runs. Two builds may
# differ by that; a release names the digest of what it built. AS_OF is the day: on another one Docker takes them anew.
ARG AS_OF=
FROM ${NODE_IMAGE} AS node
ARG AS_OF
RUN apt-get update && apt-get upgrade --yes && rm -r /var/lib/apt/lists/* \
  && rm -r /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx

FROM ${ALPINE_IMAGE} AS alpine
ARG AS_OF
RUN apk upgrade --no-cache

# nginx itself is from nginx.org, not Alpine's, which keeps its files elsewhere: hence the name on that repository.
FROM ${NGINX_IMAGE} AS nginx
ARG AS_OF
USER root
RUN echo "@nginx https://nginx.org/packages/alpine/v$(cut -d. -f1,2 /etc/alpine-release)/main" >> /etc/apk/repositories \
  && apk del --no-cache $(sed -n 's/^\(nginx-module-[a-z-]*\).*/\1/p' /etc/apk/world) \
  && apk add --no-cache --upgrade nginx@nginx && apk upgrade --no-cache \
  && find /etc/nginx -name '*.apk-new' -delete
USER 101
# As the user it runs as: what this leaves in /tmp would else be root's, and in the way of the server.
RUN nginx -t && rm -r /tmp/*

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
  --filter "@agent-platform/operator..." \
  --filter "@agent-platform/installer..." \
  --filter "@agent-platform/console..." \
  --filter "@agent-platform/manual..." \
  --filter "@agent-platform/api-modules..." \
  --filter "@agent-platform/worker-modules..."

FROM deps AS bundle
COPY deploy/bundle ./deploy/bundle
RUN cd packages/control-api && node --import tsx ../../deploy/bundle/build.mjs api /out \
  && node --import tsx ../../deploy/bundle/build.mjs move /out
RUN cd apps/worker && node --import tsx ../../deploy/bundle/build.mjs worker /out
RUN pnpm --filter @agent-platform/api-modules deploy --prod --legacy /modules/api \
  && pnpm --filter @agent-platform/worker-modules deploy --prod --legacy /modules/worker

FROM deps AS bundle-operator
COPY deploy/bundle ./deploy/bundle
RUN cd apps/operator && for program in operator temporal-access platform-config; do \
    node --import tsx ../../deploy/bundle/build.mjs $program /out || exit 1; \
  done

FROM deps AS bundle-installer
COPY deploy/bundle ./deploy/bundle
RUN cd apps/installer && node --import tsx ../../deploy/bundle/build.mjs installer /out

# Temporal's native worker comes for five kinds of machine, 30 MB each: the image keeps its own.
FROM bundle AS worker-modules
ARG TARGETARCH
RUN case "$TARGETARCH" in amd64) keep=x86_64-unknown-linux-gnu ;; arm64) keep=aarch64-unknown-linux-gnu ;; *) exit 1 ;; esac \
  && cd /modules/worker/node_modules/.pnpm/@temporalio+core-bridge@*/node_modules/@temporalio/core-bridge/releases \
  && test -d "$keep" && find . -mindepth 1 -maxdepth 1 ! -name "$keep" -exec rm -r {} +

# ---- api: the control API (8787) and the hook port (8788); and move.mjs, the operator's command that moves a tenant to
# another installation, whose files are in /moves (deploy/hosts/move.sh) ----
FROM node AS api
WORKDIR /app
COPY --from=bundle /modules/api/node_modules ./node_modules
COPY --from=bundle /out/api.mjs /out/move.mjs ./
COPY --from=bundle /out/bundled/api /out/bundled/move ./bundled/
COPY policy ./policy
COPY deploy/images/api.env ./api.env
ENV NODE_ENV=production POLICY_DIR=/app/policy
RUN mkdir /moves && chown node:node /moves
USER node
EXPOSE 8787 8788
ENTRYPOINT ["node", "--env-file=/app/api.env", "--env-file-if-exists=/settings/env", "/app/api.mjs"]

# ---- worker: the generic worker (HEALTH_PORT for its probes) ----
FROM node AS worker
WORKDIR /app
COPY --from=worker-modules /modules/worker/node_modules ./node_modules
COPY --from=bundle /out/worker.mjs /out/workflow-bundle.js ./
COPY --from=bundle /out/bundled/worker ./bundled/
COPY policy ./policy
COPY deploy/images/worker.env ./worker.env
ENV NODE_ENV=production WORKFLOW_BUNDLE=/app/workflow-bundle.js POLICY_DIR=/app/policy
USER node
# A smaller space for new objects: a busy worker takes a quarter less memory for 7% more processor time, which it hardly
# uses. The API gains nothing from it under load (docs/scaling-plan.md, "What was measured").
ENTRYPOINT ["node", "--max-semi-space-size=2", "--env-file=/app/worker.env", "--env-file-if-exists=/settings/env", "/app/worker.mjs"]

# ---- installer: has the Docker of a worker machine run the tool servers that its tenants were granted (deploy/hosts/tools.yml),
# with Docker's own command: buildx is for an entry that adds a file to its image. ----
FROM ${DOCKER_CLI_IMAGE} AS docker-cli
FROM node AS installer
WORKDIR /app
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=bundle-installer /out/installer.mjs ./
COPY --from=bundle-installer /out/bundled/installer ./bundled/
ENV NODE_ENV=production CATALOG_DIR=/content/mcp-catalog
RUN mkdir /issuer && chown node:node /issuer
USER node
ENTRYPOINT ["node", "/app/installer.mjs"]

# ---- operator: what an operator runs, where neither this repository nor Node is. operator.mjs is release.sh's; the other two
# are by hand: docker run --rm -it -v <folder>:/work <image> temporal-access.mjs key list --keys /work/keys ----
FROM node AS operator
RUN apt-get update && apt-get install --yes --no-install-recommends openssl && rm -r /var/lib/apt/lists/*
WORKDIR /app
COPY --from=bundle-operator /out ./
RUN mkdir /work /out && chown node:node /work /out
USER node
ENTRYPOINT ["node"]
CMD ["operator.mjs"]

# ---- console: the built site, behind a web server that runs as nobody; /api, /auth and /hooks are the gateway's ----
FROM deps AS console-build
COPY deploy/bundle ./deploy/bundle
RUN node deploy/bundle/console.mjs /out

FROM nginx AS console
COPY --from=console-build /out/site /usr/share/nginx/html
COPY --from=console-build /out/bundled/console /usr/share/nginx/bundled
COPY deploy/images/console.nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080

# ---- manual: the user manual, beside the console. Finished pages and a script of our own: no package is in it. Its guides are
# named here and in push.sh, one by one, as most of docs/ is for whoever works on the platform (tested in apps/manual). ----
FROM deps AS manual-build
COPY docs/images ./docs/images
COPY docs/user-guide.md docs/write-agents-with-ai.md docs/write-tools.md ./docs/
RUN pnpm --filter @agent-platform/manual exec tsx src/main.ts build /out

FROM nginx AS manual
COPY --from=manual-build /out /srv/manual
COPY deploy/images/manual.nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080

# ---- gateway: one address for the API, the hook port, the console and its manual, on every control host (deploy/hosts) and in the dev
# stack; a cluster uses the chart's Ingress for the same routes. Its settings are at the top of gateway.sh. ----
FROM nginx AS gateway
COPY deploy/images/gateway.sh /docker-entrypoint.d/40-gateway.sh
RUN echo 'include /tmp/gateway.conf;' > /etc/nginx/conf.d/default.conf
EXPOSE 8080 8081 8443 8444

# ---- address: the address that machines of one's own share (deploy/hosts/own-machines.yml). keepalived starts as root, to
# put the address on the machine; Compose takes every other right away from it. ----
FROM alpine AS address
RUN apk add --no-cache keepalived
COPY deploy/images/address.sh /address.sh
ENTRYPOINT ["/address.sh"]

# ---- database: the Postgres of machines of one's own that keep several copies (deploy/hosts/clusters.yml), with Patroni,
# which runs it and chooses the copy that writes, and etcd, where the machines agree on that. The same Postgres as one
# machine's (deploy/release/push.sh), so that one is held. Its user is that of the settings (1000), from the start: gosu,
# with which the image's own start becomes another, is not used. ----
FROM ${ETCD_IMAGE} AS etcd
FROM ${POSTGRES_IMAGE} AS database
ARG AS_OF
RUN apt-mark hold "postgresql-$PG_MAJOR" "postgresql-client-$PG_MAJOR" && apt-get update && apt-get upgrade --yes \
  && apt-get install --yes --no-install-recommends patroni python3-psycopg2 && rm -r /var/lib/apt/lists/* /usr/local/bin/gosu \
  && groupmod --gid 1000 postgres && usermod --uid 1000 postgres && install -d -o postgres -g postgres /var/lib/etcd \
  && chown postgres:postgres /var/lib/postgresql /var/lib/postgresql/data /var/run/postgresql
COPY --from=etcd /usr/local/bin/etcd /usr/local/bin/etcdctl /usr/local/bin/
USER postgres
ENTRYPOINT ["patroni"]

# ---- content: copy it to a shared volume, then stop. settings.sh does the same for an installation's settings. ----
# content.mjs says what is in it: for every tenant of config/scopes.json, or for those in TENANTS only.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS content-files
COPY config /src/config
COPY tenants /src/tenants
COPY agents/specs /src/agents/specs
COPY skills /src/skills
COPY db-catalog /src/db-catalog
COPY peer-catalog /src/peer-catalog
COPY mcp-catalog /src/mcp-catalog
COPY packs /src/packs
COPY deploy/images/content.mjs /content.mjs
ARG TENANTS=
RUN node /content.mjs /src /content $TENANTS

FROM alpine AS content
COPY --from=content-files /content /content
COPY deploy/images/settings.sh /settings.sh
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
COPY deploy/hosts/*.sh deploy/hosts/*.yml /release/
COPY deploy/hosts/base /release/base
RUN version=$(node -e 'import("/src/packages/control-api/src/store/migration-list.ts").then((m) => console.log(m.migrations.length))') \
  && printf 'RELEASE=%s\nDATABASE_VERSION=%s\n%s\n' "${RELEASE:?}" "${version:?}" "${IMAGES:?}" > /release/release.env

FROM alpine AS release
COPY --from=release-files /release /release
USER 1000:1000
ENTRYPOINT ["tar", "-c", "-C", "/release", "."]
