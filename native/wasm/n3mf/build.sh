#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/n3mf/n3mf.{js,wasm} from a patched copy of the pinned submodule. The
# submodule stays unmodified.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$PWD"; . tools/env.sh; . native/wasm/common/fetch.sh
out="$root/build/wasm/n3mf" # only the files to publish
work="$root/build/cmake/n3mf"; deps="$work/deps"

rm -rf "$out" "$work"; mkdir -p "$out" "$deps"
copy_submodule neroued_3mf 656f87c55caf742cef2e958a7fc5199cdba2c6f0 "$deps/neroued_3mf" # 0.4.2
apply_patches "$root/native/wasm/n3mf/patches" "$deps/neroued_3mf"
fetch_source https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz \
  9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23 zlib-1.3.1.tar.gz "$deps/zlib"

flags="-ffile-prefix-map=$root=."
emcmake cmake -G Ninja -S native/wasm/n3mf -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  -DDEPS_DIR="$deps" "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags"
cmake --build "$work/build" --parallel "${LUMINA_BUILD_JOBS:-6}"
cp "$work"/build/n3mf.{js,wasm} "$out/"
(cd "$out" && shasum -a 256 n3mf.js n3mf.wasm && ls -l)
