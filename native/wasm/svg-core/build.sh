#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/svg-core/svg-core.{js,wasm} from clean, patched copies of the pinned
# submodules, then runs the upstream predicate test and our destructor and number tests. Nothing is
# downloaded and the submodules stay unmodified.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$(pwd -P)"; . tools/env.sh
out="$root/build/wasm/svg-core" # only the files to publish
work="$root/build/cmake/svg-core"; deps="$work/deps"

prepare() { # submodule revision patches...
  local source="third_party/$1" target="$deps/$1"
  [ "$(git -C "$source" rev-parse HEAD)" = "$2" ] || { echo "$source is not at $2" >&2; exit 1; }
  mkdir -p "$target"
  git -C "$source" archive "$2" | tar -x -C "$target"
  # Stop Git from finding the outer repository; otherwise it silently skips the patches.
  for patch in "${@:3}"; do (cd "$target" && GIT_CEILING_DIRECTORIES="$deps" git apply "$root/$patch"); done
}
# Everything is written below this checkout's build/, which must not contain links to elsewhere.
for dir in build build/wasm build/wasm/svg-core build/cmake build/cmake/svg-core build/tmp build/tmp/svg-core; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
clean() { # only the two directories that this script creates
  case "${1:?}" in
    "${root:?}/build/wasm/svg-core" | "${root:?}/build/cmake/svg-core") rm -rf -- "${1:?}" ;;
    *) echo "refusing to delete $1" >&2; exit 1 ;;
  esac
}
clean "$out"; clean "$work"
mkdir -p "$out" "$root/build/tmp/svg-core"
export TMPDIR="$root/build/tmp/svg-core" TMP="$root/build/tmp/svg-core" TEMP="$root/build/tmp/svg-core"
prepare lunasvg 59690a23981489acc3f73b8db229ef57bb69c544 \
  native/lumina-svg-core/patches/lunasvg-paint-recorder.patch \
  native/wasm/svg-core/patches/lunasvg-iterative-tree.patch
prepare Clipper2 21ebba05db8894f0c7217ad35ea518080f324946 \
  native/lumina-svg-core/patches/clipper2-svg-miter-fallback.patch \
  native/wasm/svg-core/patches/clipper2-iterative-tree.patch

flags="-ffile-prefix-map=$root=."
emcmake cmake -G Ninja -S native/wasm/svg-core -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  "-DCMAKE_C_COMPILER_LAUNCHER=python;-I;$root/native/wasm/svg-core/fma_compile.py" \
  "-DCMAKE_CXX_COMPILER_LAUNCHER=python;-I;$root/native/wasm/svg-core/fma_compile.py" \
  -DDEPS_DIR="$deps" "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags"
cmake --build "$work/build" --parallel "${LUMINA_BUILD_JOBS:-6}"
# Every object file must come from fma_compile.py and have no float or double fmuladd left.
objects=0; calls=0
while IFS= read -r object; do
  objects=$((objects + 1))
  if [ ! -f "$object.ll" ] || grep -qE 'llvm\.fmuladd\.(f32|f64|v[0-9])' "$object.ll"; then
    echo "not compiled with fma_compile.py: $object" >&2; exit 1
  fi
  calls=$((calls + $(grep -cE '(call|invoke) .*@llvm\.fma\.f(32|64)\(' "$object.ll" || true)))
done < <(find "$work/build" -path "$work/build/CMakeFiles/[0-9]*" -prune -o -name '*.o' -print)
echo "fma: $calls calls in $objects object files"
[ "$objects" -gt 0 ] && [ "$calls" -gt 0 ] || { echo "fma_compile.py changed nothing" >&2; exit 1; }
hash="$(shasum -a 256 "$work/build/svg-core.wasm" | cut -d' ' -f1)"
grep -q '@SVG_CORE_WASM_SHA256@' "$work/build/svg-core.js"
sed "s/@SVG_CORE_WASM_SHA256@/$hash/" "$work/build/svg-core.js" > "$out/svg-core.js"
cp "$work/build/svg-core.wasm" "$out/"
node "$work/build/predicates.cjs"
node --stack-size=100 "$work/build/destructor_test.cjs"
node "$work/build/strtod_test.cjs"
(cd "$out" && shasum -a 256 svg-core.js svg-core.wasm)
