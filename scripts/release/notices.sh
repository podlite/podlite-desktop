#!/usr/bin/env bash
# THIRD-PARTY-NOTICES.md of the Tauri release (plan D-85): the Rust crates of this build (cargo-about, config in
# src-tauri/about.toml and about.hbs) and the JavaScript packages of the interface (generate-license-file).
#
#   scripts/release/notices.sh <out file>
set -euo pipefail
out=$1
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
version=$(node -p "require('./package.json').version")
command -v cargo-about >/dev/null || cargo install cargo-about --locked --version 0.9.1 --features cli
(cd src-tauri && cargo about generate --features updater,devtools about.hbs -o "$tmp/rust.md")
npx --yes generate-license-file@4.1.1 --input package.json --output "$tmp/js.txt" --overwrite
{
  echo "# Podlite — Third-party notices"
  echo
  echo "_Generated for v$version._ Podlite bundles the open-source components listed below; their full license texts follow."
  echo
  echo "---"
  echo
  cat "$tmp/rust.md"
  echo
  echo "---"
  echo
  echo "# Third-party licenses — JavaScript components"
  echo
  cat "$tmp/js.txt"
} > "$out"
echo "notices for $version: $(wc -l < "$out") lines"
