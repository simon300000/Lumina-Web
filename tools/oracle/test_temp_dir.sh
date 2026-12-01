#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests the temporary directory settings of run.sh in normal use.
# Only uses new directories in build/. They stay there: nothing is deleted.
set -uo pipefail
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
mkdir -p build/oracle/data
work="$(mktemp -d "$root/build/temp-dir-test.XXXXXX")"
id="$(basename "$work" | tr -cd 'A-Za-z0-9')"
failures=0
report() { # description exit-code
  if [ "$2" -eq 0 ]; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi
}
run() { tools/oracle/run.sh python "$@"; }

# Two runs at the same time, in the same data directory.
ORACLE_DATA="$id" run tools/oracle/check_temp_dir.py > "$work/run1.log" 2>&1 & first=$!
ORACLE_DATA="$id" run tools/oracle/check_temp_dir.py > "$work/run2.log" 2>&1 & second=$!
wait "$first"; rc1=$?
wait "$second"; rc2=$?
cat "$work/run1.log"
report "first run (exit $rc1)" "$rc1"
report "second run (exit $rc2)" "$rc2"; [ "$rc2" -eq 0 ] || cat "$work/run2.log"
[ "$(cat "$work"/run?.log | grep '^TEMP ' | sort -u | wc -l)" -eq 2 ]; report "parallel runs use different directories" $?

# The same settings in the other modes.
ORACLE_DATA="$id-pytest" tools/oracle/run.sh pytest --version > "$work/pytest.log" 2>&1
rc=$?; [ -d "build/oracle/data/$id-pytest/tmp" ] && [ "$rc" -eq 0 ]; report "pytest mode starts (exit $rc)" $?

echo "failures: $failures (files: ${work#"$root"/})"
[ "$failures" -eq 0 ]
