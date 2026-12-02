#!/usr/bin/env bash
# Installs the pinned build tools into .toolchain/. Does not touch system or user defaults.
set -euo pipefail
cd "$(dirname "$0")/.."
. tools/env.sh
T="$LUMINA_TOOLCHAIN_DIR"; mkdir -p "$T/bin" "$T/dl"

NODE=24.23.0 PNPM=10.33.2 UV=0.13.7 EMSCRIPTEN=7.0.1
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    NODE_PLAT=darwin-arm64 NODE_SHA=fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6
    UV_PLAT=aarch64-apple-darwin UV_SHA=81b811b57e4624df7ed3aac148e0359100d9962f3d9dce00aec533dc2e086731 ;;
  Linux-x86_64)
    NODE_PLAT=linux-x64 NODE_SHA=87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a
    UV_PLAT=x86_64-unknown-linux-gnu UV_SHA=c5221ff41b7892bfc223543883600125f6a47fe845093e0f5bdff4f359196d83 ;;
  *) echo "Unsupported build host: $(uname -sm)" >&2; exit 1 ;;
esac

fetch() { # url sha256 output
  [ -f "$3" ] || curl -fL --retry 3 -o "$3" "$1"
  echo "$2  $3" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $3" >&2; rm -f "$3"; exit 1; }
}

if [ "$("$T/node/bin/node" -v 2>/dev/null || true)" != "v$NODE" ]; then
  fetch "https://nodejs.org/dist/v$NODE/node-v$NODE-$NODE_PLAT.tar.gz" "$NODE_SHA" "$T/dl/node-$NODE.tgz"
  rm -rf "$T/node"; mkdir "$T/node"; tar -xzf "$T/dl/node-$NODE.tgz" -C "$T/node" --strip-components=1
fi
[ "$("$T/node/bin/pnpm" -v 2>/dev/null || true)" = "$PNPM" ] || \
  "$T/node/bin/npm" install -g --prefix "$T/node" --ignore-scripts "pnpm@$PNPM"
if [ ! -x "$T/bin/uv" ] || ! "$T/bin/uv" --version | grep -q "$UV"; then
  fetch "https://github.com/astral-sh/uv/releases/download/$UV/uv-$UV_PLAT.tar.gz" "$UV_SHA" "$T/dl/uv-$UV.tgz"
  tar -xzf "$T/dl/uv-$UV.tgz" -C "$T/bin" --strip-components=1
fi
[ -x "$T/py/bin/python" ] || uv venv --managed-python --python 3.14 "$T/py"
VIRTUAL_ENV="$T/py" uv pip install --quiet --require-hashes -r tools/toolchain/requirements.txt

git submodule update --init third_party/emsdk
if ! grep -q "\"$EMSCRIPTEN\"" "$T/emsdk/upstream/emscripten/emscripten-version.txt" 2>/dev/null; then
  # emsdk downloads into its own directory, so run it from a copy to keep the submodule clean.
  mkdir -p "$T/emsdk"; git -C third_party/emsdk archive HEAD | tar -x -C "$T/emsdk"
  "$T/py/bin/python" "$T/emsdk/emsdk.py" install "$EMSCRIPTEN"
  "$T/py/bin/python" "$T/emsdk/emsdk.py" activate "$EMSCRIPTEN"
fi
tools/setup-rust.sh
. tools/env.sh
node -v; pnpm -v; uv --version; cmake --version | head -1; ninja --version; emcc --version | head -1
