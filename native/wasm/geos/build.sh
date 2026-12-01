#!/usr/bin/env bash
# Builds native/wasm/geos into build/wasm/geos (geos.mjs + geos.wasm).
# GEOS is compiled from a copy of the pinned submodule with patches/ applied.
set -euo pipefail
cd "$(dirname "$0")/../../.."
. tools/env.sh
out=build/wasm/geos
version="$(git -C third_party/geos rev-parse HEAD) $(cat native/wasm/geos/patches/*.patch | shasum -a 256)"
if [ "$version" != "$(cat "$out/source.version" 2>/dev/null || true)" ]; then
  rm -rf "$out"
  mkdir -p "$out/source"
  git -C third_party/geos archive HEAD | tar -x -C "$out/source"
  for patch in native/wasm/geos/patches/*.patch; do patch --forward --batch -d "$out/source" -p1 < "$patch"; done
  echo "$version" > "$out/source.version"
fi
emcmake cmake -G Ninja -S native/wasm/geos -B "$out" -DCMAKE_BUILD_TYPE=Release
cmake --build "$out" --parallel "${LUMINA_BUILD_JOBS:-6}"
