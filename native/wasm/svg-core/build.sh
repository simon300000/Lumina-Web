#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/svg-core/svg_core.{mjs,wasm} and the predicate test from clean, patched
# copies of the pinned submodules. Nothing is downloaded and the submodules stay unmodified.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$PWD"; . tools/env.sh
out="$root/build/wasm/svg-core"; deps="$out/deps"

prepare() { # submodule revision patch
  local source="third_party/$1"
  [ "$(git -C "$source" rev-parse HEAD)" = "$2" ] || { echo "$source is not at $2" >&2; exit 1; }
  mkdir -p "$deps/$1"
  git -C "$source" archive "$2" | tar -x -C "$deps/$1"
  # Stop Git from finding the outer repository; otherwise it silently skips the patch.
  (cd "$deps/$1" && GIT_CEILING_DIRECTORIES="$deps" git apply "$root/native/lumina-svg-core/patches/$3")
}
rm -rf "$out"
prepare lunasvg 59690a23981489acc3f73b8db229ef57bb69c544 lunasvg-paint-recorder.patch
prepare Clipper2 21ebba05db8894f0c7217ad35ea518080f324946 clipper2-svg-miter-fallback.patch

flags="-ffile-prefix-map=$root=."
emcmake cmake -G Ninja -S native/wasm/svg-core -B "$out/cmake" -DCMAKE_BUILD_TYPE=Release \
  -DDEPS_DIR="$deps" "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags"
cmake --build "$out/cmake" --parallel "${LUMINA_BUILD_JOBS:-6}"
cp "$out"/cmake/{svg_core,predicates}.* "$out/"
(cd "$out" && shasum -a 256 svg_core.mjs svg_core.wasm)
