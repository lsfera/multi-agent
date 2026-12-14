# The box: one stateless LLM step in an image that holds Node, the libraries Node links to and one bundled script.
# No shell, no package manager, no npm. Build from the repository root:
#   docker build -f apps/box/Dockerfile -t agent-box .
# Node comes from a base pinned by digest. The libraries under it are brought up to Debian's latest fixes while building,
# because the Node image lags them: rebuild with `--no-cache-filter rootfs` to take new ones, and move the digest for a
# new Node. So two builds can differ; what a release would name is the digest of the built image.
ARG NODE_IMAGE=node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN npm install --global pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/box ./apps/box
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@agent-platform/box..."
RUN pnpm --filter @agent-platform/box bundle

# What goes into the empty image. The package records come along so that a scanner can still see which versions of the
# copied libraries are inside: without them it would report nothing, which looks like nothing is wrong.
FROM ${NODE_IMAGE} AS rootfs
RUN set -eu; \
  apt-get update; \
  apt-get install -y --no-install-recommends --only-upgrade libatomic1 libc6 libgcc-s1 libstdc++6; \
  mkdir -p /rootfs/var/lib/dpkg/status.d /rootfs/etc /rootfs/usr/local/bin; \
  cp /usr/local/bin/node /rootfs/usr/local/bin/node; \
  cp -L /etc/os-release /rootfs/etc/os-release; \
  libraries=$(ldd /usr/local/bin/node | grep -o '/[^ ]*'); \
  test -n "$libraries"; \
  for library in $libraries; do \
    cp -L --parents "$library" /rootfs; \
    package=$(dpkg -S "*/$(basename "$library")" | head -n 1 | cut -d: -f1); \
    test -n "$package"; \
    dpkg -s "$package" > "/rootfs/var/lib/dpkg/status.d/$package"; \
  done

FROM scratch
COPY --from=rootfs /rootfs /
COPY --from=build /src/apps/box/dist/box.mjs /app/box.mjs
# Not root, and no account to become.
USER 65532:65532
ENV NODE_ENV=production
EXPOSE 8080
# Node's own limits, under the container's: no files beyond the script, no child processes, workers or native addons,
# no code made from strings. `--allow-net` is experimental in Node 26 and is all or nothing: which hosts can be reached
# is the network's job.
ENTRYPOINT ["/usr/local/bin/node", "--permission", "--allow-net", "--disable-warning=ExperimentalWarning", \
  "--disallow-code-generation-from-strings", "--disable-proto=delete", "/app/box.mjs"]
