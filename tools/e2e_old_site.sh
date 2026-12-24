#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the last version before the upstream e31d78c8 import, for tests/e2e/upgrade.spec.ts.
#
#   LUMINA_OLD_WASM=<directory> tools/e2e_old_site.sh
#
# The sources are exported from the Git history to build/upgrade/src, so no checkout changes. The site is written
# to build/e2e-old-dist. LUMINA_OLD_WASM is the build/wasm directory of that version (native/wasm/build.sh in a
# checkout of it). Its files must match tests/e2e/upgrade_wasm.sha256.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$(pwd -P)"
. tools/env.sh
rev=768a468b1ac8d082dcac9919d930fa83b682bead
wasm="$(cd "${LUMINA_OLD_WASM:?set it to the build/wasm directory of the old version}" && pwd -P)"
(cd "$wasm" && shasum -a 256 --quiet -c "$root/tests/e2e/upgrade_wasm.sha256")

src="$root/build/upgrade/src"
for path in "$root/build" "$root/build/upgrade" "$src" "$root/build/e2e-old-dist"; do
  if [ -L "$path" ]; then echo "refusing to use a symbolic link: $path" >&2; exit 1; fi
done
if [ "$(cat "$src.rev" 2>/dev/null || true)" != "$rev" ]; then
  rm -rf "$src"
  mkdir -p "$src"
  git archive "$rev" -- . ':!tests/fixtures' | tar -x -C "$src"
  echo "$rev" > "$src.rev"
fi
mkdir -p "$src/build/wasm"
cp -R "$wasm/." "$src/build/wasm/"
cd "$src"
pnpm install --frozen-lockfile
pnpm --dir upstream/frontend install --frozen-lockfile
# As in tests/e2e/global-setup.ts: no refresh of the public catalogs, no test routes.
VITE_LUMINA_MATERIAL_SYNC_STARTUP_REFRESH=0 VITE_LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S=0 \
  LUMINA_E2E=0 LUMINA_OUT_DIR="$root/build/e2e-old-dist" pnpm --dir web build
