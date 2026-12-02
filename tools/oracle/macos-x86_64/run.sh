#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs svg_core_reference.py with the official macOS x86_64 wheel (80-bit long double).
#
#   tools/oracle/macos-x86_64/run.sh OUT_DIR [NAME=]CASES.json.gz ...
#
# On Apple silicon this uses Rosetta 2, which must already be installed. The results are labelled
# "x86_64 macOS (Rosetta 2)": they do not represent Intel hardware, Linux, Windows, or speed.
# The environment is separate from the shared arm64 one.
set -euo pipefail
caller="$PWD"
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
{ readlink -f "$python"; find "$env/lib" -name '*.so' -o -name '*.dylib'; } | while read -r file; do
  lipo -archs "$file" | grep -qx x86_64 || { echo "not x86_64 only: $file" >&2; exit 1; }
done
work="$root/build/oracle-macos-x86_64"; mkdir -p "$work"
# The wheel uses the default x86_64 ABI of Apple Clang, so compile a check with Release options.
printf '#include <cfloat>\n#include <cstdio>\nint main(){std::printf("LDBL_MANT_DIG=%%d sizeof=%%zu\\n",LDBL_MANT_DIG,sizeof(long double));}\n' > "$work/ldbl.cpp"
clang++ -arch x86_64 -std=c++17 -O3 -DNDEBUG "$work/ldbl.cpp" -o "$work/ldbl"
"$work/ldbl"
cd "$caller"
arch -x86_64 "$python" -I "$root/tools/oracle/svg_core_reference.py" "$@"
