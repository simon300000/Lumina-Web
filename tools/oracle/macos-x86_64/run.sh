#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs svg_core_reference.py with the official macOS x86_64 wheel (80-bit long double), inside the
# oracle sandbox.
#
#   tools/oracle/macos-x86_64/run.sh NAME=CASES.json.gz ...      (absolute paths for CASES)
#
# Results go to build/oracle/data/python-oracle-macos-x86_64/NAME. On Apple silicon this uses
# Rosetta 2, which must already be installed. The results are labelled "x86_64 macOS (Rosetta 2)":
# they do not represent Intel hardware, Linux, Windows, or speed. The environment is separate from
# the shared arm64 one.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$PWD"; . tools/env.sh
env="$LUMINA_TOOLCHAIN_DIR/oracle-macos-x86_64"; python="$env/bin/python"
interpreter=cpython-3.12.16-macos-x86_64-none
if [ ! -f "$env/ok" ]; then
  uv python install "$interpreter" --no-bin
  uv venv --clear --managed-python --python "$interpreter" "$env"
  VIRTUAL_ENV="$env" uv pip sync --require-hashes --only-binary :all: \
    --python-platform x86_64-apple-darwin tools/oracle/macos-x86_64/requirements.txt
  touch "$env/ok"
fi
# Every executable and library must be x86_64.
{ readlink -f "$python"; find "$env/lib" \( -name '*.so' -o -name '*.dylib' \); } | while read -r file; do
  lipo -archs "$file" | grep -qx 'x86_64 *' || { echo "not x86_64 only: $file" >&2; exit 1; }
done
ORACLE_VENV="$env" tools/oracle/run.sh python tools/oracle/svg_core_reference.py \
  "$root/build/oracle/data/python-oracle-macos-x86_64" "$@"
