#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Compiles musl's math functions, from the pinned Emscripten, for evaluate.test.ts. Only writes new files to
# build/svgelements-math/ and deletes nothing. Not part of the site.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
root="$(pwd -P)"
for dir in build build/svgelements-math; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
. tools/env.sh
out="$root/build/svgelements-math"
mkdir -p "$out"
export TMPDIR="$out"
exports=""
source="#include <math.h>"
for name in sin cos tan asin acos atan; do
  source="$source
double m_$name(double x) { return $name(x); }"
  exports="$exports,_m_$name"
done
source="$source
double m_atan2(double y, double x) { return atan2(y, x); }"
printf '%s\n' "$source" | emcc -x c - -O2 -fno-builtin --no-entry -sSTANDALONE_WASM \
  "-sEXPORTED_FUNCTIONS=${exports#,},_m_atan2" -o "$out/musl.wasm"
