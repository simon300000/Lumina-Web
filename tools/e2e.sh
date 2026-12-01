#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the browser tests. Playwright, the test build and all browsers use folders below build/e2e/, so
# that they cannot read or change the user's browser data. Arguments are passed to `playwright test`.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$(pwd -P)"
. tools/env.sh
pnpm install:frontend
for dir in build build/e2e build/e2e/home build/e2e/tmp; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
mkdir -p "$root/build/e2e/home" "$root/build/e2e/tmp"
export HOME="$root/build/e2e/home" CFFIXED_USER_HOME="$root/build/e2e/home"
export TMPDIR="$root/build/e2e/tmp" TMP="$root/build/e2e/tmp" TEMP="$root/build/e2e/tmp"
exec node_modules/.bin/playwright test "$@"
