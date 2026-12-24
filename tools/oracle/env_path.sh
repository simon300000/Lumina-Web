# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by setup.sh and run.sh.
#
# Each upstream revision has its own environment, so that branches of different revisions can be used
# at the same time. "oracle" (without a revision) belongs to ec3df716.
ORACLE_ENV_NAME=oracle-e31d78c8

# check_env_path ENVIRONMENT ROOT TOOLCHAIN  (absolute paths without links)
# Fails unless setup.sh may delete, clear or write ENVIRONMENT. It must be TOOLCHAIN/$ORACLE_ENV_NAME or
# ROOT/build/oracle-env-<name>. If it exists, it must also be a Python environment made with a
# Python from the pinned toolchain. Only reads files and never starts a Python.
#
# This is checked just before use. It does not protect against another process that replaces
# the directory afterwards, or against someone who copies a whole environment on purpose.
check_env_path() {
  local env="$1" root="$2" toolchain="$3" name home home_real python_real
  name="${env##*/}"
  if [ "$env" != "$toolchain/$ORACLE_ENV_NAME" ]; then
    if [ "${env%/*}" != "$root/build" ] || [ "${name#oracle-env-}" = "$name" ]; then
      echo "the environment must be .toolchain/$ORACLE_ENV_NAME or build/oracle-env-<name>: $env" >&2; return 1
    fi
    case "${name#oracle-env-}" in
      ""|*[!A-Za-z0-9_-]*) echo "invalid environment name: $name" >&2; return 1 ;;
    esac
  fi

  [ ! -L "$env" ] || { echo "$env must not be a symbolic link" >&2; return 1; }
  [ -e "$env" ] || return 0  # a new environment
  [ -d "$env" ] || { echo "$env is not a directory" >&2; return 1; }
  if [ -L "$env/pyvenv.cfg" ] || [ ! -f "$env/pyvenv.cfg" ]; then
    echo "$env is not a Python environment (no normal pyvenv.cfg)" >&2; return 1
  fi
  [ "$(grep -c '^home = ' "$env/pyvenv.cfg")" = 1 ] || { echo "$env/pyvenv.cfg needs exactly one home" >&2; return 1; }
  home="$(sed -n 's/^home = //p' "$env/pyvenv.cfg")"
  case "$home" in
    /*) ;;
    *) echo "$env/pyvenv.cfg: home is not an absolute path" >&2; return 1 ;;
  esac
  home_real="$(cd "$home" 2>/dev/null && pwd -P)" || { echo "$env/pyvenv.cfg: home does not exist" >&2; return 1; }
  # The name must be one part: TOOLCHAIN/uv-python/cpython-<version>/bin
  if [ "${home_real##*/}" != bin ] || [ "$(dirname "$(dirname "$home_real")")" != "$toolchain/uv-python" ] ||
    [ "${home_real#"$toolchain/uv-python/cpython-"}" = "$home_real" ]; then
    echo "$env was not made with the toolchain's Python" >&2; return 1
  fi
  if [ -L "$env/bin" ] || [ ! -d "$env/bin" ] || [ ! -L "$env/bin/python" ]; then
    echo "$env/bin/python is not an environment's link to Python" >&2; return 1
  fi
  python_real="$(realpath "$env/bin/python" 2>/dev/null)" || python_real=""
  if [ ! -f "$python_real" ] || [ "${python_real%/*}" != "$home_real" ]; then
    echo "$env/bin/python is not the Python named in pyvenv.cfg" >&2; return 1
  fi
}
