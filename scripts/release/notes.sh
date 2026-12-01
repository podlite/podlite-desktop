#!/usr/bin/env bash
# The release notes of the Tauri release (plan D-85), as the Electron pipeline made them: notes.md is the changelog
# section of this version, the text the updater feed carries; body.md is what the release page shows: the header, a per-version wrapper when there is one
# (release-notes/v<version>.podlite), else the section, and the footer. Rendered with the podlite the app bundles.
#
#   scripts/release/notes.sh <out dir>      writes <out dir>/notes.md and <out dir>/body.md
set -euo pipefail
out=$1
mkdir -p "$out"
version=$(node -p "require('./package.json').version")
podlite=node_modules/.bin/podlite

"$podlite" query "pod[:released-in<$version>]" CHANGELOG.podlite --to md --quiet --fail-on-empty > "$out/notes.md"

if [ -f "release-notes/v$version.podlite" ]; then
  "$podlite" convert "release-notes/v$version.podlite" --to md -o "$out/wrapper.md" --root .
  if grep -q ':released-in<' "$out/wrapper.md"; then
    echo "release-notes/v$version.podlite kept an unresolved =include" >&2
    exit 1
  fi
  main="$out/wrapper.md"
else
  main="$out/notes.md"
fi
{
  cat release-notes/header.md
  printf '\n\n'
  cat "$main"
  if [ -f release-notes/footer.md ]; then
    printf '\n\n'
    cat release-notes/footer.md
  fi
} > "$out/body.md"
echo "notes for $version: $(wc -l < "$out/notes.md") lines; body $(wc -l < "$out/body.md") lines"
