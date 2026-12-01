#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/fatcat/{fatcat.js,fatcat.wasm,fatcat-data.bin} from a patched copy of the
# pinned submodule. The submodule stays unmodified.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$PWD"; . tools/env.sh; . native/wasm/common/fetch.sh
out="$root/build/wasm/fatcat" # only the files to publish
work="$root/build/cmake/fatcat"; deps="$work/deps"

rm -rf "$out" "$work"; mkdir -p "$out" "$deps"
copy_submodule fatcat-metadata 08cf5302a73326df0748c15ae265127a4d295798 "$deps/fatcat-metadata" # 0.1.11
apply_patches "$root/native/wasm/fatcat/patches" "$deps/fatcat-metadata"
# The same archives and hashes as in fatcat's CMakeLists.txt.
fetch_source https://codeload.github.com/nlohmann/json/tar.gz/refs/tags/v3.12.0 \
  4b92eb0c06d10683f7447ce9406cb97cd4b453be18d7279320f7b2f025c10187 nlohmann-json-3.12.0.tar.gz "$deps/nlohmann_json"
fetch_source https://github.com/leethomason/tinyxml2/archive/refs/tags/10.0.0.tar.gz \
  3bdf15128ba16686e69bce256cc468e76c7b94ff2c7f391cc5ec09e40bff3839 tinyxml2-10.0.0.tar.gz "$deps/tinyxml2"

data_sha256="$(python3 native/wasm/fatcat/pack_data.py \
  "$deps/fatcat-metadata/compatibility/current-src" "$out/fatcat-data.bin")"
emcmake cmake -G Ninja -S native/wasm/fatcat -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  -DDEPS_DIR="$deps" -DFATCAT_DATA_SHA256="$data_sha256" "-DCMAKE_CXX_FLAGS=-ffile-prefix-map=$root=."
cmake --build "$work/build" --parallel "${LUMINA_BUILD_JOBS:-6}"
cp "$work"/build/fatcat.{js,wasm} "$out/"
(cd "$out" && shasum -a 256 fatcat.js fatcat.wasm fatcat-data.bin && ls -l)
