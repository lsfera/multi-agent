#!/usr/bin/env bash
# Brings the machines of an installation to what its folder says, one at a time: the first installation, a new release, a
# changed setting, one more machine or tenant. Run it again after a failure: what is as it should be is left alone.
#
#   release.sh <folder>
#   release.sh <folder> --restore <copy>     one machine without a database: starts from a copy that backup.sh fetched
#
# What is installed is beside this script, in release.env (deploy/release/push.sh writes it): RELEASE, the release's name,
# and the images. The folder is the operator's (docs/hosts.md):
#
#   machine.env          one machine that runs everything, Postgres and Temporal too: DOCKER_HOST unless it is this one,
#                        ALERT_URL for who is told when the nightly copies stop. Its keys and passwords are made here, in
#                        base/, keys/ and the generated.env files
#   control/<host>.env   or several: for each control host DOCKER_HOST (ssh://...), and HOST_ADDRESS on machines of one's own
#   workers/<host>.env   and for each worker host DOCKER_HOST, and TENANTS, those it works for
#   own-machines.env     several machines of one's own: SHARED_ADDRESS
#   platform/            the control API's: settings.env (OIDC_ISSUER, ...), secrets/<name>, scopes.json, ca.pem (an
#                        authority of one's own, to trust beside the public ones), any other file
#   tenants/<id>/        the same for a tenant's worker
#   gateway/             tls.crt and tls.key, for HTTPS
#   release.env          only for images of one's own: it is taken instead of the one beside this script
#
# A container finds the files of its folder in /settings. It needs Docker's command here, and nothing on the machines but
# Docker. The folder holds secrets, so it does not belong in git as it is.
set -euo pipefail
umask 077
usage="usage: release.sh <folder> [--restore <copy>]"
here=$(cd "$(dirname "$0")" && pwd)
folder=$(cd "${1:?$usage}" && pwd)
copy=""
case ${2:-} in
"") ;;
--restore) copy=$(cd "$(dirname "${3:?$usage}")" && pwd)/$(basename "$3") ;;
*) echo "$usage" >&2; exit 2 ;;
esac
# shellcheck source=deploy/hosts/common.sh
. "$here/common.sh"
shopt -s nullglob

# ---- What the folder says. Everything is checked before the first machine is touched. ----

[ -d "$folder/platform" ] || fail "no platform/ in $folder (what was platform.env is platform/settings.env now: docs/hosts.md)"
control=("$folder"/control/*.env)
workers=("$folder"/workers/*.env)
machine=$folder/machine.env
own=$folder/own-machines.env
one=no
[ ! -f "$machine" ] || one=yes

files=(-f "$here/control.yml")
worker_files=(-f "$here/worker.yml")
settings=(--env-file "$images")
if [ $one = yes ]; then
  [ "${#control[@]}" = 0 ] && [ "${#workers[@]}" = 0 ] && [ ! -f "$own" ] ||
    fail "machine.env is for one machine that runs everything: it does not go with control/, workers/ or own-machines.env"
  control=("$machine")
  workers=("$machine")
  # It goes into a file of curl's, and must be nothing but an address there.
  address=$(value ALERT_URL "$machine")
  [ -z "$address" ] || [[ $address =~ ^https?://[^[:space:]\"\\]+$ ]] || fail "ALERT_URL in machine.env is no http address"
  files+=(-f "$here/one-machine.yml")
  worker_files+=(-f "$here/one-machine-worker.yml")
else
  [ "${#control[@]}" -gt 0 ] || fail "neither machine.env nor a control host (control/<host>.env) in $folder"
  [ -z "$copy" ] || fail "--restore is for one machine that runs everything (machine.env)"
  for h in "${control[@]}" ${workers[@]+"${workers[@]}"}; do needed DOCKER_HOST "$h" >/dev/null; done
  if [ -f "$own" ]; then
    files+=(-f "$here/own-machines.yml")
    settings+=(--env-file "$own")
    CONTROL_HOSTS=$(for h in "${control[@]}"; do needed HOST_ADDRESS "$h"; done | tr '\n' ' ')
    export CONTROL_HOSTS
  fi
fi
[ -z "$copy" ] || [ -f "$copy" ] || fail "no such copy: $copy"
[ ! -f "$folder/gateway/tls.crt" ] || [ -f "$folder/gateway/tls.key" ] || fail "gateway/tls.crt is there without tls.key"

tenants_of() { # <host file>
  if [ $one = yes ]; then (cd "$folder/tenants" && for t in */; do echo "${t%/}"; done) | tr '\n' ' '
  else value TENANTS "$1"; fi
}
if [ $one = no ]; then
  for h in ${workers[@]+"${workers[@]}"}; do
    for tenant in $(tenants_of "$h"); do
      [ -d "$folder/tenants/$tenant" ] || fail "$(basename "$h") works for $tenant, and there is no tenants/$tenant/"
    done
  done
fi
for f in "$folder"/platform/settings.env "$folder"/tenants/*/settings.env; do
  [ -f "$f" ] || continue
  # Node takes what follows a # for a comment, and a password would lose its end without a word.
  if grep -nE "^[^#=]+=[^\"'\`]*#" "$f" | cut -d= -f1 >"$work/cut"; [ -s "$work/cut" ]; then
    fail "$f: a value with # needs quotes, and a comment a line of its own: $(tr '\n' ' ' <"$work/cut")"
  fi
done

# ---- What is done to a machine ----

stage() { # <folder of the installation> <where to>: what its containers read in /settings
  local from=$1 to=$2 f
  rm -rf "$to"; mkdir "$to"
  [ ! -d "$from" ] || cp -R "$from/." "$to/"
  rm -f "$to/settings.env" "$to/generated.env"
  {
    [ ! -d "$from/secrets" ] || printf 'SECRETS_PROVIDER=file\nSECRETS_DIR=/settings/secrets\n'
    [ ! -f "$from/scopes.json" ] || echo SCOPES_FILE=/settings/scopes.json
    [ ! -f "$from/temporal-ca.pem" ] || echo TEMPORAL_TLS_CA=/settings/temporal-ca.pem
    # The later one counts, and the last line of a file may have no end.
    for f in "$from/generated.env" "$from/settings.env"; do if [ -f "$f" ]; then cat "$f"; echo; fi; done
  } >"$to/env"
  EXTRA_CA=""
  [ ! -f "$from/ca.pem" ] || EXTRA_CA=/settings/ca.pem
  export EXTRA_CA
}
on() { docker compose "${settings[@]}" --env-file "$host" "${files[@]}" "$@"; }
for_tenant() { # <tenant> <compose's arguments>
  local tenant=$1; shift
  TENANT=$tenant docker compose --env-file "$images" --env-file "$host" "${worker_files[@]}" "$@"
}
put_control() {
  stage "$folder/platform" "$work/platform"
  rm -rf "$work/gateway"; mkdir "$work/gateway"
  [ ! -d "$folder/gateway" ] || cp -R "$folder/gateway/." "$work/gateway/"
  put platform-gateway-settings "$work/gateway"
  export GATEWAY_SETTINGS_HASH=$hash
  put platform-settings "$work/platform"
  export SETTINGS_HASH=$hash
}
up=(up --detach --wait --wait-timeout 180 --remove-orphans)
release=$(needed RELEASE "$images")

# ---- One machine: what it needs is made, then Postgres and Temporal ----

pack_folder() {
  local parts=(platform) part
  for part in tenants base keys; do [ ! -d "$folder/$part" ] || parts+=("$part"); done
  pack -C "$folder" "${parts[@]}"
}
if [ $one = yes ]; then
  use "$machine"
  operator=$(needed OPERATOR_IMAGE "$images")
  say "$release: keys, passwords and credentials"
  # It works on a copy, and gives back what it wrote.
  pack_folder
  run --network none --entrypoint sh "$operator" -c '
    umask 077 && tar -x -C /work && touch /tmp/then && node operator.mjs prepare /work &&
      cd /work && find . -type f -newer /tmp/then | tar -c -T - | tar -x -C /out' <"$work/in" || fail "nothing was changed"
  docker cp --quiet "$container:/out" - | tar -x -C "$folder" --strip-components 1
  finish

  put_base
  # Before anything of a new release touches it. The volume is there from the first installation on.
  if [ -n "$(docker ps --quiet --filter name='^platform-base-postgres-1$')" ]; then
    [ -z "$copy" ] || fail "there is a database on this machine, which --restore would replace: remove it first (docs/hosts.md)"
    # The volume it reads its content from has the name of its release.
    was=$(docker inspect platform-control-api-1 --format '{{range .Mounts}}{{.Name}} {{end}}' 2>/dev/null || true)
    case " $was" in *" platform-content-$release "*) ;; *)
      say "$release: a copy of the database first"
      copy_now || fail "no copy could be made, so nothing was changed"
    esac
  fi
  if [ -n "$copy" ]; then
    say "$release: the database, from $(basename "$copy")"
    base run --no-TTY --no-deps --name platform-base-restore restore <"$copy" >"$work/said" 2>&1 || true
    container=platform-base-restore
    ended || fail "the database was not restored"
    finish
  fi
  say "$release: Postgres and Temporal"
  base "${up[@]}" || {
    base logs --tail 12 databases temporal-schema temporal backup >&2 || true
    fail "Postgres and Temporal are not ready, or the database cannot be copied"
  }
  pack_folder
  run --network platform-base --env TEMPORAL_ADDRESS=temporal:7233 --env TEMPORAL_TLS_CA=/work/platform/temporal-ca.pem \
    --entrypoint sh "$operator" -c 'tar -x -C /work && node operator.mjs namespaces /work' <"$work/in" ||
    fail "the tenants have no place in Temporal"
  finish
fi

# ---- The database, then the control hosts, then the worker hosts ----

say "$release: the platform's tables"
use "${control[0]}"
put_control
container=$(on run --detach --quiet-pull migrate 2>"$work/said") || { cat "$work/said" >&2; fail "the tables were not changed"; }
ended || fail "the tables were not changed"
finish

# The API before the workers: a worker may ask what only the new API answers.
for h in "${control[@]}"; do
  name=$(basename "$h" .env)
  say "$release: control host $name"
  use "$h"
  put_control
  on pull --quiet --policy missing   # they are named by digest: what is there is right
  # The address goes to another machine first, in good order, and not when this one has stopped answering.
  if [ -f "$own" ]; then on stop address; fi
  on "${up[@]}" || {
    on logs --tail 12 api >&2 || true
    fail "control host $name is not ready; the hosts after it were not touched"
  }
done

for h in ${workers[@]+"${workers[@]}"}; do
  name=$(basename "$h" .env)
  tenants=$(tenants_of "$h")
  use "$h"
  for tenant in $tenants; do
    say "$release: worker host $name, $tenant"
    stage "$folder/tenants/$tenant" "$work/tenant"
    put "worker-$tenant-settings" "$work/tenant"
    export SETTINGS_HASH=$hash
    for_tenant "$tenant" "${up[@]}" || {
      for_tenant "$tenant" logs --tail 12 worker >&2 || true
      fail "the worker of $tenant on $name takes no work; the hosts after it were not touched"
    }
  done
  # A tenant this host no longer works for: its worker goes, and its secrets.
  for project in $(docker compose ls --quiet --filter name='^worker-'); do
    tenant=${project#worker-}
    case " $tenants " in *" $tenant "*) continue ;; esac
    say "worker host $name: no longer for $tenant"
    docker compose --project-name "$project" down
    docker volume rm --force "worker-$tenant-settings" >/dev/null   # there is none from a release up to 2026-12-24
  done
done

if [ $one = yes ]; then
  [ -f "$folder/gateway/tls.crt" ] || say "there is no gateway/tls.crt, so it takes plain HTTP only: people cannot sign in from elsewhere"
  say "the nightly copies are on the same machine: fetch one with $here/backup.sh, and keep this folder elsewhere too"
  use "$machine"
  say "their alarm: $(docker logs --tail 1 platform-base-alarm-1 2>&1 || true)"
fi
say "$release: done"
