#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the locked Python oracle environment in $LUMINA_TOOLCHAIN_DIR/oracle.
# (LUMINA_ORACLE_VENV overrides the target, e.g. to verify a clean rebuild.) Lock covers macOS arm64 only.
# Use --force to rebuild it from scratch.
#
# Python 3.12: every pinned package has a 3.12 wheel for this platform (also true for
# 3.13 and 3.14) and upstream/README.md recommends 3.12.
set -euo pipefail
cd "$(dirname "$0")/../.."
. tools/env.sh
PYTHON=3.12.16
V="${LUMINA_ORACLE_VENV:-$LUMINA_TOOLCHAIN_DIR/oracle}"
command -v uv >/dev/null || { echo "run tools/setup-toolchain.sh first" >&2; exit 1; }
# This directory is deleted (--force) or cleared (uv venv), so it must be one of ours.
parent="$(cd "$(dirname "$V")" && pwd -P)" || exit 1
case "$parent/$(basename "$V")" in
  */.|*/..) echo "invalid environment path: $V" >&2; exit 1 ;;
  "$(cd "$LUMINA_TOOLCHAIN_DIR" && pwd -P)/oracle"|"$(pwd -P)/build/"*) ;;
  *) echo "the environment must be .toolchain/oracle or inside build/: $V" >&2; exit 1 ;;
esac
[ ! -L "$V" ] || { echo "$V must not be a symbolic link" >&2; exit 1; }
[ "${1:-}" != "--force" ] || rm -rf "${V:?}"
uv python install --no-bin "$PYTHON"
[ "$("$V/bin/python" -c 'import platform; print(platform.python_version())' 2>/dev/null || true)" = "$PYTHON" ] || \
  uv venv --clear --managed-python --python "$PYTHON" "$V"
VIRTUAL_ENV="$V" uv pip sync --require-hashes --only-binary :all: --no-binary colormath \
  --preview-features pylock --build-constraints tools/oracle/build-constraints.txt tools/oracle/pylock.toml
"$V/bin/python" -I tools/oracle/check_env.py
