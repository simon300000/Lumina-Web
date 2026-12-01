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
root="$(pwd -P)"; toolchain="$(cd "$LUMINA_TOOLCHAIN_DIR" && pwd -P)"
parent="$(cd "$(dirname "$V")" && pwd -P)" || exit 1
case "$parent/$(basename "$V")" in
  */.|*/..) echo "invalid environment path: $V" >&2; exit 1 ;;
  "$toolchain/oracle") variant="" ;;
  "$root/build/oracle") echo "build/oracle is the sandbox's output directory: $V" >&2; exit 1 ;;
  "$root/build/$(basename "$V")") variant="-$(basename "$V")" ;;
  *) echo "the environment must be .toolchain/oracle or directly inside build/: $V" >&2; exit 1 ;;
esac
V="$parent/$(basename "$V")"
[ ! -L "$V" ] || { echo "$V must not be a symbolic link" >&2; exit 1; }
[ "${1:-}" != "--force" ] || rm -rf "${V:?}"
# uv starts the base Python and builds colormath; keep its temporary files here.
mkdir -p build/oracle/setup-tmp
export TMPDIR="$root/build/oracle/setup-tmp"
uv python install --no-bin "$PYTHON"
# Read the version from the file: the environment's Python must only run in the sandbox.
grep -qxF "version_info = $PYTHON" "$V/pyvenv.cfg" 2>/dev/null || \
  uv venv --clear --managed-python --python "$PYTHON" "$V"
VIRTUAL_ENV="$V" uv pip sync --require-hashes --only-binary :all: --no-binary colormath \
  --preview-features pylock --build-constraints tools/oracle/build-constraints.txt tools/oracle/pylock.toml
name="check-env-$$-$RANDOM"
ORACLE_DATA="$name" ORACLE_VENV="$V" ORACLE_ENV="" tools/oracle/run.sh check-env
"$toolchain/py/bin/python" -I tools/oracle/install_env_json.py \
  "$root" "$toolchain" "$root/build/oracle/data/$name$variant/oracle-env.json" "$V"
