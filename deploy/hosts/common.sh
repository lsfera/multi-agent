# shellcheck shell=bash
# What release.sh, backup.sh and move.sh share. They set `here`, where the release's files are, and `folder`, the installation's.

fail() { echo "${0##*/}: $*" >&2; exit 1; }
say() { echo "== $*"; }
value() { sed -n "s/^$1=//p" "$2" | tail -n 1; }
needed() { local v; v=$(value "$1" "$2"); [ -n "$v" ] || fail "$2 does not say $1"; echo "$v"; }

images=$folder/release.env
[ -f "$images" ] || images=$here/release.env
[ -f "$images" ] || fail "no release.env, neither beside this script nor in $folder"

# Which machines there are, and which of them keep the database and Temporal: none, the one that runs everything, or the
# control hosts (CLUSTERS=on in own-machines.env).
shopt -s nullglob
machine=$folder/machine.env
own=$folder/own-machines.env
control=("$folder"/control/*.env)
one=no
[ ! -f "$machine" ] || one=yes
clusters=no
if [ -f "$own" ]; then
  case $(value CLUSTERS "$own") in on) clusters=yes ;; "" | off) ;; *) fail "CLUSTERS in own-machines.env is on or off" ;; esac
  CONTROL_HOSTS=$(for h in ${control[@]+"${control[@]}"}; do needed HOST_ADDRESS "$h"; done | tr '\n' ' ')
  export CONTROL_HOSTS
fi

# From here on Docker's commands are for this machine. A file without DOCKER_HOST means the Docker that is used here.
use() { # <host file>
  host=$1
  local at; at=$(value DOCKER_HOST "$host")
  if [ -n "$at" ]; then export DOCKER_HOST=$at; elif [ -n "$first_docker" ]; then export DOCKER_HOST=$first_docker; else unset DOCKER_HOST; fi
}
first_docker=${DOCKER_HOST:-}

work=$(mktemp -d)
container=""
finish() { [ -z "$container" ] || docker rm --force "$container" >/dev/null 2>&1 || true; container=""; }
trap 'finish; rm -rf "$work"' EXIT

# Gets images, for the machine in use. What fails is tried again: a line that breaks, or a registry that is away for a moment,
# is no reason to stop a release halfway. What has arrived is kept, so each try has less left to get.
download() { # <a command that pulls>
  local said pause; said=$(mktemp "$work/download-XXXXXX")
  for pause in 5 15 45 ""; do
    if "$@" >"$said" 2>&1; then return 0; fi
    [ -n "$pause" ] || break
    # Docker says why at the end of a long line.
    echo "${0##*/}: a download for $(basename "$host" .env) failed, and is tried again in $pause s: ...$(tail -n 1 "$said" | tail -c 160)" >&2
    sleep "$pause"
  done
  cat "$said" >&2
  return 1
}
no_images() { fail "$(basename "$host" .env) does not get its images, so nothing was stopped there"; }
have() { # <its name in release.env>: an image that is not one of Compose's
  local image; image=$(needed "$1" "$images")
  docker image inspect "$image" >/dev/null 2>&1 || download docker pull --quiet "$image" || no_images
}

# Containers that do one thing and end. Docker is asked how each ended: the command that started one may be cut off when its
# input ends (a dev container's relay does that), and then says that all went well.
# None of these in a pipe or in $(...): that would be another shell, which keeps $container to itself.
ended() { # waits for $container, shows what it said, and fails if it did
  if [ "$(docker wait "$container")" = 0 ]; then docker logs "$container"; return 0; fi
  docker logs "$container" >&2
  return 1
}
run() { # <docker create's arguments>: its input is this function's
  container=$(docker create --quiet --interactive --log-driver local --cap-drop ALL --security-opt no-new-privileges "$@")
  docker start --attach --interactive "$container" >/dev/null 2>&1 || true
  ended
}

pack() { COPYFILE_DISABLE=1 tar -cf "$work/in" "$@"; } # what a container gets as its input

# Puts files on the volume that a machine's containers read as /settings. Their hash is in $hash (deploy/images/settings.sh).
put() { # <volume> <folder>
  have CONTENT_IMAGE
  docker volume create "$1" >/dev/null
  pack -C "$2" .
  run --network none --read-only --tmpfs /tmp --volume "$1:/shared" --entrypoint /settings.sh \
    "$(needed CONTENT_IMAGE "$images")" <"$work/in" >"$work/hash" || fail "the settings are not on the machine"
  finish
  hash=$(cat "$work/hash")
}

# The operator's program (apps/operator), on a copy of the folder and beside the Temporal of the machine in use.
pack_folder() {
  local parts=(platform) part
  for part in tenants base keys; do [ ! -d "$folder/$part" ] || parts+=("$part"); done
  pack -C "$folder" "${parts[@]}"
}
operate() { # <command> /work <arguments>
  have OPERATOR_IMAGE
  pack_folder
  run --network platform-base --env TEMPORAL_ADDRESS=temporal:7233 --env TEMPORAL_TLS_CA=/work/platform/temporal-ca.pem \
    --entrypoint sh "$(needed OPERATOR_IMAGE "$images")" -c 'tar -x -C /work && exec node operator.mjs "$@"' sh "$@" <"$work/in"
}

# Postgres and Temporal on machines of one's own: base.yml, and clusters.yml on top of it for several. <compose's arguments>
base() {
  if [ "$one" = yes ]; then docker compose --env-file "$images" --env-file "$machine" -f "$here/base.yml" "$@"
  else docker compose --env-file "$images" --env-file "$own" --env-file "$host" -f "$here/base.yml" -f "$here/clusters.yml" "$@"; fi
}
put_base() {
  rm -rf "$work/base"; mkdir "$work/base"
  cp "$here"/base/* "$folder"/base/* "$work/base/"
  put platform-base-settings "$work/base"
  export BASE_SETTINGS_HASH=$hash      # not SETTINGS_HASH, which is that of whatever else is started in between
  # The alarm has a volume of its own: it is on the network, and the passwords are none of its business.
  rm -rf "$work/alarm"; mkdir "$work/alarm"
  cp "$here/alarm.sh" "$work/alarm/"
  local address
  if [ "$one" = yes ]; then address=$(value ALERT_URL "$machine"); else address=$(value ALERT_URL "$own"); fi
  if [ -n "$address" ]; then printf 'url = "%s"\n' "$address"; fi >"$work/alarm/address"
  put platform-alarm-settings "$work/alarm"
  export ALARM_SETTINGS_HASH=$hash
  if [ "$one" = yes ]; then MACHINE=$(docker info --format '{{.Name}}' | tr -cd 'A-Za-z0-9._-')
  else MACHINE=$(basename "$host" .env); fi
  export MACHINE
}
healthy() { # <container of base>: whether it runs and is well
  [ "$(docker inspect "platform-base-$1-1" --format '{{.State.Health.Status}}' 2>/dev/null)" = healthy ]
}
copy_now() { # a copy of the database, in the machine's volume of them; its name is in $copied
  container=$(base run --detach --no-deps backup now 2>"$work/said") || { cat "$work/said" >&2; return 1; }
  ended >"$work/copied" || return 1
  finish
  copied=$(cat "$work/copied")
}
