#!/usr/bin/env bash
# Makes a release: builds the platform's images for both kinds of processor, pushes them, and pushes `release`, an image
# that holds what an operator needs to install them (deploy/hosts) and names each by its digest.
#
#   deploy/release/push.sh <registry>/<path> [name]        the name: the commit's day and id, 2026-12-24-a2f5afb
#
# Needs a login to the registry, and a buildx builder that builds for PLATFORMS (BUILDX_BUILDER names one). With SIGN=on
# each image is signed by cosign as whoever runs this: in CI, the workflow itself. The release gets its name and `latest`
# only then, so what has a name is whole and signed.
#
# AGAIN=on makes one of files that were released before, for what changed under them: a build takes the newest packages of
# the systems our images stand on (deploy/images/Dockerfile), and scan.sh says when that mends something. Its name has the
# day it is made on, not the commit's.
#
# TENANTS="acme globex" makes one for these tenants only: its content has nothing of the others' (deploy/images/content.mjs).
# Push each such release to a path of its own, as `latest` is whichever came last.
set -euo pipefail
cd "$(dirname "$0")/../.."

to=${1:?usage: push.sh <registry>/<path> [name]}
again=${AGAIN:-off}
today=$(date -u +%F)
day=$(TZ=UTC git show -s --format=%cd --date=format-local:%Y-%m-%d HEAD)
[ "$again" != on ] || day=$today
name=${2:-$day-$(git rev-parse --short=7 HEAD)}
tenants=${TENANTS:-}
# What the images and the release are made of. The same files are not released twice for the same tenants.
files=$({
  git ls-tree -r HEAD -- package.json pnpm-lock.yaml pnpm-workspace.yaml packages apps deploy policy config tenants \
    agents/specs skills db-catalog peer-catalog mcp-catalog packs \
    docs/images docs/user-guide.md docs/write-agents-with-ai.md docs/write-tools.md
  echo "$tenants"
} | git hash-object --stdin)

if [ "$again" = on ]; then
  if docker buildx imagetools inspect "$to/release:$name" >/dev/null 2>&1; then
    echo "Nothing to release: $name is there already."
    exit 0
  fi
elif last=$(docker buildx imagetools inspect "$to/release:latest" --format '{{json .Image}}' 2>/dev/null) && grep -q "$files" <<<"$last"; then
  echo "Nothing to release: the last release was made from the same files."
  exit 0
fi

# What a package holds, for its page on GitHub: the text of packages.md without its marks.
about() { # <package>
  local text; text=$(sed -n "s/^| \`$1\` | \(.*\) | [^|]* |\$/\1/p" deploy/release/packages.md | tr -d '`')
  [ -n "$text" ] || { echo "push.sh: packages.md does not say what $1 is" >&2; return 1; }
  echo "$text"
}
# A build gets packages from many places, and one that does not answer for a moment is no reason to give up. What is done is
# kept, so the second try does the rest. It says all it does: a fault that stays shows its reason.
build() { # <target> <where to> <more arguments>
  local target=$1 output=$2 about says; shift 2
  about=$(about "$target")
  for says in --quiet --progress=plain; do
    if docker buildx build "$says" --file deploy/images/Dockerfile --target "$target" --output "$output" \
      --platform "${PLATFORMS:-linux/amd64,linux/arm64}" --build-arg "AS_OF=$today" \
      --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
      ${SOURCE:+--label "org.opencontainers.image.source=$SOURCE"} \
      --annotation "index:org.opencontainers.image.description=$about" \
      "$@" . >/dev/null; then return; fi
    [ "$says" != --quiet ] || { echo "push.sh: $target could not be built, and is tried again" >&2; sleep 5; }
  done
  return 1
}
sign() { [ "${SIGN:-off}" != on ] || cosign sign --yes "$@"; }

# What machines run beside our images. Worker hosts: Dex, which gives out the tokens that tool servers want. Machines that keep the
# database: Postgres, Temporal's server and its tool for the tables (one version), and HAProxy, with several copies of the two.
stock="ISSUER_IMAGE=ghcr.io/dexidp/dex:v2.46.1@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab
POSTGRES_IMAGE=pgvector/pgvector:pg16@sha256:e6d8e5e37ceb25639628e11ca011b90ff6f2b7beb9c2698b2575f3b0038a4c30
TEMPORAL_IMAGE=temporalio/server:1.33.0@sha256:186e82429c2c22489a82cd1ef38f22b101d3b9e06a4e1d88b662061587182518
TEMPORAL_TOOLS_IMAGE=temporalio/admin-tools:1.33.0@sha256:6a92ffde3fd4d949204e3216b0c749bcc536b2902ec808ea665059762fcca27f
BALANCER_IMAGE=haproxy:3.4-alpine@sha256:eb760ad68bff4bef110822057c299adf13919dcf21bcd4883e16516e8c7f9388"

parts=(api worker console manual content gateway installer address database operator)
echo "== ${parts[*]}"
# All at once: they share their first steps, which the builder does once.
builds=()
trap 'kill "${builds[@]}" 2>/dev/null || true' EXIT
for part in "${parts[@]}"; do
  build "$part" "type=image,name=$to/$part:$name,push=true" --build-arg "TENANTS=$tenants" &
  builds+=($!)
done
for b in "${builds[@]}"; do wait "$b"; done
images=()
for part in "${parts[@]}"; do
  images+=("$to/$part@$(docker buildx imagetools inspect "$to/$part:$name" --format '{{.Manifest.Digest}}')")
done
sign "${images[@]}"

echo "== release"
named=$(for i in "${images[@]}"; do part=${i%@*}; part=${part##*/}; echo "${part^^}_IMAGE=$i"; done)
metadata=$(mktemp)
trap 'rm -f "$metadata"' EXIT
build release "type=image,name=$to/release,push-by-digest=true,push=true" --metadata-file "$metadata" \
  --build-arg "RELEASE=$name" --build-arg "IMAGES=$named
$stock" --label "agent-platform.release.files=$files"
release="$to/release@$(sed -n 's/.*"containerimage.digest": "\([^"]*\)".*/\1/p' "$metadata")"
sign "$release"
docker buildx imagetools create --tag "$to/release:$name" --tag "$to/release:latest" "$release" 2>/dev/null

tee -a ${GITHUB_STEP_SUMMARY:+"$GITHUB_STEP_SUMMARY"} <<TEXT
**Release $name**: to install it (docs/hosts.md)

    mkdir $name && docker run --rm $release | tar -x -C $name
    $name/release.sh <folder>

TEXT
