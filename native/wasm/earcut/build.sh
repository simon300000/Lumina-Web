#!/usr/bin/env bash
# Builds native/wasm/earcut into build/wasm/earcut (earcut.mjs + earcut.wasm).
set -euo pipefail
cd "$(dirname "$0")/../../.."
. tools/env.sh
emcmake cmake -G Ninja -S native/wasm/earcut -B build/wasm/earcut -DCMAKE_BUILD_TYPE=Release
cmake --build build/wasm/earcut --parallel "${LUMINA_BUILD_JOBS:-6}"
