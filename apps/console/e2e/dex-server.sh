#!/usr/bin/env bash
# Runs Dex, the real identity provider, for the console's OIDC e2e test, on localhost:5556 of the machine that runs the
# tests: the browser sends the person there and the API reads its keys from there. Playwright starts it and stops it
# (a stop signal reaches the container; one that was killed outright is removed at the next start).
#
# Inside a devcontainer (Docker is the host's) the container joins this container's network, so that localhost is
# shared, as browser-server.sh does for the browser. Elsewhere (CI) the port is published. The settings go in through
# stdin, so no path has to exist on the Docker host.
set -euo pipefail
NAME=console-e2e-dex
IMAGE=${DEX_IMAGE:-ghcr.io/dexidp/dex:v2.46.1@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab}
DIR=$(cd "$(dirname "$0")" && pwd)
SELF=$(hostname)
docker rm -f "$NAME" >/dev/null 2>&1 || true
if docker inspect "$SELF" >/dev/null 2>&1; then
  NETWORK=(--network "container:$SELF")
else
  NETWORK=(-p 5556:5556)
fi
# exec: the signal that stops this script reaches the Docker client, which passes it on to the container.
exec docker run --rm -i --name "$NAME" "${NETWORK[@]}" "$IMAGE" \
  sh -c 'cat > /tmp/dex.yaml && exec dex serve /tmp/dex.yaml' < "$DIR/dex.yaml"
