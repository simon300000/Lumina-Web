#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds libheif 1.23.7 with libde265 1.1.3, the versions in the pillow-heif 1.9.0 wheel, into
# build/wasm/heif/heif.{js,wasm}. Options follow libheif/build_libs.py in its source package: libde265 is
# the only decoder (no AV1). The x265 encoder of the wheel is left out, because Lumina only reads files.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$(cd "$here/../../.." && pwd)"
cd "$root"; . tools/env.sh
jobs="${JOBS:-6}"
deps="$root/build/deps/heif"; out="$root/build/wasm/heif"
for dir in "$root/build" "$root/build/deps" "$root/build/wasm" "$deps" "$out"; do
  [ ! -L "$dir" ] || { echo "must not be a link: $dir" >&2; exit 1; }
done
mkdir -p "$deps" "$out" "$deps/tmp"
export TMPDIR="$deps/tmp"

# Deletes a directory that this script creates again. Only paths below this module's build directory.
clean() {
  case "${1:?}" in
    *..*) ;;
    "${root:?}"/build/deps/heif/?*) [ -L "${1:?}" ] || { rm -rf "${1:?}"; return; } ;;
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
fetch heicraw/libheif-1.23.7.tar.gz \
  https://github.com/strukturag/libheif/releases/download/v1.23.7/libheif-1.23.7.tar.gz \
  f7483e818503ea6224c8863e4a56ac02c7089021a98472c811c12aa19faf2475 "$deps/libheif"
for patch in "$here"/patches/*.patch; do patch -s -p1 --fuzz=0 -d "$deps/libheif" < "$patch"; done
fetch heicraw/libde265-1.1.3.tar.gz \
  https://github.com/strukturag/libde265/releases/download/v1.1.3/libde265-1.1.3.tar.gz \
  554228bd17788c99a7e63b37ab5634722190e6e2bf60c1dcb01cef328e133905 "$deps/libde265"

# One thread. The same rounding as the arm64 wheel; see compile.sh.
fma="$root/native/wasm/opencv/compile.sh"
flags="-O3 -fno-fast-math -msimd128 -ffile-prefix-map=$root=. -fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1"
prefix="$deps/install"
common=(-G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE=-DNDEBUG -DCMAKE_CXX_FLAGS_RELEASE=-DNDEBUG
  "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags" -DBUILD_SHARED_LIBS=OFF
  -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_FIND_ROOT_PATH="$prefix"
  "-DCMAKE_C_COMPILER_LAUNCHER=$fma" "-DCMAKE_CXX_COMPILER_LAUNCHER=$fma")

clean "$deps/de265-build"; clean "$deps/heif-build"; clean "$deps/build"; clean "$prefix"
emcmake cmake -S "$deps/libde265" -B "$deps/de265-build" "${common[@]}" \
  -DENABLE_SDL=OFF -DENABLE_SIMD=OFF -DENABLE_DECODER=OFF -DENABLE_ENCODER=OFF > "$deps/de265.log"
cmake --build "$deps/de265-build" -j "$jobs" --target install >> "$deps/de265.log"

# The definition is libheif's own switch to leave out its JavaScript bindings (embind).
emcmake cmake -S "$deps/libheif" -B "$deps/heif-build" "${common[@]}" \
  "-DCMAKE_CXX_FLAGS=$flags -D__EMSCRIPTEN_STANDALONE_WASM__=1" \
  -DCMAKE_DISABLE_FIND_PACKAGE_JPEG=ON -DCMAKE_DISABLE_FIND_PACKAGE_PNG=ON \
  -DCMAKE_DISABLE_FIND_PACKAGE_Doxygen=ON \
  -DLIBDE265_INCLUDE_DIR="$prefix/include" -DLIBDE265_LIBRARY="$prefix/lib/libde265.a" \
  -DWITH_LIBDE265=ON -DWITH_LIBDE265_PLUGIN=OFF -DWITH_X265=OFF -DWITH_X264=OFF -DWITH_KVAZAAR=OFF \
  -DWITH_OPENJPH_DECODER=OFF -DWITH_OPENJPH_ENCODER=OFF -DWITH_OpenH264_DECODER=OFF \
  -DWITH_OpenH264_ENCODER=OFF -DWITH_HEADER_COMPRESSION=OFF -DWITH_AOM_DECODER=OFF -DWITH_AOM_ENCODER=OFF \
  -DWITH_RAV1E=OFF -DWITH_DAV1D=OFF -DWITH_SvtEnc=OFF -DWITH_JPEG_DECODER=OFF -DWITH_JPEG_ENCODER=OFF \
  -DWITH_OpenJPEG_DECODER=OFF -DWITH_OpenJPEG_ENCODER=OFF -DWITH_WEBCODECS=OFF \
  -DENABLE_PLUGIN_LOADING=OFF -DENABLE_MULTITHREADING_SUPPORT=OFF -DENABLE_PARALLEL_TILE_DECODING=OFF \
  -DWITH_LIBSHARPYUV=OFF -DWITH_EXAMPLES=OFF -DWITH_EXAMPLE_HEIF_VIEW=OFF -DWITH_GDK_PIXBUF=OFF \
  -DBUILD_TESTING=OFF -DBUILD_DOCUMENTATION=OFF > "$deps/heif.log"
cmake --build "$deps/heif-build" -j "$jobs" --target install >> "$deps/heif.log"

emcmake cmake -S "$here" -B "$deps/build" "${common[@]}" -DPREFIX="$prefix" > "$deps/configure.log"
cmake --build "$deps/build" -j "$jobs"
cp "$deps/build/heif.js" "$deps/build/heif.wasm" "$out/"
(cd "$out" && ls -l heif.* && shasum -a 256 heif.*)
