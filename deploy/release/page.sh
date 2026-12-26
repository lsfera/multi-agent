#!/usr/bin/env bash
# Writes the page of a release, in Markdown: how to install it, and what each of its packages holds (packages.md). CI puts it
# under "Releases" on GitHub.
#
#   deploy/release/page.sh <folder> <registry>/<path> [last]       the folder: a release, unpacked; the name of the last one
set -euo pipefail
usage="usage: page.sh <folder of a release> <registry>/<path> [name of the last release]"
images=${1:?$usage}/release.env
from=${2:?$usage}
last=${3:-}
here=$(cd "$(dirname "$0")" && pwd)
name=$(sed -n 's/^RELEASE=//p' "$images")
guide=${SOURCE:+$SOURCE/blob/$name/}docs/hosts.md

# A package that nobody explained must not be found out by whoever installs it.
sed -n 's/^[A-Z_]*_IMAGE=//p' "$images" | while read -r image; do
  image=${image%@*}                                   # without its digest
  case $image in
  "$from"/*) is=${image#"$from"/} ;;
  *) is=${image%:*}; case $is in *.*/*) is=${is#*/} ;; */*) ;; *) is=library/$is ;; esac ;;
  esac
  grep -qF "| \`$is\` |" "$here/packages.md" || { echo "page.sh: packages.md does not say what $is is" >&2; exit 1; }
done

# A name ends with its commit. Of the same one, only what is under our own files is new (AGAIN, push.sh).
again=
if [ "${last##*-}" = "${name##*-}" ]; then
  again="The same platform as $last, built again for the newest packages of the systems that its images stand on.

"
fi

# A paragraph is one line: GitHub shows each line of such a page as a line.
cat <<TEXT
${again}The platform, ready to install on machines with Docker. Unpack it, describe your installation in a folder, and run it:

\`\`\`bash
mkdir $name && docker run --rm $from/release:$name | tar -x -C $name
$name/release.sh <folder>
\`\`\`

[The guide]($guide) says what goes in the folder, how to check the signature first, and how to update. This release brings the database to version $(sed -n 's/^DATABASE_VERSION=//p' "$images").

## What is in each package

The images are for AMD and ARM processors. \`release.sh\` gets those a machine needs: you download only \`release\` yourself.

$(cat "$here/packages.md")

Tool servers have packages of their own, such as \`due-date\`. The catalog in \`content\` names those that a tenant can be granted.

<details><summary>The exact images (<code>release.env</code>)</summary>

\`\`\`
$(cat "$images")
\`\`\`

</details>
TEXT
