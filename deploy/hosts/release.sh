#!/usr/bin/env bash
# Brings the machines of an installation to what its folder says, one at a time: the first installation, a new release, a
# changed setting, one more machine or tenant. Run it again after a failure: what is as it should be is left alone.
#
#   release.sh <folder>
#   release.sh <folder> --restore <copy>     machines without a database: starts from a copy that backup.sh fetched
#
# What is installed is beside this script, in release.env (deploy/release/push.sh writes it): RELEASE, the release's name,
# and the images. The folder is the operator's (docs/hosts.md):
#
#   machine.env          one machine that runs everything, Postgres and Temporal too: DOCKER_HOST unless it is this one,
#                        ALERT_URL for who is told when the nightly copies stop. Its keys and passwords are made here, in
#                        base/, keys/ and the generated.env files
#   control/<host>.env   or several: for each control host DOCKER_HOST (ssh://...), and HOST_ADDRESS on machines of one's own
#   workers/<host>.env   and for each worker host DOCKER_HOST, and whom it works for: TENANTS, by their names, or POOL, all
#                        that name this pool in platform/scopes.json. TOOLS=off (here, or in machine.env) for one that is to
#                        run no tool servers. WORKER_QUIET_MINUTES (10) with nothing to do, and a tenant's worker is stopped
#                        until there is; 0 for never
#   own-machines.env     several machines of one's own: SHARED_ADDRESS. With CLUSTERS=on the control hosts keep the database and
#                        Temporal too, each a copy: then also ALERT_URL, and the same is made as for one machine
#   platform/            the control API's: settings.env (OIDC_ISSUER, ...), secrets/<name>, scopes.json, ca.pem (an
#                        authority of one's own, to trust beside the public ones), any other file
#   tenants/<id>/        the same for a tenant's worker
#   tools/config.json    logins to the registries of tools' images, as `docker login` writes them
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

# ---- What the folder says. Everything is checked before the first machine is touched. ----

[ -d "$folder/platform" ] || fail "no platform/ in $folder (what was platform.env is platform/settings.env now: docs/hosts.md)"
workers=("$folder"/workers/*.env)

files=(-f "$here/control.yml")
worker_files=(-f "$here/worker.yml")
tools_files=(-f "$here/tools.yml")
settings=(--env-file "$images")
if [ "$one" = yes ]; then
  [ "${#control[@]}" = 0 ] && [ "${#workers[@]}" = 0 ] && [ ! -f "$own" ] ||
    fail "machine.env is for one machine that runs everything: it does not go with control/, workers/ or own-machines.env"
  control=("$machine")
  workers=("$machine")
  files+=(-f "$here/one-machine.yml")
  worker_files+=(-f "$here/one-machine-worker.yml")
  tools_files+=(-f "$here/one-machine-tools.yml")
else
  [ "${#control[@]}" -gt 0 ] || fail "neither machine.env nor a control host (control/<host>.env) in $folder"
  [ -z "$copy" ] || [ "$clusters" = yes ] || fail "--restore is for machines that keep the database (machine.env, or CLUSTERS=on)"
  for h in "${control[@]}" ${workers[@]+"${workers[@]}"}; do needed DOCKER_HOST "$h" >/dev/null; done
  if [ -f "$own" ]; then
    files+=(-f "$here/own-machines.yml")
    settings+=(--env-file "$own")
  fi
  if [ "$clusters" = yes ]; then
    # With two, the loss of either would leave one that cannot know whether it is the lost one.
    [ "${#control[@]}" -ge 3 ] || fail "CLUSTERS=on needs three control hosts, so that two are left when one is lost"
    files+=(-f "$here/control-clusters.yml")
    worker_files+=(-f "$here/worker-clusters.yml")
    TEMPORAL_HOST=$(needed SHARED_ADDRESS "$own")
    export TEMPORAL_HOST=${TEMPORAL_HOST%/*}
  fi
fi
# It goes into a file of curl's, and must be nothing but an address there.
for f in "$machine" "$own"; do
  [ -f "$f" ] || continue
  address=$(value ALERT_URL "$f")
  [ -z "$address" ] || [[ $address =~ ^https?://[^[:space:]\"\\]+$ ]] || fail "ALERT_URL in $(basename "$f") is no http address"
done
[ -z "$copy" ] || [ -f "$copy" ] || fail "no such copy: $copy"
[ ! -f "$folder/gateway/tls.crt" ] || [ -f "$folder/gateway/tls.key" ] || fail "gateway/tls.crt is there without tls.key"

tenants_of() { # <host file>
  local pool; pool=$(value POOL "$1")
  if [ "$one" = yes ]; then (cd "$folder/tenants" && for t in */; do echo "${t%/}"; done) | tr '\n' ' '
  elif [ -n "$pool" ]; then sed -n "s/^$pool //p" "$work/pools" | tr '\n' ' '
  else value TENANTS "$1"; fi
}
if [ "$one" = yes ]; then
  [ -z "$(value POOL "$machine")" ] || fail "POOL is for worker hosts: one machine works for every tenant"
else
  pooled=no
  for h in ${workers[@]+"${workers[@]}"}; do
    [ -n "$(value POOL "$h")" ] || continue
    pooled=yes
    [ -z "$(value TENANTS "$h")" ] || fail "$(basename "$h") says POOL and TENANTS: it is one or the other"
    [[ $(value POOL "$h") =~ ^[a-z][a-z0-9-]*$ ]] || fail "POOL in $(basename "$h") is no name of a pool"
  done
  if [ "$pooled" = yes ]; then
    [ -f "$folder/platform/scopes.json" ] || fail "a worker host says POOL, and there is no platform/scopes.json to say who is in it"
    use "${control[0]}"      # it only lends its Docker
    have OPERATOR_IMAGE
    pack -C "$folder" platform/scopes.json
    run --network none --entrypoint sh "$(needed OPERATOR_IMAGE "$images")" \
      -c 'mkdir /tmp/in && tar -x -C /tmp/in && exec node operator.mjs pools /tmp/in' <"$work/in" >"$work/pools" ||
      fail "who is in which pool is not known, so nothing was changed"
    finish
  fi
  served=" "
  for h in ${workers[@]+"${workers[@]}"}; do
    tenants=$(tenants_of "$h")
    served+="$tenants "
    # All workers of the machine would go, for a name that was misspelt.
    [ -n "$tenants" ] || [ -z "$(value POOL "$h")" ] || fail "$(basename "$h"): no tenant of platform/scopes.json is in the pool $(value POOL "$h")"
    for tenant in $tenants; do
      [ -d "$folder/tenants/$tenant" ] || fail "$(basename "$h") works for $tenant, and there is no tenants/$tenant/"
    done
  done
  if [ "$pooled" = yes ]; then
    while read -r pool tenant; do
      case $served in *" $tenant "*) ;; *) say "no worker host works for $tenant, of the pool $pool: its runs wait until one does" ;; esac
    done <"$work/pools"
  fi
fi
for h in ${workers[@]+"${workers[@]}"}; do
  name=$(basename "$h" .env)
  # People read it in the console, and the API keeps what the machine has by it.
  [[ $name =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$ ]] || fail "$name.env: a machine's name has letters, digits, dots and dashes only"
  case $(value TOOLS "$h") in "" | on) ;; off) continue ;; *) fail "TOOLS in $(basename "$h") is on or off" ;; esac
  use "$h"
  # A host that does not answer is found out when its turn comes: the control hosts do not wait for it.
  is=$(docker version --format '{{.Server.APIVersion}}' 2>/dev/null || true)
  [ -z "$is" ] || [ "$(printf '%s\n' 1.48 "$is" | sort -t . -k 1,1n -k 2,2n | head -n 1)" = 1.48 ] ||
    fail "$(basename "$h"): tool servers need Docker 28 or later. Update it, or put TOOLS=off there"
done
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
  TENANT=$tenant docker compose --env-file "$images" --env-file "$host" "${its_files[@]}" "$@"
}
for_tools() { docker compose --env-file "$images" --env-file "$host" "${tools_files[@]}" "$@"; }
put_tools() { # <its tenants>: the installer of the machine in use, and what it needs
  local tenant
  # A server's network has no way out, and no address of the machine on it either (docs/mcp.md).
  docker network inspect platform-tools >/dev/null 2>&1 ||
    docker network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated platform-tools >/dev/null
  rm -rf "$work/tools"; mkdir -p "$work/tools/tenants" "$work/tools/docker"
  [ ! -f "$folder/tools/config.json" ] || cp "$folder/tools/config.json" "$work/tools/docker/"
  for tenant in $1; do
    stage "$folder/tenants/$tenant" "$work/tools/tenants/$tenant"
    if [ -f "$folder/tenants/$tenant/ca.pem" ]; then { cat "$folder/tenants/$tenant/ca.pem"; echo; } >>"$work/tools/ca.pem"; fi
    if [ -f "$folder/tenants/$tenant/secrets/installer" ]; then
      # Outside of secrets/, as another one of these is taken up by other containers only.
      cp "$folder/tenants/$tenant/secrets/installer" "$work/tools/tenants/$tenant/installer"
    else
      say "no tool servers for $tenant: there is no tenants/$tenant/secrets/installer (docs/hosts.md)"
    fi
  done
  EXTRA_CA=""
  [ ! -f "$work/tools/ca.pem" ] || EXTRA_CA=/settings/ca.pem
  export EXTRA_CA
  put platform-tools-settings "$work/tools"
  export SETTINGS_HASH=$hash
  for_tools "${up[@]}" || {
    for_tools logs --tail 12 clients issuer installer >&2 || true
    fail "the installer of tool servers on $name is not ready; the hosts after it were not touched"
  }
}
no_tools() { # on the machine in use: neither an installer nor what it installed
  [ -n "$(docker compose ls --all --quiet --filter name='^platform-tools$')" ] || return 0
  say "worker host $name: no tool servers any more"
  docker compose --project-name platform-tools down
  docker volume rm --force platform-tools-settings platform-tools-issuer >/dev/null
  docker ps --all --quiet --filter label=agent-platform.mcp.owner=this-machine >"$work/servers"
  if [ -s "$work/servers" ]; then xargs docker rm --force <"$work/servers" >/dev/null; fi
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

# ---- Machines that keep the database and Temporal: what these need is made ----

prepare() { # on the machine in use, which only lends its Docker
  operator=$(needed OPERATOR_IMAGE "$images")
  say "$release: keys, passwords and credentials"
  have OPERATOR_IMAGE
  # It works on a copy, and gives back what it wrote.
  pack_folder
  local several=()
  [ "$clusters" = no ] || several=(--env "CONTROL_HOSTS=$CONTROL_HOSTS" --env "SHARED_ADDRESS=$TEMPORAL_HOST")
  run --network none ${several[@]+"${several[@]}"} --entrypoint sh "$operator" -c '
    umask 077 && tar -x -C /work && touch /tmp/then && node operator.mjs prepare /work &&
      cd /work && find . -type f -newer /tmp/then | tar -c -T - | tar -x -C /out' <"$work/in" || fail "nothing was changed"
  docker cp --quiet "$container:/out" - | tar -x -C "$folder" --strip-components 1
  finish
}
copy_first() { # before anything of a new release touches the database
  # The volume the API reads its content from has the name of its release.
  local was; was=$(docker inspect platform-control-api-1 --format '{{range .Mounts}}{{.Name}} {{end}}' 2>/dev/null || true)
  # Without an API nothing was ever kept: the first installation stopped halfway, and this is to mend it.
  case " $was" in " " | *" platform-content-$release "*) return ;; esac
  say "$release: a copy of the database first"
  copy_now || fail "no copy could be made, so nothing was changed"
}
has_database() { [ -n "$(docker ps --all --quiet --filter name='^platform-base-postgres-1$')" ]; }
restore() {
  say "$release: the database, from $(basename "$copy")"
  base run --no-TTY --no-deps --name platform-base-restore restore <"$copy" >"$work/said" 2>&1 || true
  container=platform-base-restore
  ended || fail "the database was not restored"
  finish
}
base_up() { # everything the machine in use has of base
  base "${up[@]}" || {
    local said=(temporal-schema temporal backup)
    [ "$one" = no ] || said+=(databases)
    base logs --tail 12 "${said[@]}" >&2 || true
    fail "Postgres and Temporal are not ready, or the database cannot be copied"
  }
}
namespaces() {
  operate namespaces /work || fail "the tenants have no place in Temporal"
  finish
}

if [ "$one" = yes ]; then
  use "$machine"
  prepare
  put_base
  say "$release: the images of Postgres and Temporal"
  download base pull --quiet --policy missing || no_images
  if [ -n "$copy" ]; then
    if has_database; then fail "there is a database on this machine, which --restore would replace: remove it first (docs/hosts.md)"; fi
    restore
  elif [ -n "$(docker ps --quiet --filter name='^platform-base-postgres-1$')" ]; then copy_first; fi
  say "$release: Postgres and Temporal"
  base_up
  namespaces
fi

# ---- Several: the copies of Postgres and where they agree are brought to work together, where they are not. A copy that is
# well is not touched here: that is done one machine at a time, with everything else on it. ----

put_name() { MACHINE=$(basename "$1" .env); export MACHINE; }
writes() { # whether the copy of the machine in use is the one that writes
  [ "$(docker exec platform-base-postgres-1 psql -h /var/run/postgresql -U postgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ]
}
find_writer() { # <seconds> <hosts>: leaves the one that writes in use
  local end=$((SECONDS + $1)) h; shift
  while [ $SECONDS -lt $end ]; do
    for h in "$@"; do use "$h"; if writes; then return 0; fi; done
    sleep 1
  done
  return 1
}
etcd_said() { container=$(base run --detach --no-deps etcd "$1") && ended >"$work/etcd" && finish; } # <etcd.sh's command>

if [ "$clusters" = yes ]; then
  use "${control[0]}"
  prepare
  away=() others=no known=yes begun=no
  for h in "${control[@]}"; do
    use "$h"; put_name "$h"
    docker info >/dev/null 2>"$work/said" || { cat "$work/said" >&2; fail "$MACHINE does not answer, and the others must not be touched while one is away"; }
    if [ -n "$copy" ] && has_database; then
      fail "there is a database on $MACHINE, which --restore would replace: remove it first (docs/hosts.md)"
    fi
    if healthy etcd && healthy postgres; then others=yes; else away+=("$h"); fi
    is=$(docker exec platform-base-etcd-1 cat /settings/nodes.pem 2>/dev/null || true)
    [ -z "$is" ] || [ "$is" = "$(cat "$folder/base/nodes.pem")" ] || known=no
  done
  say "$release: the images of Postgres and Temporal"
  pulls=() without=""
  for h in "${control[@]}"; do
    use "$h"
    put_base
    # All of them at once: nothing changes on a machine by this.
    download base pull --quiet --policy missing &
    pulls+=($!)
  done
  for i in "${!pulls[@]}"; do
    wait "${pulls[$i]}" || without=${control[$i]}
  done
  [ -z "$without" ] || { host=$without; no_images; }
  if [ "$others" = yes ]; then
    for h in "${control[@]}"; do use "$h"; put_name "$h"; if healthy postgres; then copy_first; break; fi; done
  fi
  if [ "$known" = no ]; then
    say "$release: the machines get another certificate to know each other by, so all of them stop first"
    for h in "${control[@]}"; do use "$h"; base stop; done
    away=("${control[@]}")
  fi
  if [ "${#away[@]}" -gt 0 ]; then
    say "$release: the copies of Postgres on $(for h in "${away[@]}"; do basename "$h" .env; done | tr '\n' ' ')"
    if [ "${#away[@]}" = "${#control[@]}" ]; then
      for h in "${control[@]}"; do use "$h"; etcd_said begun; if grep -q yes "$work/etcd"; then begun=yes; fi; done
      if [ "$begun" = no ]; then for h in "${control[@]}"; do use "$h"; etcd_said first; done; fi
    else begun=yes; fi
    for h in "${away[@]}"; do use "$h"; base up --detach --no-deps etcd; done
    if [ "$begun" = yes ]; then
      [ -z "$copy" ] || fail "these machines had a database once: remove what is left of it first (docs/hosts.md)"
      for h in "${away[@]}"; do use "$h"; base up --detach --no-deps postgres; done
    else
      # The first copy is made, or taken from the backup, before there is another that could think it is the first.
      use "${control[0]}"
      if [ -n "$copy" ]; then restore; fi
      base up --detach --no-deps postgres
    fi
  fi
  find_writer 120 "${control[@]}" || {
    for h in "${control[@]}"; do use "$h"; base logs --tail 8 etcd postgres >&2 || true; done
    fail "no copy of Postgres writes"
  }
  container=$(base run --detach databases 2>"$work/said") || { cat "$work/said" >&2; fail "the logins were not made"; }
  ended || fail "the logins were not made"
  finish
  for h in ${away[@]+"${away[@]}"}; do
    use "$h"; put_name "$h"
    base up --detach --wait --wait-timeout "${COPY_SECONDS:-21600}" --no-deps etcd postgres || {
      base logs --tail 12 etcd postgres >&2 || true
      fail "the copy of Postgres on $MACHINE is not ready"
    }
  done
  # When the machine whose copy writes has its turn below, a new machine's may take over. A balancer that does not know that
  # one would leave the API beside it without a database until its own turn: so all of them know it before.
  for h in "${control[@]}"; do
    use "$h"; put_name "$h"
    knows=$(docker container inspect platform-base-balancer-1 --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^CONTROL_HOSTS=//p') || knows=""
    [ -z "$knows" ] || [ "${knows% }" = "${CONTROL_HOSTS% }" ] ||
      base up --detach --wait --wait-timeout 60 --no-deps balancer || fail "what leads to Postgres on $MACHINE does not start again"
  done
fi
# Whether the machine in use already runs these as they would be started now, so that nobody has to stop for them.
runs_already() { # <base|on> <its project> <services>
  local with=$1 project=$2 s; shift 2
  "$with" config --hash '*' >"$work/wanted"
  docker ps --filter "label=com.docker.compose.project=$project" \
    --format '{{.Label "com.docker.compose.service"}} {{.Label "com.docker.compose.config-hash"}}' >"$work/is"
  for s in "$@"; do
    grep -qxF "$(grep "^$s " "$work/wanted")" "$work/is" || return 1
  done
}

# ---- The database's tables, the control hosts, then the worker hosts ----

# The machine that has the shared address says so to those it knows of. A new one would hear nothing and take it as well, so
# it only gets what holds the address after the others were told of it.
late=()
if [ -f "$own" ]; then
  for h in "${control[@]}"; do
    use "$h"
    docker container inspect platform-control-address-1 >/dev/null 2>&1 || late+=("$h")
  done
  [ "${#late[@]}" -lt "${#control[@]}" ] || late=()    # the first installation
fi
is_late() { local l; for l in ${late[@]+"${late[@]}"}; do [ "$l" != "$1" ] || return 0; done; return 1; }

has_address() { # whether the machine in use has the shared address
  [ -f "$own" ] || return 1
  case $(docker exec platform-control-address-1 ip -o -4 addr show 2>/dev/null) in *" $(needed SHARED_ADDRESS "$own") "*) ;; *) return 1 ;; esac
}
# Has another machine take the address, in good order. That cuts connections, and who is cut off tries again within seconds:
# until then nothing else is taken away.
leave_address() {
  local had=no
  if has_address; then had=yes; fi
  on stop address
  [ "$had" = no ] || sleep 10
}

# Who has what the others wait for has its turn after them: the shared address, and last the copy of Postgres that writes.
# So the address moves once or twice and the writing once, not with each machine that they come to. When the writing moves
# nobody has a database for some seconds: by then every other machine has the new release, and holds the address by one rule.
turns=() with_address=() with_writer=()
for h in "${control[@]}"; do
  use "$h"
  if [ "$clusters" = yes ] && writes; then with_writer+=("$h")
  elif has_address; then with_address+=("$h")
  else turns+=("$h"); fi
done
turns+=(${with_address[@]+"${with_address[@]}"} ${with_writer[@]+"${with_writer[@]}"})

tables=old
# The API before the workers: a worker may ask what only the new API answers.
for h in "${turns[@]}"; do
  name=$(basename "$h" .env)
  use "$h"
  say "$release: the images of control host $name"
  # Before anything stops here. They are named by digest: what is there is right.
  download on pull --quiet --policy missing || no_images
  if [ "$clusters" = yes ]; then
    put_name "$h"
    if ! runs_already base platform-base etcd postgres balancer temporal backup alarm; then
      say "$release: Postgres and Temporal on $name"
      # Its people go to the others first, as its API is without a database for a moment.
      leave_address
      on stop api hooks
      base_up
    fi
    [ "$tables" = new ] || namespaces
  fi
  put_control
  if [ "$tables" = old ]; then
    say "$release: the platform's tables"
    container=$(on run --detach migrate 2>"$work/said") || { cat "$work/said" >&2; fail "the tables were not changed"; }
    ended || fail "the tables were not changed"
    finish
    tables=new
  fi
  say "$release: control host $name"
  # The address goes to another machine first, and not when this one has stopped answering. But only when what answers there is
  # replaced, as each move cuts connections. That is not the API: the gateway sends people to the others' meanwhile.
  if [ -f "$own" ] && ! runs_already on platform-control gateway console address; then leave_address; fi
  its=()
  ! is_late "$h" || its=(gateway api hooks)
  on "${up[@]}" ${its[@]+"${its[@]}"} || {
    on logs --tail 12 api >&2 || true
    fail "control host $name is not ready; the hosts after it were not touched"
  }
done
for h in ${late[@]+"${late[@]}"}; do
  use "$h"
  on "${up[@]}" || fail "control host $(basename "$h" .env) cannot take the shared address"
done

for h in ${workers[@]+"${workers[@]}"}; do
  name=$(basename "$h" .env)
  tenants=$(tenants_of "$h")
  use "$h"
  export HOST_NAME=$name
  its_files=("${worker_files[@]}")
  tools=no
  if [ -n "${tenants// /}" ]; then
    say "$release: the images of worker host $name"
    [ "$(value TOOLS "$h")" = off ] || tools=yes
    [ $tools = no ] || download for_tools pull --quiet --policy missing || no_images
    read -r tenant _ <<<"$tenants"      # all of them have the same
    download for_tenant "$tenant" pull --quiet --policy missing || no_images
  fi
  if [ $tools = yes ]; then
    say "$release: worker host $name, its tool servers"
    put_tools "$tenants"
    its_files+=(-f "$here/worker-tools.yml")
  fi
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
  # Last, as a worker is on the servers' network.
  [ "${#its_files[@]}" -gt "${#worker_files[@]}" ] || no_tools
done

if [ "$clusters" = yes ]; then
  use "${control[0]}"
  base exec --no-TTY etcd /settings/etcd.sh tidy
  say "each control host makes a copy of the database at night: fetch one with $here/backup.sh, and keep this folder elsewhere too"
  for h in "${control[@]}"; do use "$h"; say "$(basename "$h" .env), their alarm: $(docker logs --tail 1 platform-base-alarm-1 2>&1 || true)"; done
fi
if [ "$one" = yes ]; then
  [ -f "$folder/gateway/tls.crt" ] || say "there is no gateway/tls.crt, so it takes plain HTTP only: people cannot sign in from elsewhere"
  say "the nightly copies are on the same machine: fetch one with $here/backup.sh, and keep this folder elsewhere too"
  use "$machine"
  say "their alarm: $(docker logs --tail 1 platform-base-alarm-1 2>&1 || true)"
fi
say "$release: done"
