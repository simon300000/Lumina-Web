#!/usr/bin/env bash
# Builds native/wasm/geos into build/wasm/geos (geos.mjs + geos.wasm).
set -euo pipefail
cd "$(dirname "$0")/../../.."
. tools/env.sh
emcmake cmake -G Ninja -S native/wasm/geos -B build/wasm/geos -DCMAKE_BUILD_TYPE=Release
cmake --build build/wasm/geos --parallel "${LUMINA_BUILD_JOBS:-6}"
