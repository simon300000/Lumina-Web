#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/expat/expat.{js,wasm}.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$(pwd -P)"
# Everything below is deleted or written inside build/, so it must not lead anywhere else.
for dir in build build/wasm build/wasm/expat build/cmake build/cmake/expat; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
. tools/env.sh
out="$root/build/wasm/expat" # only the files to publish
work="$root/build/cmake/expat"
revision=a76b1174c1ea52abb639a4c69d52b630a8a106a2 # 2.9.0
[ "$(git -C third_party/expat rev-parse HEAD)" = "$revision" ] || { echo "third_party/expat is not at $revision" >&2; exit 1; }
[ -z "$(git -C third_party/expat status --porcelain)" ] || { echo "third_party/expat has local changes" >&2; exit 1; }

rm -rf -- "${out:?}" "${work:?}"; mkdir -p "$out"
emcmake cmake -G Ninja -S native/wasm/expat -B "$work" -DCMAKE_BUILD_TYPE=Release \
  "-DCMAKE_C_FLAGS=-ffile-prefix-map=$root=."
cmake --build "$work"
cp "$work"/expat.{js,wasm} "$out/"
(cd "$out" && shasum -a 256 expat.js expat.wasm)
