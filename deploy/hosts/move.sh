#!/usr/bin/env bash
# Moves a tenant from one installation on machines with Docker to another, in either direction: from a shared one to one of
# its own, and back (docs/hosts.md, "Moving a tenant"). Both run this release. Each step can be done again.
#
#   move.sh plan   <tenant> <from> <to>             what is in the way, or not there. Changes nothing
#   move.sh pause  <tenant> <from> <minutes>        starts nothing new. Runs under way have so long to end, and are then stopped
#   move.sh copy   <tenant> <from> <to>             its data, compared to the row; and its jobs are tried there
#   move.sh switch <tenant> <from> <to> <address>   it works there from now on, at https://...; calls for it here go there
#   move.sh resume <tenant> <from>                  instead of a switch: it goes on here as before
#   move.sh erase  <tenant> <from> [--anyway]       deletes what it left, once it is out of that folder and released
#
# <from> and <to> are the folders that release.sh takes. What one side has to know of the other, and the data, go through
# <from>/moves: the data only encrypted, for a key that stays on the other side.
#
#   move.sh --at <folder> <command> <tenant> [...]  one command on one side, for two operators who hand each other the files:
#                                                   docs/hosts.md, "When nobody has both folders"
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)

# ---- One command on one side: move.mjs, in a container of the API's image with the API's settings ----

if [ "${1:-}" = --at ] && [ $# -ge 4 ]; then
  folder=$(cd "$2" && pwd) command=$3 tenant=$4
  shift 4
  moves=${MOVES:-$folder/moves}
  # The files, <tenant>.<...>, that a command reads and writes. It finds them in /moves.
  takes="" gives="" where=/moves
  case $command in
  survey) gives=survey.json ;;
  plan) takes=survey.json ;;
  key) gives=key.pub ;;
  export) takes=key.pub gives=age ;;
  import) takes=age gives=written.json ;;
  leave) takes=written.json ;;
  *) where="" ;;
  esac
  # shellcheck source=deploy/hosts/common.sh
  . "$here/common.sh"
  hosts=("$machine")
  [ "$one" = yes ] || hosts=(${control[@]+"${control[@]}"})
  api=$(needed API_IMAGE "$images")
  runs=""
  for h in ${hosts[@]+"${hosts[@]}"}; do
    use "$h"
    is=$(docker inspect platform-control-api-1 --format '{{.State.Health.Status}} {{.Config.Image}}' 2>/dev/null || true)
    case $is in "healthy "*) runs=${is#healthy }; break ;; esac
  done
  [ -n "$runs" ] || fail "no API of $folder is well: release it first"
  [ "$runs" = "$api" ] || fail "$folder runs another release than this one: bring it to this one first, with release.sh"

  if [ "$command" = forget ]; then
    operate forget /work "$tenant" || fail "its namespace in Temporal is still there"
    exit
  fi

  extra=()
  [ ! -f "$folder/platform/ca.pem" ] || extra=(--env NODE_EXTRA_CA_CERTS=/settings/ca.pem)
  container=$(docker create --quiet --log-driver local --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
    --network platform-control_default --volume "platform-content-$(needed RELEASE "$images"):/content:ro" \
    --volume platform-settings:/settings:ro --volume platform-moves:/moves ${extra[@]+"${extra[@]}"} --entrypoint node "$api" \
    --env-file=/app/api.env --env-file-if-exists=/settings/env /app/move.mjs "$command" "$tenant" ${where:+"$where"} "$@")
  if [ "$one" = yes ] || [ "$clusters" = yes ]; then docker network connect platform-base "$container"; fi
  mkdir -p "$moves"
  if [ -n "$takes" ]; then
    [ -f "$moves/$tenant.$takes" ] || fail "$command needs $tenant.$takes in $moves, which the other side makes"
    chmod 644 "$moves/$tenant.$takes"      # it is another user there; nobody else gets into the folder
    docker cp --quiet "$moves/$tenant.$takes" "$container:/moves/$tenant.$takes"
  fi
  docker start "$container" >/dev/null
  # What it says, as it says it: it may wait for hours. Asked again and again, as one long answer may be cut off on its way.
  shown=0 going=true
  while [ "$going" = true ]; do
    going=$(docker inspect "$container" --format '{{.State.Running}}')
    docker logs "$container" >"$work/said" 2>&1
    tail -n +$((shown + 1)) "$work/said"
    shown=$(wc -l <"$work/said")
    [ "$going" = false ] || sleep 1
  done
  code=$(docker inspect "$container" --format '{{.State.ExitCode}}')
  if [ "$code" = 0 ]; then
    [ -z "$gives" ] || docker cp --quiet "$container:/moves/$tenant.$gives" "$moves/$tenant.$gives"
  fi
  finish
  # The key waits there for the data it opens. Nothing else stays.
  [ "$command" = key ] && [ "$code" = 0 ] || docker volume rm --force platform-moves >/dev/null
  exit "$code"
fi

# ---- The steps ----

usage() { sed -n '/^#   move.sh/s/^# *//p' "$0" >&2; exit 2; }
fail() { echo "move.sh: $*" >&2; exit 1; }
say() { echo "== $*"; }
folder_of() { [ -d "$1/platform" ] || fail "$1 is not the folder of an installation"; (cd "$1" && pwd); }
side() { MOVES=$moves "$here/move.sh" --at "$@"; } # <folder> <command> <tenant> <arguments>

[ $# -ge 3 ] || usage
step=$1 tenant=$2
[[ $tenant =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || fail "no name of a tenant: $tenant"
from=$(folder_of "$3")
moves=$from/moves
mkdir -p "$moves"
case $step in
plan | copy) [ $# = 4 ] || usage; to=$(folder_of "$4") ;;
switch) [ $# = 5 ] || usage; to=$(folder_of "$4") ;;
pause) [ $# = 4 ] || usage ;;
resume) [ $# = 3 ] || usage ;;
erase) [ $# = 3 ] || { [ $# = 4 ] && [ "$4" = --anyway ]; } || usage ;;
*) usage ;;
esac
[ "${to:-}" != "$from" ] || fail "both are the same installation"

names() { sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$1" 2>/dev/null || true; }
worker_there() { # what only the folders say: the API knows nothing of a worker's own settings and secrets
  local own=$from/tenants/$tenant its=$to/tenants/$tenant f name
  [ -d "$its" ] || { echo "  x no worker: there is no tenants/$tenant/ in $to"; return 1; }
  for f in "$own"/secrets/*; do
    name=${f##*/}
    [ ! -f "$f" ] || [ "$name" = temporal ] || [ -f "$its/secrets/$name" ] || echo "  ! its worker's secret $name"
  done
  for name in $(names "$own/settings.env"); do
    grep -qs "^$name=" "$its/settings.env" || echo "  ! its worker's setting $name"
  done
}

case $step in
plan)
  say "what $tenant uses in $from"
  side "$from" survey "$tenant"
  say "whether it is in $to"
  worker_there || fail "$tenant cannot move yet"
  side "$to" plan "$tenant"
  ;;
pause)
  side "$from" pause "$tenant" "$4"
  say "now: move.sh copy, or move.sh resume"
  ;;
copy)
  [ -f "$moves/$tenant.survey.json" ] || fail "begin with move.sh plan"
  trap 'rm -f "$moves/$tenant.age"' EXIT
  say "the data of $tenant, from $from"
  side "$to" key "$tenant"
  side "$from" export "$tenant"
  say "to $to"
  side "$to" import "$tenant"
  rm -f "$moves/$tenant.age"
  say "whether it can work there"
  side "$to" test "$tenant" 10 ||
    fail "the data is there. Put this right and copy again, or switch all the same"
  side "$to" plan "$tenant"
  say "now: move.sh switch, or move.sh resume"
  ;;
switch)
  # In this order, so that it never works in both. Between the two it works in neither: if the second fails, do it again.
  side "$from" leave "$tenant" "$5"
  side "$to" open "$tenant" || fail "$tenant works nowhere now: put this right and run the same command again"
  say "webhooks and other agents are passed on, and people are told, until $tenant is out of $from and released"
  ;;
resume) side "$from" open "$tenant" ;;
erase)
  [ ! -d "$from/tenants/$tenant" ] ||
    fail "take $tenant out of $from first: tenants/$tenant and its entry in platform/scopes.json. Then release, which ends its worker"
  side "$from" erase "$tenant" "${@:4}"
  if [ -d "$from/keys" ]; then side "$from" forget "$tenant"
  else say "delete its namespace in your Temporal too, where its runs are: temporal-access forget $tenant"; fi
  say "copies of the database still hold it, for as long as you keep them"
  ;;
esac
