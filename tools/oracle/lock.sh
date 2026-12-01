#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Regenerates pylock.toml (hash-locked). Only needed when a pin changes.
set -euo pipefail
cd "$(dirname "$0")/../.."
. tools/env.sh
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
# uv does not parse pip's comma separated --only-binary line; --only-binary :all: below is stricter.
cat tools/oracle/requirements.in > "$tmp/all.in"
grep -hEv '^(--only-binary|-r )' upstream/requirements.txt upstream/requirements-dev.txt \
  upstream/core/requirements-glb-v2.txt >> "$tmp/all.in"
# colormath (pure Python) only has an sdist; build-constraints.txt pins its build backend.
uv pip compile --quiet --no-header --no-annotate --format pylock.toml --only-binary :all: --no-binary colormath \
  --python-version 3.12 "$@" "$tmp/all.in" -o tools/oracle/pylock.toml
