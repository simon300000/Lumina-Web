#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds LibRaw 0.22.2, the revision in the rawpy 0.28.0 wheel, into build/wasm/libraw/libraw.{js,wasm}.
# Options and dependencies follow rawpy's setup.py and .github/scripts/build-macos.sh. The wheel uses
# the zlib of macOS; inflating is lossless, so any zlib gives the same pixels.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$(cd "$here/../../.." && pwd)"
cd "$root"; . tools/env.sh
jobs="${JOBS:-6}"
deps="$root/build/deps/libraw"; out="$root/build/wasm/libraw"
for dir in "$root/build" "$root/build/deps" "$root/build/wasm" "$deps" "$out"; do
  [ ! -L "$dir" ] || { echo "must not be a link: $dir" >&2; exit 1; }
done
mkdir -p "$deps" "$out" "$deps/tmp"
export TMPDIR="$deps/tmp"

# Deletes a directory that this script creates again. Only paths below this module's build directory.
clean() {
  case "${1:?}" in
    *..*) ;;
    "${root:?}"/build/deps/libraw/?*) [ -L "${1:?}" ] || { rm -rf "${1:?}"; return; } ;;
  esac
  echo "refusing to delete: $1" >&2; exit 1
}

fetch() { # name url sha256 destination
  local file="$LUMINA_TOOLCHAIN_DIR/dl/$1"
  if [ ! -f "$file" ]; then
    mkdir -p "$(dirname "$file")"
    curl -fL --retry 3 -o "$file.$$" "$2" && mv "$file.$$" "$file"
  fi
  echo "$3  $file" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $file" >&2; exit 1; }
  clean "$4"; mkdir -p "$4"; tar -xzf "$file" -C "$4" --strip-components=1
}
fetch heicraw/LibRaw-b93f6e45.tar.gz \
  https://github.com/LibRaw/LibRaw/archive/b93f6e45c194f5df9b02a43b1af9a54b4f41f33f.tar.gz \
  95df0a1e14ada99595632ca4556082fe4653cf74ce21ebdfb2f1d8729cab323d "$deps/libraw"
for patch in "$here"/patches/*.patch; do patch -s -p1 --fuzz=0 -d "$deps/libraw" < "$patch"; done
fetch heicraw/libjpeg-turbo-3.1.3.tar.gz \
  https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.1.3/libjpeg-turbo-3.1.3.tar.gz \
  075920b826834ac4ddf97661cc73491047855859affd671d52079c6867c1c6c0 "$deps/jpeg-source"
fetch zlib-1.3.1.tar.gz https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz \
  9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23 "$deps/zlib"

flags="-O3 -fno-fast-math -ffile-prefix-map=$root=. -fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1 -sSUPPORT_LONGJMP=wasm"
common=(-G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE=-DNDEBUG -DCMAKE_CXX_FLAGS_RELEASE=-DNDEBUG
  "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags")

# The patch corrects results of this version of Emscripten.
"$here/gen_math.sh" --check-wasm

clean "$deps/jpeg"; clean "$deps/jpeg-install"; clean "$deps/build"
emcmake cmake -S "$deps/jpeg-source" -B "$deps/jpeg" "${common[@]}" \
  -DCMAKE_INSTALL_PREFIX="$deps/jpeg-install" -DCMAKE_INSTALL_LIBDIR=lib -DENABLE_SHARED=OFF \
  -DWITH_SIMD=OFF -DWITH_TURBOJPEG=OFF -DWITH_JPEG8=ON -DWITH_TOOLS=OFF -DWITH_TESTS=OFF \
  -DBUILD=20251212 > "$deps/jpeg.log"
cmake --build "$deps/jpeg" -j "$jobs" --target install >> "$deps/jpeg.log"

# Same rounding as the arm64 wheel; see compile.sh.
fma="$root/native/wasm/opencv/compile.sh"
emcmake cmake -S "$here" -B "$deps/build" "${common[@]}" \
  "-DCMAKE_C_COMPILER_LAUNCHER=$fma" "-DCMAKE_CXX_COMPILER_LAUNCHER=$fma" \
  -DLIBRAW_DIR="$deps/libraw" -DZLIB_DIR="$deps/zlib" -DJPEG_DIR="$deps/jpeg-install" > "$deps/configure.log"
cmake --build "$deps/build" -j "$jobs"
cp "$deps/build/libraw.js" "$deps/build/libraw.wasm" "$out/"
(cd "$out" && ls -l && shasum -a 256 libraw.*)
