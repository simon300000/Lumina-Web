#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds every WebAssembly module into build/wasm/. Requires tools/env.sh and the submodules.
set -euo pipefail
cd "$(dirname "$0")/../.."
for script in native/wasm/*/build.sh; do
  echo "== $script"
  "$script"
done
