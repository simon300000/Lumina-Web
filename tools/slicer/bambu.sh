#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the Bambu Studio command line away from the user's files, settings and services.
#
#   tools/slicer/bambu.sh check   check the sandbox with bash; does not start Bambu Studio
#   tools/slicer/bambu.sh help    run `check`, then `BambuStudio --datadir <fixed> --help`, once only
#
# There are no other arguments, and all paths are fixed. The process starts in an empty environment
# with its own home and data directories. Under sandbox-exec (macOS) it can write only below
# build/bambu/work. It cannot use the network, look up any Mach service, open IOKit devices, fork,
# start any program except the fixed one, or inspect other processes. It cannot read /Users (except
# the work directory), temporary folders, other volumes, or the preferences and application support
# in /Library. Everything is saved in build/bambu/.
set -euo pipefail
[ $# -eq 1 ] || { sed -n '5,6s/^# \{0,1\}//p' "$0" >&2; exit 2; }
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
program=/Applications/BambuStudio.app/Contents/MacOS/BambuStudio
base="$root/build/bambu" work="$root/build/bambu/work" denied="$root/build/bambu/denied"

for dir in build build/bambu build/bambu/work build/bambu/work/check build/bambu/work/home \
  build/bambu/work/data build/bambu/work/tmp build/bambu/denied; do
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
  cd "$work"
  ulimit -c 0
  exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 TZ=UTC \
    HOME="$work/home" CFFIXED_USER_HOME="$work/home" TMPDIR="$work/tmp" XDG_CONFIG_HOME="$work/home" \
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

help() {
  local record="$base/help" pid status=0 waited=0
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

  # Not `sandboxed`: its extra shell would have the process ID instead of the program.
  enter_sandbox "$program" --datadir "$work/data" --help \
    > "$record/stdout.txt" 2> "$record/stderr.txt" < /dev/null &
  pid=$!
  while kill -0 "$pid" 2> /dev/null && [ "$waited" -lt 60 ]; do sleep 1; waited=$((waited + 1)); done
  if kill -0 "$pid" 2> /dev/null; then
    echo "stopped after $waited seconds" > "$record/timeout.txt"
    kill -KILL "$pid"
  fi
  wait "$pid" || status=$?
  echo "$status" > "$record/status.txt"
  list_work > "$record/files.after.txt"
  diff "$record/files.before.txt" "$record/files.after.txt" > "$record/files.diff.txt" || true
  echo "exit status $status; see $record"
}

case "$1" in
  check) check ;;
  help) help ;;
  *) sed -n '5,6s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
