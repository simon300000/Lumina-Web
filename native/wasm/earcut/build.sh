#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/earcut/earcut.{js,wasm}.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$(pwd -P)"
# Everything below is deleted or written inside build/, so it must not lead anywhere else.
for dir in build build/wasm build/wasm/earcut build/cmake build/cmake/earcut; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
. tools/env.sh
out="$root/build/wasm/earcut" # only the files to publish
work="$root/build/cmake/earcut"
revision=c68c8835ccff2b7532d31d8fa8dfcf398f629498 # 3.2.3
[ "$(git -C third_party/earcut.hpp rev-parse HEAD)" = "$revision" ] || { echo "third_party/earcut.hpp is not at $revision" >&2; exit 1; }

rm -rf -- "${out:?}" "${work:?}"; mkdir -p "$out"
emcmake cmake -G Ninja -S native/wasm/earcut -B "$work" -DCMAKE_BUILD_TYPE=Release \
  "-DCMAKE_CXX_FLAGS=-ffile-prefix-map=$root=."
cmake --build "$work"
cp "$work"/earcut.{js,wasm} "$out/"
(cd "$out" && shasum -a 256 earcut.js earcut.wasm)
