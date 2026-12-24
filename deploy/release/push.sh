#!/usr/bin/env bash
# Makes a release: builds the platform's images for both kinds of processor, pushes them, and pushes `release`, an image
# that holds what an operator needs to install them (deploy/hosts) and names each by its digest.
#
#   deploy/release/push.sh <registry>/<path> [name]        the name: the commit's day and id, 2026-12-24-a2f5afb
#
# Needs a login to the registry, and a buildx builder that builds for PLATFORMS (BUILDX_BUILDER names one). With SIGN=on
# each image is signed by cosign as whoever runs this: in CI, the workflow itself. The release gets its name and `latest`
# only then, so what has a name is whole and signed.
set -euo pipefail
cd "$(dirname "$0")/../.."

to=${1:?usage: push.sh <registry>/<path> [name]}
name=${2:-$(TZ=UTC git show -s --format=%cd --date=format-local:%Y-%m-%d HEAD)-$(git rev-parse --short=7 HEAD)}
# What the images and the release are made of. The same files are not released twice.
files=$(git ls-tree -r HEAD -- package.json pnpm-lock.yaml pnpm-workspace.yaml packages apps deploy policy config jobs \
  agents/specs skills db-catalog peer-catalog mcp-catalog packs | git hash-object --stdin)

if last=$(docker buildx imagetools inspect "$to/release:latest" --format '{{json .Image}}' 2>/dev/null) && grep -q "$files" <<<"$last"; then
  echo "Nothing to release: the last release was made from the same files."
  exit 0
fi

build() { # <target> <where to> <more arguments>
  local target=$1 output=$2; shift 2
  docker buildx build --quiet --file deploy/images/Dockerfile --target "$target" --output "$output" \
    --platform "${PLATFORMS:-linux/amd64,linux/arm64}" \
    --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
    ${SOURCE:+--label "org.opencontainers.image.source=$SOURCE"} \
    "$@" . >/dev/null
}
sign() { [ "${SIGN:-off}" != on ] || cosign sign --yes "$@"; }

images=()
for part in api worker console content gateway address; do
  echo "== $part"
  build "$part" "type=image,name=$to/$part:$name,push=true"
  images+=("$to/$part@$(docker buildx imagetools inspect "$to/$part:$name" --format '{{.Manifest.Digest}}')")
done
sign "${images[@]}"

echo "== release"
named=$(for i in "${images[@]}"; do part=${i%@*}; part=${part##*/}; echo "${part^^}_IMAGE=$i"; done)
metadata=$(mktemp)
trap 'rm -f "$metadata"' EXIT
build release "type=image,name=$to/release,push-by-digest=true,push=true" --metadata-file "$metadata" \
  --build-arg "RELEASE=$name" --build-arg "IMAGES=$named" --label "agent-platform.release.files=$files"
release="$to/release@$(sed -n 's/.*"containerimage.digest": "\([^"]*\)".*/\1/p' "$metadata")"
sign "$release"
docker buildx imagetools create --tag "$to/release:$name" --tag "$to/release:latest" "$release" 2>/dev/null

tee -a ${GITHUB_STEP_SUMMARY:+"$GITHUB_STEP_SUMMARY"} <<TEXT
**Release $name**: to install it (docs/hosts.md)

    mkdir $name && docker run --rm $release | tar -x -C $name
    $name/release.sh <folder>

TEXT
