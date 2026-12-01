# Source this file to use the pinned project toolchain without changing user defaults.
# Worktrees share the toolchain installed in the main checkout.
_root="$(cd "$(dirname "${BASH_SOURCE[0]:-${(%):-%x}}")/.." && pwd)"
if [ -z "${LUMINA_TOOLCHAIN_DIR:-}" ]; then
  if [ -d "$_root/.toolchain" ]; then
    LUMINA_TOOLCHAIN_DIR="$_root/.toolchain"
  elif _common="$(git -C "$_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; then
    LUMINA_TOOLCHAIN_DIR="$(dirname "$_common")/.toolchain"
  else
    LUMINA_TOOLCHAIN_DIR="$_root/.toolchain"
  fi
fi
export LUMINA_TOOLCHAIN_DIR
export EMSDK_QUIET=1
# Without this, `uv python install` adds commands such as python3.12 to ~/.local/bin.
export UV_PYTHON_INSTALL_BIN=0
export UV_CACHE_DIR="$LUMINA_TOOLCHAIN_DIR/uv-cache" UV_PYTHON_INSTALL_DIR="$LUMINA_TOOLCHAIN_DIR/uv-python"
export RUSTUP_HOME="$LUMINA_TOOLCHAIN_DIR/rustup" CARGO_HOME="$LUMINA_TOOLCHAIN_DIR/cargo"
export PLAYWRIGHT_BROWSERS_PATH="$LUMINA_TOOLCHAIN_DIR/playwright"
export PATH="$LUMINA_TOOLCHAIN_DIR/node/bin:$LUMINA_TOOLCHAIN_DIR/py/bin:$LUMINA_TOOLCHAIN_DIR/bin:$CARGO_HOME/bin:$PATH"
if [ -f "$LUMINA_TOOLCHAIN_DIR/emsdk/emsdk_env.sh" ]; then
  export EMSDK="$LUMINA_TOOLCHAIN_DIR/emsdk" EM_CONFIG="$LUMINA_TOOLCHAIN_DIR/emsdk/.emscripten"
  export PATH="$EMSDK/upstream/emscripten:$PATH"
fi
