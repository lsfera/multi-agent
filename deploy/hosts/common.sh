# shellcheck shell=bash
# What release.sh and backup.sh share. They set `here`, where the release's files are, and `folder`, the installation's.

fail() { echo "${0##*/}: $*" >&2; exit 1; }
say() { echo "== $*"; }
value() { sed -n "s/^$1=//p" "$2" | tail -n 1; }
needed() { local v; v=$(value "$1" "$2"); [ -n "$v" ] || fail "$2 does not say $1"; echo "$v"; }

images=$folder/release.env
[ -f "$images" ] || images=$here/release.env
[ -f "$images" ] || fail "no release.env, neither beside this script nor in $folder"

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
  docker volume create "$1" >/dev/null
  pack -C "$2" .
  run --network none --read-only --tmpfs /tmp --volume "$1:/shared" --entrypoint /settings.sh \
    "$(needed CONTENT_IMAGE "$images")" <"$work/in" >"$work/hash" || fail "the settings are not on the machine"
  finish
  hash=$(cat "$work/hash")
}

# One machine that runs everything has Postgres and Temporal too: base.yml. <compose's arguments>
base() { docker compose --env-file "$images" --env-file "$folder/machine.env" -f "$here/base.yml" "$@"; }
put_base() {
  rm -rf "$work/base"; mkdir "$work/base"
  cp "$here"/base/* "$folder"/base/* "$work/base/"
  put platform-base-settings "$work/base"
  export SETTINGS_HASH=$hash
  # The alarm has a volume of its own: it is on the network, and the passwords are none of its business.
  rm -rf "$work/alarm"; mkdir "$work/alarm"
  cp "$here/alarm.sh" "$work/alarm/"
  local address; address=$(value ALERT_URL "$folder/machine.env")
  if [ -n "$address" ]; then printf 'url = "%s"\n' "$address"; fi >"$work/alarm/address"
  put platform-alarm-settings "$work/alarm"
  export ALARM_SETTINGS_HASH=$hash
  MACHINE=$(docker info --format '{{.Name}}' | tr -cd 'A-Za-z0-9._-')
  export MACHINE
}
copy_now() { # a copy of the database, in the machine's volume of them; its name is in $copied
  container=$(base run --detach --no-deps backup now 2>"$work/said") || { cat "$work/said" >&2; return 1; }
  ended >"$work/copied" || return 1
  finish
  copied=$(cat "$work/copied")
}
