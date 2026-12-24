#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the Bambu Studio command line away from the user's files, settings and services.
#
#   tools/slicer/bambu.sh check   check the sandbox with bash; does not start Bambu Studio
#   tools/slicer/bambu.sh help    run `check`, then `BambuStudio --datadir <fixed> --help`, once only
#   tools/slicer/bambu.sh slice-original | slice-web     slice build/bambu/input/<name>.3mf, once only
#   tools/slicer/bambu.sh reopen-original | reopen-web   open and save the result of slice, once only
#   tools/slicer/bambu.sh slice-p8-<name>   slice one file listed in tools/slicer/p8_samples.sha256, once only
#   tools/slicer/bambu.sh slice-s2-<name>   slice one file listed in tools/slicer/slice2_samples.sha256, once only
#
# The input is the generated model of tools/oracle/gen_slicing_input.py, and the results are checked by
# web/test/slicing_result.test.ts. Each run has new, empty directories, which are kept.
# There are no other arguments, and all paths are fixed. The process starts in an empty environment
# with its own home and data directories. Under sandbox-exec (macOS) it can write only below
# build/bambu/work. It cannot use the network, look up any Mach service, open IOKit devices, fork,
# start any program except the fixed one, or inspect other processes. It cannot read /Users (except
# the work directory), temporary folders, other volumes, or the preferences and application support
# in /Library. Everything is saved in build/bambu/.
set -euo pipefail
[ $# -eq 1 ] || { sed -n '5,10s/^# \{0,1\}//p' "$0" >&2; exit 2; }
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
program=/Applications/BambuStudio.app/Contents/MacOS/BambuStudio
program_sha256=59780ff88b955a2aa05cc623f3d9a90a802943934f5324ffe932f9f55ffe9fc0 # 02.09.02.62
base="$root/build/bambu" work="$root/build/bambu/work" denied="$root/build/bambu/denied"
place="$work" # contains home, data and tmp, and is the current directory

for dir in build build/bambu build/bambu/input build/bambu/runs build/bambu/work build/bambu/work/runs \
  build/bambu/work/check build/bambu/work/home build/bambu/work/data build/bambu/work/tmp build/bambu/denied; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
mkdir -p "$work/check" "$work/home" "$work/data" "$work/tmp" "$denied"

# Programs need the names of the parent directories to resolve paths, but not their contents.
parents=""
dir="$work"
while [ "$dir" != / ]; do dir="$(dirname "$dir")"; parents="$parents (literal \"$dir\")"; done

# The rules for `check` and `help` are the same, except for the one program that may start.
# /System/Volumes/Data is another path to the same files.
profile() { # program
  echo "(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath \"$work\") (literal \"/dev/null\"))
(deny file-read*
  (subpath \"/Users\") (subpath \"/Volumes\")
  (subpath \"/private/tmp\") (subpath \"/private/var/tmp\") (subpath \"/private/var/folders\")
  (subpath \"/Library/Preferences\") (subpath \"/Library/Application Support\")
  (subpath \"/System/Volumes/Data/Users\") (subpath \"/System/Volumes/Data/Volumes\")
  (subpath \"/System/Volumes/Data/private/tmp\") (subpath \"/System/Volumes/Data/private/var/tmp\")
  (subpath \"/System/Volumes/Data/private/var/folders\")
  (subpath \"/System/Volumes/Data/Library/Preferences\")
  (subpath \"/System/Volumes/Data/Library/Application Support\"))
(allow file-read-metadata$parents)
(allow file-read* (subpath \"$work\"))
(deny network*)
(deny mach-lookup)
(deny mach-register)
(deny mach-priv*)
(deny iokit*)
(deny ipc-posix*)
(deny ipc-sysv*)
(deny appleevent-send)
(deny user-preference*)
(deny signal)
(allow signal (target self))
(deny process-info*)
(allow process-info* (target self))
(deny process-fork)
(deny process-exec*)
(allow process-exec* (literal \"$1\"))"
}

# Replaces the current shell. env and sandbox-exec also use exec, so the process ID stays the same.
enter_sandbox() { # program arguments...
  local rules
  rules="$(profile "$1")"
  cd "$place"
  ulimit -c 0
  exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 TZ=UTC \
    HOME="$place/home" CFFIXED_USER_HOME="$place/home" TMPDIR="$place/tmp" XDG_CONFIG_HOME="$place/home" \
    /usr/bin/sandbox-exec -p "$rules" "$@"
}

sandboxed() { (enter_sandbox "$@"); }

fail() { echo "sandbox check failed: $1" >&2; exit 1; }

# A refused action must fail with "Operation not permitted", so that another error does not count.
refused() { # description script [argument]
  local log="$base/check.refused.txt"
  if sandboxed /bin/bash -c "$2" _ "${3:-}" 2> "$log"; then fail "$1 was not refused"; fi
  grep -q "Operation not permitted" "$log" || fail "$1 failed for another reason: $(head -1 "$log")"
  echo "refused: $1"
}

# Uses only files that this script creates in build/bambu, and one closed port of this computer.
check() {
  local secret="$denied/secret.txt" new="$denied/new.txt" alias="/System/Volumes/Data$denied/secret.txt"
  echo secret > "$secret"
  [ ! -e "$new" ] || fail "unexpected file: $new"
  [ "$(cat "$alias")" = secret ] || fail "the second path to the same file does not work outside the sandbox"

  sandboxed /bin/bash -c ':' 2> "$base/check.start.txt" || fail "cannot start; see $base/check.start.txt"
  echo "accepted: the rules, and starting the allowed program"
  sandboxed /bin/bash -c 'echo ok > check/file.txt && read -r line < check/file.txt && [ "$line" = ok ]' \
    || fail "the work directory cannot be used"
  echo "allowed: reading and writing the work directory"

  # shellcheck disable=SC2016
  refused "writing another directory" 'echo bad > "$1"' "$new"
  [ ! -e "$new" ] || fail "the file outside the work directory exists"
  # shellcheck disable=SC2016
  refused "reading another directory" 'read -r line < "$1"' "$secret"
  # shellcheck disable=SC2016
  refused "reading another directory through /System/Volumes/Data" 'read -r line < "$1"' "$alias"
  # shellcheck disable=SC2016
  if sandboxed /bin/bash -c '[ -e "$1" ]' _ "$secret"; then fail "looking up another file was not refused"; fi
  # shellcheck disable=SC2016
  if sandboxed /bin/bash -c 'for f in "$1"/*; do [ "$f" != "$1/secret.txt" ] || exit 0; done; exit 1' _ "$denied"; then
    fail "listing another directory was not refused"
  fi
  echo "refused: looking up and listing another directory"
  refused "connecting to port 9 of this computer" 'exec 3<>/dev/tcp/127.0.0.1/9'
  refused "starting a child process" '(:) & wait'
  refused "starting another program" 'exec /usr/bin/true'

  echo "not tested, only written in the rules: Mach services, IOKit, Apple events, preferences, shared memory,"
  echo "  signals to and information about other processes, /Library, temporary folders and other volumes"
  echo "rules for bash:        $(profile /bin/bash | shasum -a 256 | cut -d' ' -f1)"
  echo "rules for BambuStudio: $(profile "$program" | shasum -a 256 | cut -d' ' -f1)"
  if [ "$(profile /bin/bash | grep -v '^(allow process-exec')" != "$(profile "$program" | grep -v '^(allow process-exec')" ]; then
    fail "the two rule sets differ in more than the program"
  fi
  if profile "$program" | grep '^(allow' | grep -v -e default -e file-write -e file-read -e signal -e process-info \
    -e process-exec; then fail "unexpected allow rule"; fi
  echo "sandbox check passed"
}

list_work() { (cd "$work" && find . -type f -o -type l | LC_ALL=C sort); }

# Runs the program and saves its output and exit status. Stops it after the given number of seconds.
run_program() { # record seconds arguments...
  local record="$1" seconds="$2" pid status=0 waited=0
  shift 2
  # Not `sandboxed`: its extra shell would have the process ID instead of the program.
  enter_sandbox "$program" "$@" > "$record/stdout.txt" 2> "$record/stderr.txt" < /dev/null &
  pid=$!
  while kill -0 "$pid" 2> /dev/null && [ "$waited" -lt "$seconds" ]; do sleep 1; waited=$((waited + 1)); done
  if kill -0 "$pid" 2> /dev/null; then
    echo "stopped after $waited seconds" > "$record/timeout.txt"
    kill -KILL "$pid"
  fi
  wait "$pid" || status=$?
  echo "$status" > "$record/status.txt"
}

# The hash of every file below work, except in the directory of this run.
hash_other_files() { # run
  (cd "$work" && find . -path "./runs/$1" -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256)
}

stop() { echo "$1" | tee -a "$record/problems.txt" >&2; exit 1; }

model_run() { # slice|reopen original|web|p8-<name>|s2-<name>
  local name="$1-$2" input output seconds=300
  record="$base/runs/$name" place="$work/runs/$name"
  if [ "$1" = slice ]; then input="$base/input/$2.3mf" output=sliced.3mf
  else input="$work/runs/slice-$2/output/sliced.3mf" output=reopened.3mf; fi

  if [ -e "$record" ] || [ -L "$record" ] || [ -e "$place" ] || [ -L "$place" ]; then
    echo "already run; see $record" >&2; exit 1
  fi
  if [ ! -f "$input" ] || [ -L "$input" ]; then echo "missing input: $input" >&2; exit 1; fi
  if [ "$1" = reopen ]; then
    local sliced="$base/runs/slice-$2"
    if [ -e "$sliced/problems.txt" ] || [ "$(cat "$sliced/status.txt")" != 0 ] ||
      ! grep -qx "$(shasum -a 256 < "$input" | cut -d' ' -f1)  ./output/sliced.3mf" "$sliced/output.txt"; then
      echo "the slicing run was not successful, or its result changed" >&2; exit 1
    fi
  fi
  # The P8 and round 2 samples have fixed contents too. The computer can be very busy, so they get more time.
  # `repeat` is p8-double-coating-0.14 again, to see whether the slicer gives the same G-code each time.
  if [[ "$2" = p8-* || "$2" = s2-* ]]; then
    local list=p8_samples
    [[ "$2" = p8-* ]] || list=slice2_samples
    seconds=3000
    if ! grep -qxF "$(shasum -a 256 < "$input" | cut -d' ' -f1)  $2.3mf" "$root/tools/slicer/$list.sha256"; then
      echo "this is not the listed sample: $input" >&2; exit 1
    fi
  fi
  if [ -n "$(git status --porcelain)" ]; then echo "there are changes that are not committed" >&2; exit 1; fi
  if [ ! -f "$program" ] || [ -L "$program" ] ||
    [ "$(shasum -a 256 < "$program" | cut -d' ' -f1)" != "$program_sha256" ]; then
    echo "this is not the checked version of Bambu Studio" >&2; exit 1
  fi
  mkdir -p "$base/runs" "$work/runs"
  mkdir "$record"

  # The checks use the fixed directories of `check`, with the same rules.
  place="$work"
  check > "$record/check.txt" # ends the script if anything is wrong
  place="$work/runs/$name"
  profile "$program" > "$record/rules.sb"
  cmp "$record/rules.sb" "$base/help/rules.sb" || stop "the rules are not those of help"

  mkdir "$place" "$place/home" "$place/data" "$place/tmp" "$place/output"
  cp "$input" "$place/input.3mf"
  cmp "$input" "$place/input.3mf" || stop "the input was not copied correctly"
  local arguments=(--datadir "$place/data" --debug 2)
  [ "$1" = reopen ] || arguments+=(--slice 0)
  arguments+=(--outputdir "$place/output" --export-3mf "$output" "$place/input.3mf")
  {
    echo "commit $(git rev-parse HEAD)"
    shasum -a 256 "$program" "$record/rules.sb" "$root/tools/slicer/bambu.sh" "$input"
    printf 'argument: %s\n' "${arguments[@]}"
  } > "$record/input.txt"
  hash_other_files "$name" > "$record/other.before.txt"

  run_program "$record" "$seconds" "${arguments[@]}"

  hash_other_files "$name" > "$record/other.after.txt"
  (cd "$place" && find . ! -type d -print0 | LC_ALL=C sort -z | xargs -0 ls -ld) > "$record/files.txt"
  (cd "$place" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256) > "$record/output.txt"
  cmp "$record/other.before.txt" "$record/other.after.txt" || stop "files outside the directory of this run changed"
  [ -z "$(find "$place" ! -type f ! -type d)" ] || stop "there are links or special files"
  [ -z "$(ls -A "$place/home")" ] || stop "there are files in the home directory"
  cmp "$input" "$place/input.3mf" || stop "the input changed"
  [ ! -e "$record/timeout.txt" ] || stop "timeout"
  [ "$(cat "$record/status.txt")" = 0 ] || stop "exit status $(cat "$record/status.txt")"
  [ -s "$place/output/$output" ] || stop "$output was not written"
  [ -s "$place/output/result.json" ] || stop "result.json was not written"
  echo "finished; see $record"
}

help() {
  local record="$base/help"
  [ ! -e "$record" ] || { echo "already run; see $record" >&2; exit 1; }
  [ -x "$program" ] && [ ! -L "$program" ] || { echo "Bambu Studio is not installed" >&2; exit 1; }
  for dir in home data tmp; do
    [ -z "$(ls -A "$work/$dir")" ] || { echo "not empty: $work/$dir" >&2; exit 1; }
  done
  mkdir "$record"
  check > "$record/check.txt"
  profile "$program" > "$record/rules.sb"
  (shasum -a 256 "$record/rules.sb" "$program" "$root/tools/slicer/bambu.sh"
    echo "arguments: --datadir $work/data --help") > "$record/input.txt"
  list_work > "$record/files.before.txt"

  run_program "$record" 60 --datadir "$work/data" --help
  list_work > "$record/files.after.txt"
  diff "$record/files.before.txt" "$record/files.after.txt" > "$record/files.diff.txt" || true
  echo "exit status $(cat "$record/status.txt"); see $record"
}

case "$1" in
  check) check ;;
  help) help ;;
  slice-original | slice-web | reopen-original | reopen-web) model_run "${1%-*}" "${1#*-}" ;;
  slice-p8-down | slice-p8-up | slice-p8-double | \
    slice-p8-down-coating-0.14 | slice-p8-up-coating-0.14 | slice-p8-double-coating-0.14 | \
    slice-p8-down-coating-0.2 | slice-p8-up-coating-0.2 | slice-p8-double-coating-0.2 | \
    slice-p8-down-separate-model | slice-p8-down-separate-backing | \
    slice-p8-up-separate-model | slice-p8-up-separate-backing | \
    slice-p8-original-double-coating-0.14 | \
    slice-p8-repeat-1 | slice-p8-repeat-2 | slice-p8-repeat-3 | \
    slice-s2-photo-down | slice-s2-photo-up | slice-s2-photo-double | slice-s2-photo-relief | \
    slice-s2-p3c | slice-s2-h3c | slice-s2-p3c-mixed | slice-s2-h3c-mixed | \
    slice-s2-p3c-mixed-on | slice-s2-h3c-mixed-on | \
    slice-s2-cloisonne-palette | slice-s2-cloisonne-structural | slice-s2-cloisonne-custom | \
    slice-s2-cloisonne-empty | slice-s2-cloisonne-coating) model_run slice "${1#slice-}" ;;
  *) sed -n '5,10s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
