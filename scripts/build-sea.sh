#!/usr/bin/env bash
# Build a single-file drime-notion executable with Node SEA (postject method).
#
#   scripts/build-sea.sh [output-name]
#
# Env:
#   NODE_BIN   node binary to embed (default: `node`). Must be built with SEA support
#              (official nodejs.org / mise / actions/setup-node builds are; some distro
#              or Homebrew builds report "Single executable application is disabled").
#   TARGET     label used in the default output name (default: <os>-<arch>)
#
# Output: build/bin/drime-notion-<TARGET>[.exe]
set -euo pipefail
cd "$(dirname "$0")/.."

NODE_BIN="${NODE_BIN:-node}"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$OS" in darwin) os=macos ;; linux) os=linux ;; msys*|mingw*|cygwin*) os=windows ;; *) os=$OS ;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) arch=$(uname -m) ;; esac
TARGET="${TARGET:-$os-$arch}"
EXT=""; [ "$os" = windows ] && EXT=".exe"
OUT="${1:-build/bin/drime-notion-$TARGET$EXT}"

echo "node: $("$NODE_BIN" -v) ($NODE_BIN)"
node scripts/build-packages.mjs sea

mkdir -p build/bin
cat > build/sea/sea-config.json <<JSON
{ "main": "build/sea/cli.cjs", "output": "build/sea/sea-prep.blob", "disableExperimentalSEAWarning": true }
JSON
if ! "$NODE_BIN" --experimental-sea-config build/sea/sea-config.json; then
  echo "error: this node build cannot create SEA blobs. Set NODE_BIN to a SEA-capable node (e.g. from nodejs.org or mise)." >&2
  exit 1
fi

cp "$(command -v "$NODE_BIN")" "$OUT"
chmod u+w "$OUT"
if [ "$os" = macos ]; then codesign --remove-signature "$OUT"; fi

FUSE=NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
if [ "$os" = macos ]; then
  npx --no-install postject "$OUT" NODE_SEA_BLOB build/sea/sea-prep.blob --sentinel-fuse "$FUSE" --macho-segment-name NODE_SEA
else
  npx --no-install postject "$OUT" NODE_SEA_BLOB build/sea/sea-prep.blob --sentinel-fuse "$FUSE"
fi
if [ "$os" = macos ]; then codesign --sign - "$OUT"; fi
chmod +x "$OUT"
echo "built $OUT ($(du -h "$OUT" | cut -f1))"
