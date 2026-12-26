#!/usr/bin/env bash
# Says which images of a release hold something with a known vulnerability, high or critical, that has been mended: as a
# page in Markdown. It ends with 1 when some of it is for us to mend: a package of the system or of npm in an image of our
# own, which a new release has without it (AGAIN=on deploy/release/push.sh), after an update here if it is npm's. What is
# in a program that others built waits for them.
#
#   deploy/release/scan.sh <folder> <registry>/<path>      the images that a release names; the folder: a release, unpacked
#   deploy/release/scan.sh <image> ...                     images of this machine, all taken for our own
#
# PROCESSOR=arm64 reads those for ARM; without it, those for AMD.
#
# Needs Docker and nothing else. The scanner reads a registry's images there. Only for this machine's own does it get
# Docker's socket, with which a program can do anything here: that is for CI, whose machines are thrown away.
set -euo pipefail
scanner=${SCANNER:-aquasec/trivy:0.70.0@sha256:be1190afcb28352bfddc4ddeb71470835d16462af68d310f9f4bca710961a41e}
usage="usage: scan.sh <folder of a release> <registry>/<path> | scan.sh <image> ..."

if [ -f "${1:?$usage}/release.env" ]; then
  from=${2:?$usage}
  images=$(sed -n 's/^[A-Z_]*_IMAGE=//p' "$1/release.env")
  reads=(--image-src remote)
  title=$(sed -n 's/^RELEASE=//p' "$1/release.env")
else
  from=
  images=$(printf '%s\n' "$@")
  reads=(--image-src docker)
  socket=(--volume /var/run/docker.sock:/var/run/docker.sock)
  title="$# images"
fi

work=$(mktemp -d)
cache=platform-scan-$$
# shellcheck disable=SC2329 # it is the trap's
end() {
  docker ps --all --quiet --filter "volume=$cache" | while read -r left; do docker rm --force "$left"; done >/dev/null 2>&1 || true
  docker volume rm --force "$cache" >/dev/null 2>&1 || true
  rm -r "$work"
}
trap end EXIT
# What it says is read from the container's log once it ended: on its way through `docker run` it can be lost.
trivy() { # <file for what it says> <arguments>
  local into=$1 container; shift
  container=$(docker run --detach --volume "$cache:/root/.cache" ${socket[@]+"${socket[@]}"} "$scanner" image --quiet "$@")
  docker wait "$container" >"$into.code"
  docker logs "$container" >"$into" 2>"$into.err"
  docker rm "$container" >/dev/null
}

# A line for each thing found: how bad, of which kind, the package, its version, the version without it, and its number.
# Then `end`: half a scan must not pass for a clean one.
# shellcheck disable=SC2016 # it is the scanner's
line='{{range .}}{{$kind := .Type}}{{$class := .Class}}{{range .Vulnerabilities}}{{.Vulnerability.Severity}}|{{$class}}|{{$kind}}|{{.PkgName}}|{{.InstalledVersion}}|{{.FixedVersion}}|{{.VulnerabilityID}}{{"\n"}}{{end}}{{end}}{{"end\n"}}'
one() { # <number> <image>
  trivy "$work/$1" "${reads[@]}" --platform "linux/${PROCESSOR:-amd64}" --cache-backend memory --skip-db-update --scanners vuln \
    --severity HIGH,CRITICAL --ignore-unfixed --timeout 10m --format template --template "$line" "$2" || true
  [ "$(tail -n 1 "$work/$1")" = end ] || { echo "scan.sh: $2 could not be scanned" >&2; tail -n 3 "$work/$1.err" >&2; }
}
trivy "$work/list" --download-db-only
[ "$(cat "$work/list.code")" = 0 ] || { echo "scan.sh: the list of vulnerabilities could not be had" >&2; tail -n 3 "$work/list.err" >&2; exit 2; }
n=0 failed=0
while read -r image; do
  n=$((n + 1))
  one "$n" "$image" &
  [ $((n % 4)) != 0 ] || wait
done <<<"$images"
wait
n=0
while read -r image; do
  n=$((n + 1))
  [ "$(tail -n 1 "$work/$n")" = end ] || failed=1
  # An image's name without the registry, the path and the digest.
  name=${image%@*}; ours=yes
  if [ -n "$from" ]; then case $name in "$from"/*) name=${name#"$from"/} ;; *) ours=no ;; esac; fi
  # A line for the table, and for each package of ours one more.
  awk -F'|' -v name="$name" -v ours="$ours" -v mend="$work/mend" '
    NF == 7 {
      if (!(($1, $7) in seen)) { seen[$1, $7]; count[$1]++ }
      mine = ours == "yes" && ($2 == "os-pkgs" || $3 == "node-pkg")
      if (!mine) next
      if (!($7 in todo)) { todo[$7]; own++ }
      key = $4 " | " $5
      if (!((key, $7) in listed)) { listed[key, $7]; many[key]++; fixed[key] = $6 }
      if ($1 == "CRITICAL") critical[key]
    }
    END {
      printf "| `%s` | %d | %d | %d |\n", name, count["CRITICAL"], count["HIGH"], own
      for (key in many) printf "| `%s` | %s | %s | %d%s |\n", name, key, fixed[key], many[key], (key in critical) ? ", critical" : "" >>mend
    }' "$work/$n" >>"$work/table"
done <<<"$images"
[ "$failed" = 0 ] || { echo "scan.sh: not every image was scanned, so this says nothing" >&2; exit 2; }

cat <<TEXT
## Known vulnerabilities: $title

High and critical ones that have been mended somewhere, on $(date -u +%F).

| Image | Critical | High | For us to mend |
|---|---|---|---|
$(cat "$work/table")
TEXT
[ -s "$work/mend" ] || { printf '\nNothing here is for us to mend.\n'; exit 0; }
cat <<TEXT

### For us to mend

| Image | Package | Version | Mended in | How many |
|---|---|---|---|---|
$(sort "$work/mend")
TEXT
exit 1
