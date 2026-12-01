#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the Bambu Studio command line on generated models, away from the user's settings.
#
#   tools/slicer/bambu.sh check              prove that the sandbox works (does not start Bambu Studio)
#   tools/slicer/bambu.sh run [arguments]    run Bambu Studio in build/slicer/work (relative paths)
#
# `run` always repeats `check` first. The process starts in an empty environment with its own
# home and data directories. Under sandbox-exec (macOS) it can write only below
# build/slicer/work, has no network, cannot read or look up anything else below /Users or the
# shared temporary folders, cannot start other programs, and cannot reach the services that
# hold the user's preferences, keychain, clipboard or windows.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
app=/Applications/BambuStudio.app
program="$app/Contents/MacOS/BambuStudio"
base="$root/build/slicer" work="$root/build/slicer/work"

for dir in build build/slicer build/slicer/work build/slicer/denied; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
mkdir -p "$work"/{home,data,tmp} "$base/denied"

# Programs need the names of the parent directories to resolve paths, but not their contents.
parents=""
dir="$work"
while [ "$dir" != / ]; do dir="$(dirname "$dir")"; parents="$parents (literal \"$dir\")"; done

profile="(version 1)(allow default)
(deny file-write*)
(allow file-write* (subpath \"$work\") (literal \"/dev/null\") (literal \"/dev/dtracehelper\"))
(deny file-read* (subpath \"/Users\") (subpath \"/private/tmp\") (subpath \"/private/var/tmp\")
  (subpath \"/private/var/folders\") (subpath \"/Volumes\"))
(allow file-read-metadata $parents)
(allow file-read* (subpath \"$work\"))
(deny network*)
(deny process-fork)
(deny appleevent-send)
(deny signal)
(allow signal (target self))
(deny mach-lookup
  (global-name-regex #\"^com\\.apple\\.(cfprefsd|securityd|SecurityServer|trustd|pasteboard|tccd|windowserver)\")
  (global-name-regex #\"^com\\.apple\\.(lsd|coreservices|CoreServices|launchservicesd|windowmanager|dock)\")
  (global-name-regex #\"^com\\.apple\\.(nsurlsessiond|networkd|SystemConfiguration|metadata|FileCoordination)\")
  (global-name-regex #\"^com\\.apple\\.(accountsd|bird|cloudd|secd|usernoted|distributed_notifications)\"))"

sandboxed() { # program arguments...
  (cd "$work" && exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 TZ=UTC \
    HOME="$work/home" CFFIXED_USER_HOME="$work/home" TMPDIR="$work/tmp" XDG_CONFIG_HOME="$work/home" \
    /usr/bin/sandbox-exec -p "$profile" "$@")
}

# Only touches directories that this script created.
check() {
  local secret="$base/denied/secret.txt" new="$base/denied/new.txt"
  echo secret > "$secret"
  if [ -e "$new" ]; then echo "unexpected file: $new" >&2; return 1; fi
  sandboxed /bin/bash -c 'echo ok > "$HOME/allowed.txt" && read -r line < "$HOME/allowed.txt" && [ "$line" = ok ]' \
    || { echo "sandbox check: the work directory must be usable" >&2; return 1; }
  if sandboxed /bin/bash -c 'echo bad > "$1"' _ "$new" 2>/dev/null || [ -e "$new" ]; then
    echo "sandbox check: a write outside the work directory was not refused" >&2; return 1
  fi
  if sandboxed /bin/bash -c 'read -r line < "$1"' _ "$secret" 2>/dev/null; then
    echo "sandbox check: a read outside the work directory was not refused" >&2; return 1
  fi
  if sandboxed /bin/bash -c '[ -e "$1" ]' _ "$secret"; then
    echo "sandbox check: a lookup outside the work directory was not refused" >&2; return 1
  fi
  if sandboxed /bin/bash -c 'for name in "$1"/*; do [ "$name" = "$1/secret.txt" ] && exit 0; done; exit 1' _ "$base/denied" 2>/dev/null; then
    echo "sandbox check: listing another directory was not refused" >&2; return 1
  fi
  if sandboxed /bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/9' 2> "$work/network.txt"; then
    echo "sandbox check: the network was not refused" >&2; return 1
  fi
  # A closed port would say "Connection refused"; the sandbox says "Operation not permitted".
  grep -q "not permitted" "$work/network.txt" || { echo "sandbox check: unclear network result" >&2; return 1; }
  if sandboxed /bin/bash -c '/usr/bin/true & wait $!' 2>/dev/null; then
    echo "sandbox check: starting another program was not refused" >&2; return 1
  fi
  echo "sandbox check passed" >&2
}

mode="${1:-}"; [ $# -eq 0 ] || shift
case "$mode" in
  check) check ;;
  run)
    check
    [ -x "$program" ] || { echo "Bambu Studio is not installed" >&2; exit 1; }
    sandboxed "$program" --datadir "$work/data" "$@" ;;
  *) sed -n '3,14s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
