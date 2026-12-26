#!/usr/bin/env bash
# Pushes the image of a tool to a registry, once for each version: push.sh tools/<id> <registry>/<path>
#
# A version that was pushed stays what it is, as the catalog names its digest and people were granted it. So when the
# files have changed since, nothing is pushed until entry.json and manifest.json give another version. Needs a buildx
# builder that builds for PLATFORMS, and a login to the registry (.github/workflows/tools.yml).
set -euo pipefail
cd "$(dirname "$0")/../.."

folder=${1%/}
id=$(basename "$folder")
of_entry() { node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[process.argv[2]]' "$folder/entry.json" "$1"; }
version=$(of_entry version)
about=$(of_entry description)      # for the package's page on GitHub
image="$2/$id"
# What git calls the folder's content: the same files have the same name, whatever the commit.
files=$(git rev-parse "HEAD:$folder")

# With no answer, for whatever reason, it is pushed: at worst the tag moves, and nobody goes by the tag.
if pushed=$(docker buildx imagetools inspect "$image:$version" --format '{{json .Image}}' 2>/dev/null); then
  if ! grep -q "$files" <<<"$pushed"; then
    echo "::warning::$folder has changed since $version was pushed. To ship the change, give it another version in entry.json and manifest.json."
    exit 0
  fi
  echo "$id $version was pushed before, from these files."
else
  docker buildx build --push --platform "${PLATFORMS:-linux/amd64,linux/arm64}" --tag "$image:$version" \
    --label "agent-platform.tool.files=$files" \
    --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
    ${SOURCE:+--label "org.opencontainers.image.source=$SOURCE"} \
    --annotation "index:org.opencontainers.image.description=$about" \
    "$folder"
fi

digest=$(docker buildx imagetools inspect "$image:$version" --format '{{.Manifest.Digest}}')
cat >>"${GITHUB_STEP_SUMMARY:-/dev/stdout}" <<TEXT
**$id $version**: to put it into the catalog, run this and have the change reviewed

    pnpm author pin-tool $folder $image@$digest

TEXT
