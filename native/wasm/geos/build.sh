#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/geos/geos.{js,wasm}. GEOS is compiled from a copy of the pinned
# submodule with patches/ applied; the submodule stays unmodified.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$(pwd -P)"
# Everything below is deleted or written inside build/, so it must not lead anywhere else.
for dir in build build/wasm build/wasm/geos build/cmake build/cmake/geos; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
. tools/env.sh
out="$root/build/wasm/geos" # only the files to publish
work="$root/build/cmake/geos"
revision=c389f532d25fe6228861d9b19339f9cb57ca4bdb # 3.14.1
[ "$(git -C third_party/geos rev-parse HEAD)" = "$revision" ] || { echo "third_party/geos is not at $revision" >&2; exit 1; }

rm -rf -- "${out:?}" "${work:?}"; mkdir -p "$out" "$work/source"
git -C third_party/geos archive "$revision" | tar -x -C "$work/source"
for patch in "$root"/native/wasm/geos/patches/*.patch; do
  patch --forward --batch -d "$work/source" -p1 < "$patch"
done
flags="-ffile-prefix-map=$root=."
emcmake cmake -G Ninja -S native/wasm/geos -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  -DGEOS_SOURCE="$work/source" "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags"
cmake --build "$work/build" --parallel "${LUMINA_BUILD_JOBS:-6}"
cp "$work"/build/geos.{js,wasm} "$out/"
(cd "$out" && shasum -a 256 geos.js geos.wasm)
