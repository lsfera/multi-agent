#!/usr/bin/env bash
# A copy of the whole Postgres, with both the platform's databases and Temporal's as they were at one moment.
#   backup.sh nightly   each night at BACKUP_AT (UTC, 02:00), and at once when the last is older than a day; keeps
#                       BACKUP_DAYS (14)
#   backup.sh now       one now; prints its name
#   backup.sh restore   puts the one on its input into the empty data folder
set -euo pipefail
umask 077
folder=/var/lib/postgresql/data    # of the copies; for restore, of the database. A new volume may be written only here

now() {
  local name part
  name=$(date -u +%Y-%m-%dT%H%M%SZ).tar.gz
  part=$folder/.$name
  # With the log that belongs to it (fetch), so that the copy is whole by itself. A half one never gets a name: each step
  # only after the one before, as `set -e` does not hold in a function whose failure is asked about.
  pg_basebackup --host /var/run/postgresql --username postgres --pgdata - --format tar --wal-method fetch \
    --checkpoint fast | gzip >"$part" && gzip --test "$part" && mv "$part" "$folder/$name" && echo "$name"
}
newest() { find $folder -maxdepth 1 -name '2*.tar.gz' "$@" | sort | tail -n 1; }

nightly() {
  trap 'exit 0' TERM INT
  rm -f $folder/.*.tar.gz
  [ -n "$(newest -mmin -1440)" ] || now || true
  while true; do
    local wait=$(($(date -u -d "${BACKUP_AT:-02:00}" +%s) - $(date -u +%s)))
    [ "$wait" -gt 0 ] || wait=$((wait + 86400))
    sleep "$wait" & wait $!
    # A failure is tried again after five minutes; the health check says when there is none of the last day.
    until now; do rm -f $folder/.*.tar.gz; sleep 300 & wait $!; done
    # The newest one stays, whatever its age.
    find $folder -maxdepth 1 -name '2*.tar.gz' -mtime "+$((${BACKUP_DAYS:-14} - 1))" ! -path "$(newest)" -delete
  done
}

restore() {
  local data=$folder/pg
  [ ! -e "$data" ] || { echo "there is a database already" >&2; exit 1; }
  # Beside its place until it is known to be whole, so that a broken copy never starts.
  rm -rf "$data.next"
  mkdir "$data.next"
  tar -xz -C "$data.next"
  pg_verifybackup --quiet "$data.next"
  rm "$data.next/backup_manifest"
  mv "$data.next" "$data"
}

case ${1:-} in
now | nightly | restore) "$1" ;;
*) echo "usage: backup.sh nightly|now|restore" >&2; exit 2 ;;
esac
