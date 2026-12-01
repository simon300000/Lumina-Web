#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/svg-core/svg-core.{js,wasm} from clean, patched copies of the pinned
# submodules, then runs the upstream predicate test and our number test. Nothing is downloaded and the submodules
# stay unmodified.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$PWD"; . tools/env.sh
out="$root/build/wasm/svg-core" # only the files to publish
work="$root/build/cmake/svg-core"; deps="$work/deps"

prepare() { # submodule revision patch
  local source="third_party/$1"
  [ "$(git -C "$source" rev-parse HEAD)" = "$2" ] || { echo "$source is not at $2" >&2; exit 1; }
  mkdir -p "$deps/$1"
  git -C "$source" archive "$2" | tar -x -C "$deps/$1"
  # Stop Git from finding the outer repository; otherwise it silently skips the patch.
  (cd "$deps/$1" && GIT_CEILING_DIRECTORIES="$deps" git apply "$root/native/lumina-svg-core/patches/$3")
}
rm -rf "$out" "$work"; mkdir -p "$out"
prepare lunasvg 59690a23981489acc3f73b8db229ef57bb69c544 lunasvg-paint-recorder.patch
(cd "$deps/lunasvg" && GIT_CEILING_DIRECTORIES="$deps" \
  git apply "$root/native/wasm/svg-core/patches/lunasvg-iterative-tree.patch")
prepare Clipper2 21ebba05db8894f0c7217ad35ea518080f324946 clipper2-svg-miter-fallback.patch

flags="-ffile-prefix-map=$root=."
emcmake cmake -G Ninja -S native/wasm/svg-core -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  "-DCMAKE_C_COMPILER_LAUNCHER=python;-I;$root/native/wasm/svg-core/fma_compile.py" \
  "-DCMAKE_CXX_COMPILER_LAUNCHER=python;-I;$root/native/wasm/svg-core/fma_compile.py" \
  -DDEPS_DIR="$deps" "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags"
cmake --build "$work/build" --parallel "${LUMINA_BUILD_JOBS:-6}"
hash="$(shasum -a 256 "$work/build/svg-core.wasm" | cut -d' ' -f1)"
grep -q '@SVG_CORE_WASM_SHA256@' "$work/build/svg-core.js"
sed "s/@SVG_CORE_WASM_SHA256@/$hash/" "$work/build/svg-core.js" > "$out/svg-core.js"
cp "$work/build/svg-core.wasm" "$out/"
node "$work/build/predicates.cjs"
node "$work/build/strtod_test.cjs"
(cd "$out" && shasum -a 256 svg-core.js svg-core.wasm)
