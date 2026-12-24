#!/usr/bin/env bash
# Makes a copy of the database of an installation on one machine (docs/hosts.md) and brings it here, for the day the machine
# is lost: the one of each night stays on the machine.
#
#   backup.sh <folder> <where to>       the folder that release.sh takes, and a folder for the copy
set -euo pipefail
umask 077
usage="usage: backup.sh <folder> <where to>"
here=$(cd "$(dirname "$0")" && pwd)
folder=$(cd "${1:?$usage}" && pwd)
to=${2:?$usage}
# shellcheck source=deploy/hosts/common.sh
. "$here/common.sh"
[ -f "$folder/machine.env" ] || fail "no machine.env in $folder: with several machines the database is not on them"
mkdir -p "$to"

use "$folder/machine.env"
copy_now || fail "no copy was made"
docker cp --quiet "platform-base-backup-1:/var/lib/postgresql/data/$copied" "$to/.$copied"
gzip --test "$to/.$copied"
mv "$to/.$copied" "$to/$copied"
echo "$to/$copied"
