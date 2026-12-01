#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the upstream tests one file per process and summarises build/oracle/results/pytest/*.xml.
#
# One process for the whole suite aborts on macOS: the neroued_3mf and neroued_vectorizer wheels
# each bundle an OpenMP runtime, and using both in one process ends with "OMP: Error #15".
# This is the wheels' behaviour (it also happens outside the sandbox). KMP_DUPLICATE_LIB_OK is
# not set, because it can silently change results.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
out="$root/build/oracle/results/pytest"
for path in "$root/build" "$root/build/oracle" "$root/build/oracle/results" "$out"; do
  [ ! -L "$path" ] || { echo "$path must not be a symbolic link" >&2; exit 1; }
done
rm -rf "${out:?}"; mkdir -p "$out"
tools/oracle/run.sh pytest --version >/dev/null
for file in build/oracle/upstream-tests/tests/test_*.py; do
  name="$(basename "$file" .py)"
  rc=0
  tools/oracle/run.sh pytest -q -rs --junitxml="$out/$name.xml" "tests/$name.py" > "$out/$name.log" 2>&1 || rc=$?
  echo "$name $rc" >> "$out/exit-codes.txt"
done
. tools/env.sh
python - "$out" <<'PY'
import collections, pathlib, sys
import xml.etree.ElementTree as ET
out = pathlib.Path(sys.argv[1])
total, bad, skips = collections.Counter(), [], collections.Counter()
codes = dict(line.split() for line in (out / "exit-codes.txt").read_text().splitlines())
for name, rc in codes.items():
    xml = out / f"{name}.xml"
    if not xml.exists():
        bad.append(f"NO RESULT {name} (exit {rc})")
        continue
    if rc not in ("0", "1", "5"):
        bad.append(f"EXIT {rc} {name}")
    for case in ET.parse(xml).iter("testcase"):
        kinds = {child.tag for child in case} & {"failure", "error", "skipped"}
        kind = next(iter(sorted(kinds)), "passed")
        total[kind] += 1
        if kind in ("failure", "error"):
            message = (case.find(kind).get("message") or "").splitlines()[:1]
            bad.append(f"{kind} {name}::{case.get('name')}: {' '.join(message)[:200]}")
        elif kind == "skipped":
            skips[(case.find(kind).get("message") or "")[:160]] += 1
print(f"files: {len(codes)}", dict(total))
print("\n".join(bad))
for reason, count in skips.most_common():
    print(f"skipped x{count}: {reason}")
PY
