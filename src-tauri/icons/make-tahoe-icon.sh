#!/usr/bin/env bash
# Compile the macOS Tahoe icon (Podlite.icon: icon.json and two SVG layers, written as files) to Assets.car.
# Runs as build.beforeBundleCommand from tauri.macos.conf.json, so only macOS builds call it; bundle.macOS.files there
# copies the result to Contents/Resources before the bundle is signed. Needs actool from Xcode 26 or later: without it the
# build fails here, never with an Assets.car left from before. Earlier macOS is meant to keep icon.icns (CFBundleIconFile).
#
#   src-tauri/icons/make-tahoe-icon.sh      # writes src-tauri/icons/build/Assets.car
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
icon="$here/Podlite.icon"
out="$here/build"

rm -f "$out/Assets.car"
[ -d "$icon" ] || { echo "missing icon source: $icon" >&2; exit 1; }
xcrun --find actool >/dev/null 2>&1 || { echo "actool not found: the macOS build needs Xcode 26 or later" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

xcrun actool "$icon" \
  --compile "$tmp" \
  --platform macosx \
  --minimum-deployment-target 26.0 \
  --app-icon Podlite \
  --output-partial-info-plist "$tmp/partial.plist" \
  --output-format human-readable-text --notices --warnings >/dev/null

[ -s "$tmp/Assets.car" ] || { echo "actool wrote no Assets.car" >&2; exit 1; }
mkdir -p "$out"
cp "$tmp/Assets.car" "$out/Assets.car"
echo "Tahoe icon compiled -> $out/Assets.car"
