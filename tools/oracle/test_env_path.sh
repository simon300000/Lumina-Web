#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests which environments setup.sh may delete, clear or write. Uses fake projects and new
# directories in build/, which are kept. It never installs anything and does not touch the
# shared environment, build/wasm or build/e2e.
set -uo pipefail
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
. tools/oracle/env_path.sh
mkdir -p build
base="$(mktemp -d "$root/build/env-path-test.XXXXXX")"
id="$(basename "$base" | tr -cd 'A-Za-z0-9')"
failures=0
report() { # description exit-code
  if [ "$2" -eq 0 ]; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi
}

# A fake project: $fake/build and $tc/uv-python/cpython-3.12.16-test/bin/python3.12 (not a program).
fake="$base/project"; tc="$base/toolchain"; py="$tc/uv-python/cpython-3.12.16-test/bin"
mkdir -p "$fake/build" "$py" "$base/elsewhere/bin" "$tc/uv-python/other/bin"
for file in "$py/python3.12" "$base/elsewhere/bin/python3.12" "$tc/uv-python/other/bin/python3.12"; do echo fake > "$file"; done
make_env() { # directory [home]
  mkdir -p "$1/bin"
  printf 'home = %s\nimplementation = CPython\nversion_info = 3.12.16\n' "${2:-$py}" > "$1/pyvenv.cfg"
  ln -s "${2:-$py}/python3.12" "$1/bin/python"
  echo keep > "$1/marker"
}
accepts() { local rc=0; check_env_path "$2" "$fake" "$tc" 2> "$base/message" || rc=$?; report "accepted: $1 (exit $rc)" "$rc"; }
refuses() { # description environment expected-message
  local rc=0
  check_env_path "$2" "$fake" "$tc" 2> "$base/message" || rc=$?
  [ "$rc" -eq 1 ] && grep -qF "$3" "$base/message"
  report "refused: $1 (exit $rc)" $?
}
env="$fake/build/oracle-env"

accepts "new environment" "$env-new"
[ ! -e "$env-new" ]; report "the check creates nothing" $?
make_env "$env-old"; accepts "existing environment" "$env-old"
accepts "new shared environment" "$tc/oracle"
make_env "$tc/oracle"; accepts "existing shared environment" "$tc/oracle"

for name in wasm e2e oracle setup-test-env oracle-en oracle-env; do
  make_env "$fake/build/$name"  # refused because of the name, even though it is a real environment
  refuses "name build/$name" "$fake/build/$name" "must be .toolchain/oracle or build/oracle-env-"
done
refuses "new directory build/new" "$fake/build/new" "must be .toolchain/oracle or build/oracle-env-"
for name in "" ".." "a.b" "a b"; do refuses "name oracle-env-'$name'" "$env-$name" "invalid environment name"; done
make_env "$fake/build/sub/oracle-env-x"; refuses "not directly in build/" "$fake/build/sub/oracle-env-x" "must be"
make_env "$base/elsewhere/oracle-env-x"; refuses "outside the project" "$base/elsewhere/oracle-env-x" "must be"
refuses "other toolchain directory" "$tc/oracle-env-x" "must be"

echo keep > "$env-file"; refuses "normal file" "$env-file" "is not a directory"
mkdir "$env-empty"; refuses "empty directory" "$env-empty" "no normal pyvenv.cfg"
mkdir "$env-nocfg"; echo keep > "$env-nocfg/marker"; refuses "no pyvenv.cfg" "$env-nocfg" "no normal pyvenv.cfg"
make_env "$env-cfglink"; mv "$env-cfglink/pyvenv.cfg" "$env-cfglink/real.cfg"; ln -s real.cfg "$env-cfglink/pyvenv.cfg"
refuses "pyvenv.cfg is a link" "$env-cfglink" "no normal pyvenv.cfg"
mkdir -p "$env-cfgdir/pyvenv.cfg"; refuses "pyvenv.cfg is a directory" "$env-cfgdir" "no normal pyvenv.cfg"
mkdir "$env-cfgempty"; : > "$env-cfgempty/pyvenv.cfg"; refuses "empty pyvenv.cfg" "$env-cfgempty" "exactly one home"
make_env "$env-twohomes"; echo "home = $base/elsewhere/bin" >> "$env-twohomes/pyvenv.cfg"
refuses "two homes" "$env-twohomes" "exactly one home"
make_env "$env-relative"; printf 'home = toolchain/bin\n' > "$env-relative/pyvenv.cfg"
refuses "relative home" "$env-relative" "not an absolute path"
make_env "$env-missing"; printf 'home = %s\n' "$tc/uv-python/cpython-0/bin" > "$env-missing/pyvenv.cfg"
refuses "home does not exist" "$env-missing" "home does not exist"
make_env "$env-elsewhere" "$base/elsewhere/bin"; refuses "other Python" "$env-elsewhere" "not made with the toolchain's Python"
make_env "$env-other" "$tc/uv-python/other/bin"; refuses "other directory in uv-python" "$env-other" "not made with"
make_env "$env-dots" "$py/../../../../elsewhere/bin"; refuses "home leaves the toolchain with .." "$env-dots" "not made with"
ln -s "$base/elsewhere" "$tc/uv-python/cpython-link"
make_env "$env-homelink" "$tc/uv-python/cpython-link/bin"; refuses "home leaves the toolchain through a link" "$env-homelink" "not made with"
mkdir "$env-forged"; printf 'home = %s\n' "$py" > "$env-forged/pyvenv.cfg"; echo keep > "$env-forged/marker"
refuses "copied pyvenv.cfg without bin/python" "$env-forged" "not an environment's link"
make_env "$env-binfile"; mv "$env-binfile/bin/python" "$env-binfile/bin/old"; echo fake > "$env-binfile/bin/python"
refuses "bin/python is a normal file" "$env-binfile" "not an environment's link"
make_env "$env-binother"; mv "$env-binother/bin/python" "$env-binother/bin/old"; ln -s "$base/elsewhere/bin/python3.12" "$env-binother/bin/python"
refuses "bin/python is another Python" "$env-binother" "not the Python named"
make_env "$env-bindir"; mv "$env-bindir/bin" "$env-bindir/real-bin"; ln -s real-bin "$env-bindir/bin"
refuses "bin is a link" "$env-bindir" "not an environment's link"
make_env "$env-broken"; mv "$env-broken/bin/python" "$env-broken/bin/old"; ln -s "$py/missing" "$env-broken/bin/python"
refuses "bin/python is a broken link" "$env-broken" "not the Python named"
ln -s "$env-old" "$env-link"; refuses "the environment is a link" "$env-link" "symbolic link"
ln -s "$base/none" "$env-dangling"; refuses "the environment is a broken link" "$env-dangling" "symbolic link"

shared="$base/shared"; mkdir -p "$shared/oracle" "$shared/uv-python"; echo keep > "$shared/oracle/marker"
rc=0; check_env_path "$shared/oracle" "$fake" "$shared" 2> "$base/message" || rc=$?
[ "$rc" -eq 1 ]; report "refused: a shared location that is not an environment (exit $rc)" $?

# The real setup.sh. It must stop with only the refusal message, before uv starts and before
# anything is deleted or written.
setup_refuses() { # description environment
  local arg rc before after
  for arg in "" --force; do
    before="$(cd "$root" && ls -lidR "$2" 2>&1)"
    rc=0; LUMINA_ORACLE_VENV="$2" tools/oracle/setup.sh $arg > "$base/setup.log" 2>&1 || rc=$?
    after="$(cd "$root" && ls -lidR "$2" 2>&1)"
    [ "$rc" -eq 1 ] && [ "$(wc -l < "$base/setup.log")" -eq 1 ] && [ "$before" = "$after" ]
    report "setup.sh ${arg:-without --force}: $1 (exit $rc)" $?
  done
}
real="$root/build/oracle-env-$id"
for name in wasm e2e; do
  if [ -e "build/$name" ] || [ -L "build/$name" ]; then echo "skip build/$name exists, so it is not used here"; continue; fi
  setup_refuses "build/$name" "$root/build/$name"
  [ ! -e "build/$name" ]; report "build/$name was not created" $?
done
echo keep > "$real-file"; setup_refuses "normal file" "$real-file"
mkdir "$real-empty"; setup_refuses "empty directory" "$real-empty"
mkdir "$real-nocfg"; echo keep > "$real-nocfg/marker"; setup_refuses "no pyvenv.cfg" "$real-nocfg"
make_env "$real-forged"; setup_refuses "forged environment" "$real-forged"
mkdir "$base/linked"; echo keep > "$base/linked/marker"; ln -s "$base/linked" "$real-link"; setup_refuses "link" "$real-link"
[ "$(cat "$real-file" "$real-nocfg/marker" "$real-forged/marker" "$base/linked/marker" | sort -u)" = keep ]
report "all marker files are still there" $?

echo "failures: $failures (files: ${base#"$root"/} and build/oracle-env-$id-*)"
[ "$failures" -eq 0 ]
