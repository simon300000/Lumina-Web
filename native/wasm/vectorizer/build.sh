#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the image-to-SVG module (neroued_vectorizer 0.3.0) into build/wasm/vectorizer/.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"; root="$(cd "$here/../../.." && pwd -P)"
cd "$root"; . tools/env.sh
jobs="${LUMINA_BUILD_JOBS:-6}"
OPENCV_REVISION=0654a42e19215ef25b1d367d822f3c630447e7c7 # 4.14.0, the version in the official wheels

out="$root/build/wasm/vectorizer"
deps="$root/build/deps/vectorizer"; work="$root/build/cmake/vectorizer"

# This script deletes directories below build/. If one of them, or a parent, were a symbolic link, that
# could delete files somewhere else. So stop before creating, downloading or deleting anything.
# Limits: this does not check the shared download directory ($LUMINA_TOOLCHAIN_DIR/dl, where files are
# only added), and it cannot notice a path that is replaced while the script runs.
refuse_links() { # directories below $root
  local path part rest
  for path in "$@"; do
    part="$root" rest="${path#"$root"/}"
    if [ "$rest" = "$path" ] || [[ "/$rest/" == */../* ]]; then echo "not inside $root: $path" >&2; exit 1; fi
    while [ -n "$rest" ]; do
      part="$part/${rest%%/*}"
      if [ -L "$part" ]; then echo "refusing to use a symbolic link: $part" >&2; exit 1; fi
      case "$rest" in */*) rest="${rest#*/}" ;; *) rest="" ;; esac
    done
  done
}
refuse_links "$out" "$work" "$deps"/{opencv,opencv-install,opencv-source,opencv-downloads,lcms2,zlib,jpeg,jpeg-install,jpeg-source}
mkdir -p "$deps" "$work" "$out"

[ "$(git -C third_party/opencv4 rev-parse HEAD)" = "$OPENCV_REVISION" ] || { echo "third_party/opencv4 is not at $OPENCV_REVISION" >&2; exit 1; }
[ -z "$(git -C third_party/opencv4 status --porcelain)" ] || { echo "third_party/opencv4 has local changes" >&2; exit 1; }

fetch() { # name url sha256 destination
  local file="$LUMINA_TOOLCHAIN_DIR/dl/$1"
  refuse_links "$4"
  if [ ! -f "$file" ]; then
    mkdir -p "$(dirname "$file")"
    curl -fL --retry 3 -o "$file.$$" "$2" && mv "$file.$$" "$file"
  fi
  echo "$3  $file" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $file" >&2; exit 1; }
  rm -rf "${4:?}"; mkdir -p "$4"; tar -xzf "$file" -C "$4" --strip-components=1
}

# lcms2 and libjpeg-turbo: for color profiles
fetch lcms2-2.19.tar.gz https://github.com/mm2/Little-CMS/releases/download/lcms2.19/lcms2-2.19.tar.gz \
  49e7e134e4299733dd0eda434fa468997a28ab3d33fa397c642b03644f552216 "$deps/lcms2"
fetch zlib-1.3.1.tar.gz https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz \
  9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23 "$deps/zlib"

# neroued_vectorizer uses its own thread pool, and its results do not depend on the number of threads.
# OpenCV gets no thread support of its own; -pthread is only needed because the memory is shared.
patches=("$here"/patches/*.patch)
flags="-fno-fast-math -ffile-prefix-map=$root=. -pthread -fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1 -msimd128"
common=(-G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags")

# OpenCV and libjpeg-turbo are built once, and again from scratch when this script changes.
stamp="$(cat "$here/build.sh" "${patches[@]}" | shasum -a 256 | cut -d' ' -f1)"
if [ "$(cat "$deps/opencv-install/.complete" 2>/dev/null || true)" != "$stamp" ]; then
  rm -rf "${deps:?}/opencv" "${deps:?}/opencv-install" "${deps:?}/opencv-source"
  mkdir -p "$deps/opencv-source"
  git -C third_party/opencv4 archive HEAD -- CMakeLists.txt LICENSE cmake include 3rdparty hal apps platforms doc data \
    samples modules/core modules/imgproc | tar -x -C "$deps/opencv-source"
  for patch in "${patches[@]}"; do patch -s -p1 -d "$deps/opencv-source" < "$patch"; done
  emcmake cmake -S "$deps/opencv-source" -B "$deps/opencv" "${common[@]}" \
    -DCMAKE_INSTALL_PREFIX="$deps/opencv-install" -DOPENCV_DOWNLOAD_PATH="$deps/opencv-downloads" \
    -DOPENCV_CONFIG_INSTALL_PATH=cmake -DOPENCV_TIMESTAMP=none -DOPENCV_VCSVERSION=4.14.0 \
    -DBUILD_LIST=core,imgproc -DBUILD_SHARED_LIBS=OFF -DENABLE_PIC=OFF \
    -DCPU_BASELINE= -DCPU_DISPATCH= -DCV_ENABLE_INTRINSICS=ON \
    -DOPENCV_ENABLE_MEMALIGN=OFF -DCV_TRACE=OFF -DENABLE_CCACHE=OFF -DENABLE_PRECOMPILED_HEADERS=OFF \
    -DOPENCV_DISABLE_FILESYSTEM_SUPPORT=ON \
    -DWITH_PTHREADS_PF=OFF -DWITH_TBB=OFF -DWITH_OPENMP=OFF -DWITH_GCD=OFF -DWITH_HPX=OFF \
    -DWITH_OPENCL=OFF -DWITH_IPP=OFF -DWITH_ITT=OFF -DWITH_LAPACK=OFF -DWITH_EIGEN=OFF -DWITH_ADE=OFF \
    -DWITH_CAROTENE=OFF -DWITH_KLEIDICV=OFF -DWITH_PROTOBUF=OFF -DWITH_FLATBUFFERS=OFF -DWITH_QUIRC=OFF \
    -DWITH_JPEG=OFF -DWITH_PNG=OFF -DWITH_TIFF=OFF -DWITH_WEBP=OFF -DWITH_OPENJPEG=OFF -DWITH_JASPER=OFF \
    -DWITH_OPENEXR=OFF -DWITH_AVIF=OFF -DWITH_JPEGXL=OFF \
    -DWITH_VULKAN=OFF -DWITH_OPENGL=OFF -DWITH_OPENVX=OFF -DWITH_DIRECTX=OFF -DWITH_VA=OFF \
    -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_DOCS=OFF -DBUILD_opencv_apps=OFF \
    -DBUILD_opencv_js=OFF -DBUILD_JAVA=OFF -DBUILD_opencv_python3=OFF -DBUILD_ZLIB=OFF -DWITH_AVFOUNDATION=OFF \
    > "$deps/opencv-configure.log"
  # The text of getBuildInformation() contains local paths.
  echo '"OpenCV 4.14.0, built for Lumina-Web\n"' > "$deps/opencv/modules/core/version_string.inc"
  cmake --build "$deps/opencv" -j "$jobs" > "$deps/opencv-build.log"
  cmake --install "$deps/opencv" > "$deps/opencv-install.log"

  fetch libjpeg-turbo-3.1.4.1.tar.gz \
    https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.1.4.1/libjpeg-turbo-3.1.4.1.tar.gz \
    ecae8008e2cc9ade2f2c1bb9d5e6d4fb73e7c433866a056bd82980741571a022 "$deps/jpeg-source"
  rm -rf "${deps:?}/jpeg" "${deps:?}/jpeg-install"
  emcmake cmake -S "$deps/jpeg-source" -B "$deps/jpeg" "${common[@]}" \
    -DCMAKE_INSTALL_PREFIX="$deps/jpeg-install" -DCMAKE_INSTALL_LIBDIR=lib -DENABLE_SHARED=OFF \
    -DWITH_SIMD=OFF -DWITH_TURBOJPEG=OFF -DWITH_JPEG8=ON \
    -DWITH_TOOLS=OFF -DWITH_TESTS=OFF > "$deps/jpeg-build.log"
  cmake --build "$deps/jpeg" -j "$jobs" --target install >> "$deps/jpeg-build.log"
  echo "$stamp" > "$deps/opencv-install/.complete"
fi

rm -rf "${work:?}"; mkdir -p "$work"
emcmake cmake -S "$here" -B "$work" "${common[@]}" -DLCMS2_DIR="$deps/lcms2" -DZLIB_DIR="$deps/zlib" \
  -DJPEG_DIR="$deps/jpeg-install" -DOPENCV_CONFIG_DIR="$deps/opencv-install/cmake" > "$deps/configure.log"
cmake --build "$work" -j "$jobs"
rm -f "${out:?}"/*vectorizer.*
cp "$work/vectorizer.js" "$work/vectorizer.wasm" "$out/"
(cd "$out" && ls -l && shasum -a 256 vectorizer.js vectorizer.wasm)
