#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the locked Python oracle environment in $LUMINA_TOOLCHAIN_DIR/$ORACLE_ENV_NAME (see env_path.sh).
# (LUMINA_ORACLE_VENV=build/oracle-env-<name> uses another directory, e.g. to verify a clean rebuild.) Lock covers macOS arm64 only.
# Use --force to rebuild it from scratch.
#
# Python 3.12: every pinned package has a 3.12 wheel for this platform (also true for
# 3.13 and 3.14) and upstream/README.md recommends 3.12.
set -euo pipefail
cd "$(dirname "$0")/../.."
. tools/env.sh
. tools/oracle/env_path.sh
PYTHON=3.12.16
V="${LUMINA_ORACLE_VENV:-$LUMINA_TOOLCHAIN_DIR/$ORACLE_ENV_NAME}"
command -v uv >/dev/null || { echo "run tools/setup-toolchain.sh first" >&2; exit 1; }
# This directory is deleted (--force), cleared (uv venv) or written, so check it before anything
# else: it must be new, or an environment made by this script.
root="$(pwd -P)"; toolchain="$(cd "$LUMINA_TOOLCHAIN_DIR" && pwd -P)"
parent="$(cd "$(dirname "$V")" && pwd -P)" || exit 1
V="$parent/$(basename "$V")"
check_env_path "$V" "$root" "$toolchain" || exit 1
variant=""; [ "$V" = "$toolchain/$ORACLE_ENV_NAME" ] || variant="-$(basename "$V")"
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
