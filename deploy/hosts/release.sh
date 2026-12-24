#!/usr/bin/env bash
# Brings the machines of an installation to what its folder says, one at a time: the first installation, a new release, a
# changed setting, one more machine or tenant. Run it again after a failure: what is as it should be is left alone.
#
#   release.sh <folder>
#
# What is installed is beside this script, in release.env (deploy/release/push.sh writes it): RELEASE, the release's name,
# and API_, WORKER_, CONSOLE_, CONTENT_, GATEWAY_ and ADDRESS_IMAGE. The folder is the operator's:
#
#   release.env          only for images of one's own: it is taken instead of the one beside this script
#   platform.env         the settings of the control API (DATABASE_URL, TEMPORAL_ADDRESS, OIDC_ISSUER, ...)
#   own-machines.env     only for machines of one's own: SHARED_ADDRESS, and TLS_CERTIFICATE_FILE and TLS_KEY_FILE
#   control/<host>.env   for each control host: DOCKER_HOST (ssh://...), and HOST_ADDRESS on machines of one's own
#   workers/<host>.env   for each worker host: DOCKER_HOST, and TENANTS, those it works for
#   tenants/<id>.env     the settings of a tenant's worker (CONTROL_API_URL, INGEST_TOKEN, TEMPORAL_ADDRESS, ...)
#
# It needs Docker's command here, and nothing on the machines but Docker: it reaches them by DOCKER_HOST. The folder holds
# secrets, so it does not belong in git as it is.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
folder=$(cd "${1:?usage: release.sh <folder>}" && pwd)

fail() { echo "release: $*" >&2; exit 1; }
say() { echo "== $*"; }
value() { sed -n "s/^$1=//p" "$2" | tail -n 1; }
needed() { local v; v=$(value "$1" "$2"); [ -n "$v" ] || fail "$2 does not say $1"; echo "$v"; }

[ -f "$folder/platform.env" ] || fail "no platform.env in $folder"
images=$folder/release.env
[ -f "$images" ] || images=$here/release.env
[ -f "$images" ] || fail "no release.env, neither beside this script nor in $folder"
shopt -s nullglob
control=("$folder"/control/*.env)
workers=("$folder"/workers/*.env)
[ "${#control[@]}" -gt 0 ] || fail "no control host: $folder/control/<host>.env"

files=(-f "$here/control.yml")
settings=(--env-file "$images")
own=$folder/own-machines.env
if [ -f "$own" ]; then
  files+=(-f "$here/own-machines.yml")
  settings+=(--env-file "$own")
  CONTROL_HOSTS=$(for h in "${control[@]}"; do needed HOST_ADDRESS "$h"; done | tr '\n' ' ')
  TLS_CERTIFICATE="" TLS_KEY=""
  certificate=$(value TLS_CERTIFICATE_FILE "$own") key=$(value TLS_KEY_FILE "$own")
  if [ -n "$certificate$key" ]; then
    TLS_CERTIFICATE=$(cd "$folder" && cat "$certificate") TLS_KEY=$(cd "$folder" && cat "$key")
  fi
  export CONTROL_HOSTS TLS_CERTIFICATE TLS_KEY
fi

# Everything is checked before the first machine is touched.
for h in "${control[@]}" "${workers[@]}"; do needed DOCKER_HOST "$h" >/dev/null; done
for h in "${workers[@]}"; do
  for tenant in $(value TENANTS "$h"); do
    [ -f "$folder/tenants/$tenant.env" ] || fail "$(basename "$h") works for $tenant, and there is no tenants/$tenant.env"
  done
done

on() { # <host file> <compose arguments>
  local host=$1; shift
  DOCKER_HOST=$(value DOCKER_HOST "$host") SETTINGS=$folder/platform.env \
    docker compose "${settings[@]}" --env-file "$host" "${files[@]}" "$@"
}
for_tenant() { # <host file> <tenant> <compose arguments>
  local host=$1 tenant=$2; shift 2
  DOCKER_HOST=$(value DOCKER_HOST "$host") SETTINGS=$folder/tenants/$tenant.env TENANT=$tenant \
    docker compose --env-file "$images" --env-file "$host" -f "$here/worker.yml" "$@"
}

release=$(needed RELEASE "$images")
say "$release: the database"
on "${control[0]}" run --rm --quiet-pull migrate

# The API before the workers: a worker may ask what only the new API answers.
for h in "${control[@]}"; do
  name=$(basename "$h" .env)
  say "$release: control host $name"
  on "$h" pull --quiet
  # The address goes to another machine first, in good order, and not when this one has stopped answering.
  if [ -f "$own" ]; then on "$h" stop address; fi
  on "$h" up --detach --wait --wait-timeout 180 --remove-orphans || {
    on "$h" logs --tail 12 api >&2 || true
    fail "control host $name is not ready; the hosts after it were not touched"
  }
done

for h in "${workers[@]}"; do
  name=$(basename "$h" .env)
  tenants=$(value TENANTS "$h")
  for tenant in $tenants; do
    say "$release: worker host $name, $tenant"
    for_tenant "$h" "$tenant" up --detach --wait --wait-timeout 180 --remove-orphans || {
      for_tenant "$h" "$tenant" logs --tail 12 worker >&2 || true
      fail "the worker of $tenant on $name takes no work; the hosts after it were not touched"
    }
  done
  # A tenant this host no longer works for.
  running=$(DOCKER_HOST=$(value DOCKER_HOST "$h") docker compose ls --quiet --filter name='^worker-')
  for project in $running; do
    tenant=${project#worker-}
    case " $tenants " in *" $tenant "*) continue ;; esac
    say "worker host $name: no longer for $tenant"
    DOCKER_HOST=$(value DOCKER_HOST "$h") docker compose --project-name "$project" down
  done
done
say "$release: done"
