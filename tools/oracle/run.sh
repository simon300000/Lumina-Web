#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the pinned Python oracle against a pristine copy of upstream.
#
#   tools/oracle/run.sh python tools/oracle/gen_x.py [args]   reference generators
#   tools/oracle/run.sh server [port]                         original backend on 127.0.0.1
#   tools/oracle/run.sh pytest [args]                         upstream tests (own copy)
#   tools/oracle/run.sh check-env                             environment check for setup.sh
#
# Everything runs in an empty environment under sandbox-exec (macOS): writes are limited to
# build/oracle (generators may also write tests/fixtures and tests/local-data), only loopback
# network is reachable, and the user's home, /Applications and Spotlight cannot be read.
#
#   ORACLE_REV   Git tree-ish whose root is upstream (default: the imported e31d78c8 commit;
#                use e.g. HEAD:upstream for a local copy)
#   ORACLE_DATA  name of the data directory below build/oracle/data (default: mode name);
#                one name made of letters, digits, "_", "-" and "."
#   ORACLE_THREADS  OpenMP and BLAS thread count (default 1, as upstream); it does not set
#                OpenCV threads, see deterministic() in oracle_common.py
#   ORACLE_VENV  absolute path of another, separately built environment (for example x86_64).
#                It and its base Python must be in this checkout or the shared toolchain, but
#                not in build/oracle. The arm64 environment stays the reference, so this mode
#                cannot write tests/fixtures or tests/local-data: save results in DATA.
#   ORACLE_ENV   extra "NAME=value NAME=value" settings passed to the process; it cannot
#                change the temporary directory
#
# No font directory can be read, listed or looked up (see font_rules.sh), so upstream's use of
# system fonts (resvg with <text>, Pillow's truetype search) is not covered by the references.
#
# Each run gets its own temporary directory in <data>/tmp, used for TMPDIR, TEMP, TMP and
# OPENCV_TEMP_PATH. (OpenCV ignores TMPDIR: its HDR encoder would use /tmp, which is not
# writable here.) Runs never delete these directories.
set -euo pipefail
caller="$PWD"
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
. tools/env.sh
. tools/oracle/env_path.sh
tools="$(cd "$LUMINA_TOOLCHAIN_DIR" && pwd -P)"
venv="$tools/$ORACLE_ENV_NAME"; variant=""
if [ -n "${ORACLE_VENV:-}" ]; then
  venv="$(cd "$ORACLE_VENV" && pwd -P)"
  case "$venv/" in
    "$tools/$ORACLE_ENV_NAME/"*) ;;  # the reference environment
    "$root/build/oracle/"*) echo "ORACLE_VENV must not be inside build/oracle (writable)" >&2; exit 1 ;;
    "$root/"*|"$tools/"*) variant="-$(basename "$venv")" ;;
    *) echo "ORACLE_VENV must be inside $root or $tools" >&2; exit 1 ;;
  esac
fi
python="$venv/bin/python"
[ -x "$python" ] || { echo "run tools/oracle/setup.sh first" >&2; exit 1; }

mode="${1:-}"; [ $# -gt 0 ] && shift
rev="${ORACLE_REV:-e31d78c8deeef9f653ac6110115b9e731701f9ad}"
tree="$(git rev-parse "$rev^{tree}")"
build="$root/build/oracle"
data="$build/data/${ORACLE_DATA:-$mode}$variant"

case "$mode" in
  python|server) copy="$build/upstream" ;;
  pytest) copy="$build/upstream-tests" ;;
  check-env) copy="" ;;
  *) sed -n '3,33s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
# Check names and links before creating anything: this part still runs outside the sandbox.
name="$(basename "$data")"
case "${ORACLE_DATA:-$mode}" in
  .*|*[!A-Za-z0-9._-]*) echo "ORACLE_DATA must be one plain directory name" >&2; exit 1 ;;
esac
for path in "$root/build" "$build" "$build/data" "$data" "$data/tmp"; do
  [ ! -L "$path" ] || { echo "$path must not be a symbolic link" >&2; exit 1; }
done
# shellcheck disable=SC2206
extra=(${ORACLE_ENV:-})
for entry in ${extra[@]+"${extra[@]}"}; do
  case "$entry" in
    TMPDIR=*|TEMP=*|TMP=*|OPENCV_TEMP_PATH=*)
      echo "ORACLE_ENV must not change ${entry%%=*}" >&2; exit 1 ;;
    *=*) ;;
    *) echo "ORACLE_ENV entries must look like NAME=value: $entry" >&2; exit 1 ;;
  esac
done

[ "$mode" != check-env ] || [ -z "${ORACLE_ENV:-}" ] || { echo "check-env does not accept ORACLE_ENV" >&2; exit 1; }
if [ -n "$copy" ] && [ "$tree" != "$(cat "$copy.tree" 2>/dev/null || true)" ]; then
  mkdir -p "$build"
  staging="$(mktemp -d "$build/export.XXXXXX")"
  git archive "$tree" | tar -x -C "$staging"
  [ ! -L "$copy" ] || { echo "$copy must not be a symbolic link" >&2; exit 1; }
  rm -rf "${copy:?}"; mv "$staging" "$copy"; echo "$tree" > "$copy.tree"
fi
mkdir -p "$data"/{home,tmp,cwd} "$build"/{pycache,numba}"$variant" tests/fixtures tests/local-data
tmp="$(mktemp -d "$data/tmp/XXXXXX")"
case "$(cd "$tmp" && pwd -P)" in
  "$build/data/$name/tmp/"*) ;;
  *) echo "the temporary directory is not inside build/oracle" >&2; exit 1 ;;
esac

writable="(subpath \"$build\")"
[ "$mode" != python ] || [ -n "$variant" ] || \
  writable="$writable (subpath \"$root/tests/fixtures\") (subpath \"$root/tests/local-data\")"
profile="(version 1)(allow default)
(deny file-write*)(allow file-write* $writable (subpath \"/dev\"))
(deny network-outbound)
(allow network-outbound (remote ip \"localhost:*\") (remote unix-socket (subpath \"$build\")))
(deny file-read-data (subpath \"/Users\") (subpath \"/Applications\"))
(allow file-read-data (subpath \"$root\") (subpath \"$tools\") (literal \"/Users\"))
(deny process-exec (literal \"/usr/bin/mdfind\"))"

# Python falls back to the macOS proxy settings, and that proxy may listen on loopback.
for port in $(scutil --proxy 2>/dev/null | awk '/Port :/ {print $3}' | sort -u); do
  profile="$profile(deny network-outbound (remote ip \"localhost:$port\"))"
done

# Added last, so that no earlier rule can allow these directories again.
. tools/oracle/font_rules.sh
profile="$profile$(font_rules /Library/Fonts /System/Library/Fonts /System/Library/AssetsV2 \
  /Network/Library/Fonts "$data/home/Library/Fonts")"

threads="${ORACLE_THREADS:-1}"
settings=(
  PATH="$venv/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 TZ=UTC
  HOME="$data/home" TMPDIR="$tmp" TEMP="$tmp" TMP="$tmp" OPENCV_TEMP_PATH="$tmp"
)
# check-env records the environment without any thread or Python settings.
[ "$mode" = check-env ] || settings+=(
  PYTHONHASHSEED=0 PYTHONUTF8=1
  PYTHONPYCACHEPREFIX="$build/pycache$variant" NUMBA_CACHE_DIR="$build/numba$variant"
)
if [ "$mode" = python ] || [ "$mode" = server ]; then
  settings+=(
    no_proxy='*' NO_PROXY='*'
    OMP_NUM_THREADS="$threads" OMP_THREAD_LIMIT="$threads" OPENBLAS_NUM_THREADS="$threads"
    MKL_NUM_THREADS="$threads" VECLIB_MAXIMUM_THREADS="$threads" NUMEXPR_NUM_THREADS="$threads"
    PYTHONPATH="$root/tools/oracle:$copy" ORACLE_ROOT="$root" ORACLE_UPSTREAM="$copy" ORACLE_DATA_DIR="$data"
    LUMINA_ENV_LOCAL_PATH="$data/no.env.local" LUMINA_SETTINGS_PATH="$data/user_settings.json"
    LUMINA_MATERIALS_DIR="$data/materials" LUMINA_RUNTIME_CACHE_DIR="$data/cache"
    LUMINA_CUSTOM_LUT_DIR="$data/luts/Custom" LUMINA_CLOUD_LUT_DIR="$data/luts/Cloud"
    LUMINA_WORKSHOP_DATA_DIR="$data/workshop" LUMINA_LOG_DIR="$data/logs"
    LUMINA_FEEDBACK_DUMP_DIR="$data/feedback" LUMINA_FEEDBACK_SERVER_URL=off
    LUMINA_MATERIAL_REGISTRY_URL= LUMINA_LUT_REGISTRY_URL= LUMINA_CONTRIBUTION_REGISTRY_URL=
    LUMINA_PUBLIC_CATALOG_URL=http://127.0.0.1:9/disabled LUMINA_MATERIAL_REGISTRY_FALLBACK_URL=
    LUMINA_MATERIAL_SYNC_STARTUP_REFRESH=0 LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S=0
  )
fi
settings+=(${extra[@]+"${extra[@]}"})

run() { exec /usr/bin/env -i "${settings[@]}" /usr/bin/sandbox-exec -p "$profile" "$python" "$@"; }

case "$mode" in
  python)
    # Upstream looks up some assets relative to the working directory.
    if [ $# -gt 0 ] && [ "${1#-}" = "$1" ]; then
      script="$(cd "$caller" && cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"; shift
      set -- "$script" "$@"
    fi
    cd "$copy"; run "$@" ;;
  server)
    settings+=(LUMINA_API_HOST=127.0.0.1 LUMINA_API_PORT="${1:-8765}")
    cd "$copy"; run api_server.py ;;
  check-env)
    [ $# -eq 0 ] || { echo "check-env takes no arguments" >&2; exit 2; }
    run -I -B "$root/tools/oracle/check_env.py" "$data/oracle-env.json" ;;
  pytest)
    cd "$copy"; run -m pytest -p no:cacheprovider "$@" ;;
esac
