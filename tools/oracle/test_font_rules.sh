#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests font_rules.sh with mock directories in a new directory in build/, which is kept.
# The real font directories are never opened, listed, looked up or asked about.
set -uo pipefail
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
. tools/env.sh
. tools/oracle/font_rules.sh
# The build tools' Python, not the oracle environment, which must only run through run.sh.
python="$(cd "$LUMINA_TOOLCHAIN_DIR" && pwd -P)/py/bin/python"
mkdir -p build/oracle/data
base="$(mktemp -d "$root/build/font-test.XXXXXX")"
id="$(basename "$base" | tr -cd 'A-Za-z0-9')"
blocked=("$base/Library/Fonts" "$base/System/Library/Fonts" "$base/System/Library/AssetsV2" \
  "$base/Network/Library/Fonts" "$base/home/Library/Fonts")
for dir in "${blocked[0]}" "${blocked[1]}" "${blocked[2]}/com_apple_MobileAsset_Font7" "${blocked[3]}" "${blocked[4]}"; do
  mkdir -p "$dir"; echo "not a font" > "$dir/secret.ttf"
done
mkdir "$base/other"; echo "not a font" > "$base/other/control.ttf"
ln -s "$base/Library/Fonts/secret.ttf" "$base/other/link-file.ttf"
ln -s "$base/Library/Fonts" "$base/other/link-dir"
failures=0

# As in run.sh, the blocked directories are inside a directory that an earlier rule allows.
for kind in walk access; do
  for rules in without with; do
    extra=""; [ "$rules" = without ] || extra="$(font_rules "${blocked[@]}")"
    /usr/bin/env -i HOME="$base/home" PYTHONDONTWRITEBYTECODE=1 /usr/bin/sandbox-exec \
      -p "(version 1)(allow default)(deny file-write*)(deny network*)(deny file-read-data (subpath \"/Users\"))(allow file-read-data (subpath \"$base\") (subpath \"$root/tools\") (subpath \"$(dirname "$(dirname "$(dirname "$python")")")\"))$extra" \
      "$python" -I tools/oracle/check_font_rules.py "$kind" "$base" > "$base/$rules-$kind.json"; rc=$?
    echo "$rules rules, $kind: exit $rc"; [ "$rc" -eq 0 ] || failures=$((failures + 1))
  done
done

# The real run.sh profile, using only this run's HOME.
home="build/oracle/data/$id/home"
mkdir -p "$home/Library/Fonts"
echo "not a font" > "$home/Library/Fonts/secret.ttf"; echo "not a font" > "$home/control.ttf"
ORACLE_DATA="$id" tools/oracle/run.sh python tools/oracle/check_font_rules.py home > "$base/run-home.json"; rc=$?
echo "run.sh home: exit $rc"; [ "$rc" -eq 0 ] || failures=$((failures + 1))
for path in /Library/Fonts /System/Library/Fonts /System/Library/AssetsV2 /Network/Library/Fonts '"$data/home/Library/Fonts"'; do
  if grep -A2 'profile="$profile$(font_rules ' tools/oracle/run.sh | grep -qF "$path"; then echo "ok   run.sh blocks $path"
  else echo "FAIL run.sh does not block $path"; failures=$((failures + 1)); fi
done

"$python" -I - "$base" <<'PY' || failures=$((failures + 1))
import json, sys
base = sys.argv[1]
get = lambda name: json.load(open(f"{base}/{name}.json"))
bad = 0
def check(text, ok):
    global bad
    print(("ok   " if ok else "FAIL ") + text); bad += not ok
check("without the rules fontdb's search loads all 5 mock files", len(get("without-walk")["result"]) == 5)
walk = get("with-walk")
check("with the rules it loads nothing", walk["result"] == [])
check("with the rules all 5 searches are refused, and nothing else is tried",
      len(walk["log"]) == 5 and all(e["op"] == "read_dir" and e["result"] == "PermissionError errno=1" for e in walk["log"]))
before, after = get("without-access")["result"], get("with-access")["result"]
for name, r in after.items():
    if name == "control":
        check("control file and directory stay readable", all(r.values()))
    else:
        check(f"{name}: open, stat and list are refused", not any(r.values()))
readable = [n for n, r in before.items() if all(r.values())]
check("without the rules every normal path can be read, so the test can fail",
      {n for n in before if not n.startswith("/System/Volumes/Data")} <= set(readable))
print("     /System/Volumes/Data names readable without the rules:",
      sum(n.startswith("/System/Volumes/Data") for n in readable), "of 5")
home = get("run-home")["result"]
check("run.sh: HOME/Library/Fonts open, stat and list are refused", not any(home["blocked"].values()))
check("run.sh: the rest of HOME stays readable", all(home["control"].values()))
sys.exit(bool(bad))
PY
echo "failures: $failures (files: ${base#"$root"/})"
[ "$failures" -eq 0 ]
