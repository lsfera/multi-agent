#!/usr/bin/env bash
# Runs the browser for the console's e2e tests in Playwright's image, for a devcontainer whose own Chromium cannot
# start (missing system libraries). The tests and the servers they start stay here; only the browser runs there, on
# this container's network (so it reaches localhost) and with its mounts (so it uses this checkout's Playwright).
#
#   eval "$(apps/console/e2e/browser-server.sh)"   # starts it and sets what Playwright reads
#   pnpm --filter @agent-platform/console e2e
#   apps/console/e2e/browser-server.sh stop
#
# PLAYWRIGHT_IMAGE must be the version of @playwright/test: the server launches the browser build of that version.
set -euo pipefail
NAME=console-e2e-browser
IMAGE=${PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v1.66.0-noble}
PORT=${PW_SERVER_PORT:-3005}
if [ "${1:-}" = stop ]; then
  docker rm -f "$NAME" >/dev/null
  exit 0
fi
SELF=$(hostname)
if ! docker inspect "$SELF" >/dev/null 2>&1; then
  echo "Not inside a container that Docker can see: run Playwright directly." >&2
  exit 1
fi
DIR=$(cd "$(dirname "$0")/.." && pwd)
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --rm --name "$NAME" --network "container:$SELF" --volumes-from "$SELF" -w "$DIR" "$IMAGE" \
  node node_modules/@playwright/test/cli.js run-server --port "$PORT" --host 127.0.0.1 >/dev/null
for _ in $(seq 1 30); do
  if (echo >"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then break; fi
  sleep 1
done
echo "export PW_TEST_CONNECT_WS_ENDPOINT=ws://127.0.0.1:$PORT/"
