#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests the temporary directory settings and path checks of run.sh.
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
empty() { [ -z "$(ls -A "$1")" ]; }

# Two runs at the same time, in the same data directory.
mkdir "$work/outside1" "$work/outside2"
ORACLE_DATA="$id" run tools/oracle/check_temp_dir.py "$work/outside1" > "$work/run1.log" 2>&1 & first=$!
ORACLE_DATA="$id" run tools/oracle/check_temp_dir.py "$work/outside2" > "$work/run2.log" 2>&1 & second=$!
wait "$first"; rc1=$?
wait "$second"; rc2=$?
cat "$work/run1.log"
report "first run (exit $rc1)" "$rc1"
report "second run (exit $rc2)" "$rc2"; [ "$rc2" -eq 0 ] || cat "$work/run2.log"
[ "$(cat "$work"/run?.log | grep '^TEMP ' | sort -u | wc -l)" -eq 2 ]; report "parallel runs use different directories" $?

# Rejected before anything is created.
refused() { # description expected-message environment...
  local description="$1" message="$2"; shift 2
  local rc=0
  env "$@" tools/oracle/run.sh python -c 'print("STARTED")' > "$work/refused.log" 2>&1 || rc=$?
  [ "$rc" -eq 1 ] && grep -q "$message" "$work/refused.log" && ! grep -q STARTED "$work/refused.log"
  report "$description (exit $rc)" $?
}
mkdir "$work/target"
refused "ORACLE_DATA with .." "plain directory name" ORACLE_DATA="../../../$(basename "$work")/target/new"
refused "ORACLE_DATA is .." "plain directory name" ORACLE_DATA=..
refused "absolute ORACLE_DATA" "plain directory name" ORACLE_DATA="$work/target/new"
ln -s "$work/target" "build/oracle/data/$id-link"
refused "data directory is a link" "must not be a symbolic link" ORACLE_DATA="$id-link"
mkdir "build/oracle/data/$id-tmp" && ln -s "$work/target" "build/oracle/data/$id-tmp/tmp"
refused "tmp directory is a link" "must not be a symbolic link" ORACLE_DATA="$id-tmp"
for name in TMPDIR TEMP TMP OPENCV_TEMP_PATH; do
  refused "ORACLE_ENV changes $name" "must not change $name" ORACLE_DATA="$id-env" ORACLE_ENV="A=1 $name=$work/target"
done
empty "$work/target"; report "nothing was written to the rejected directory" $?
[ ! -e "build/oracle/data/$id-env" ]; report "no data directory for a rejected ORACLE_ENV" $?

# The same settings in the other modes.
ORACLE_DATA="$id-pytest" tools/oracle/run.sh pytest --version > "$work/pytest.log" 2>&1
rc=$?; [ -d "build/oracle/data/$id-pytest/tmp" ] && [ "$rc" -eq 0 ]; report "pytest mode starts (exit $rc)" $?

echo "failures: $failures (files: ${work#"$root"/})"
[ "$failures" -eq 0 ]
