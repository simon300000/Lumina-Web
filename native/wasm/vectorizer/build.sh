#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the image-to-SVG module. Usage: build.sh [wasm|native|wasm-upstream|wasm-profile]
#   wasm           build/wasm/vectorizer/vectorizer.{js,wasm} (default), and from the same OpenCV library
#                  build/test/vectorizer-magnitude/magnitude_check.{js,wasm} for a test
#   native         the same sources with this computer's default compiler options (shared library)
#   wasm-upstream  wasm from the unmodified 0.2.0 sources, to test that our changes keep the output
#   wasm-profile   wasm with function names that prints the time of each step (for measurements)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"; root="$(cd "$here/../../.." && pwd -P)"
cd "$root"; . tools/env.sh
variant="${1:-wasm}"; jobs="${JOBS:-6}"
NV_REVISION=6ff007337d61fa757fce60a584125307687b78ba
OPENCV_REVISION=fe38fc608f6acb8b68953438a62305d8318f4fcd
CLIPPER2_REVISION=21ebba05db8894f0c7217ad35ea518080f324946

case "$variant" in
  wasm) configure="emcmake cmake"; target=wasm; out=build/wasm/vectorizer ;;
  wasm-upstream) configure="emcmake cmake"; target=wasm; out=build/test/vectorizer-upstream ;;
  wasm-profile) configure="emcmake cmake"; target=wasm; out=build/test/vectorizer-profile ;;
  native) configure=cmake; target=native; out=build/native/vectorizer ;;
  *) echo "usage: build.sh [wasm|native|wasm-upstream|wasm-profile]" >&2; exit 2 ;;
esac
deps="$root/build/deps/vectorizer-$target"; work="$root/build/deps/vectorizer-$variant-cmake"
out="$root/$out"
check="$root/build/test/vectorizer-magnitude"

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
refuse_links "$out" "$check" "$work"/{source,build} \
  "$deps"/{opencv,opencv-install,opencv-source,opencv-downloads,potrace,lcms2,jpeg,jpeg-install,jpeg-source}
mkdir -p "$deps" "$work" "$out"

check_submodule() { # path revision
  [ "$(git -C "$root/$1" rev-parse HEAD)" = "$2" ] || { echo "$1 is not at $2" >&2; exit 1; }
  [ -z "$(git -C "$root/$1" status --porcelain)" ] || { echo "$1 has local changes" >&2; exit 1; }
}
check_submodule third_party/opencv4 "$OPENCV_REVISION"
check_submodule third_party/Clipper2 "$CLIPPER2_REVISION"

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

fetch potrace-1.16.tar.gz https://potrace.sourceforge.net/download/1.16/potrace-1.16.tar.gz \
  be8248a17dedd6ccbaab2fcc45835bb0502d062e40fbded3bc56028ce5eb7acc "$deps/potrace"
# lcms2 and libjpeg-turbo: the versions in the macOS wheel
fetch lcms2-2.19.tar.gz https://github.com/mm2/Little-CMS/releases/download/lcms2.19/lcms2-2.19.tar.gz \
  49e7e134e4299733dd0eda434fa468997a28ab3d33fa397c642b03644f552216 "$deps/lcms2"

# No threads or relaxed SIMD: the result only depends on the input. The wasm builds use the same
# multiply-add rounding and SIMD steps as the macOS arm64 wheel (see native/wasm/opencv).
# Without posix_memalign, a freed image leaves a gap that the next image of that size fits into.
opencv_wasm="$root/native/wasm/opencv"
# 0003 is for code that only OpenCV 5 has.
patches=("$opencv_wasm"/patches/{0001-neon-float-semantics,0002-kmeans-three-dimensions}.patch "$here"/patches/*.patch)
flags="-fno-fast-math -ffile-prefix-map=$root=. -I$here" # -I: carotene_magnitude.hpp, used by a patch
launcher=()
if [ "$target" = wasm ]; then
  flags="$flags -fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1 -msimd128"
  launcher=("-DCMAKE_C_COMPILER_LAUNCHER=$opencv_wasm/compile.sh" "-DCMAKE_CXX_COMPILER_LAUNCHER=$opencv_wasm/compile.sh")
fi
common=(-G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags")

# OpenCV and libjpeg-turbo are built once, and again from scratch when this script changes.
stamp="$(cat "$here/build.sh" "$here/carotene_magnitude.hpp" "$opencv_wasm/compile.sh" "${patches[@]}" | shasum -a 256 | cut -d' ' -f1)"
if [ "$(cat "$deps/opencv-install/.complete" 2>/dev/null || true)" != "$stamp" ]; then
  rm -rf "${deps:?}/opencv" "${deps:?}/opencv-install" "${deps:?}/opencv-source"
  mkdir -p "$deps/opencv-source"
  git -C third_party/opencv4 archive HEAD -- CMakeLists.txt LICENSE cmake include 3rdparty hal apps platforms doc data \
    samples modules/core modules/imgproc | tar -x -C "$deps/opencv-source"
  if [ "$target" = wasm ]; then
    for patch in "${patches[@]}"; do patch -s -p1 -d "$deps/opencv-source" < "$patch"; done
  fi
  $configure -S "$deps/opencv-source" -B "$deps/opencv" "${common[@]}" ${launcher[@]+"${launcher[@]}"} \
    -DCMAKE_INSTALL_PREFIX="$deps/opencv-install" -DOPENCV_DOWNLOAD_PATH="$deps/opencv-downloads" \
    -DOPENCV_CONFIG_INSTALL_PATH=cmake -DOPENCV_TIMESTAMP=none -DOPENCV_VCSVERSION=4.13.0 \
    -DBUILD_LIST=core,imgproc -DBUILD_SHARED_LIBS=OFF -DENABLE_PIC=$([ "$target" = native ] && echo ON || echo OFF) \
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
  echo '"OpenCV 4.13.0, built for Lumina-Web\n"' > "$deps/opencv/modules/core/version_string.inc"
  cmake --build "$deps/opencv" -j "$jobs" > "$deps/opencv-build.log"
  cmake --install "$deps/opencv" > "$deps/opencv-install.log"

  fetch libjpeg-turbo-3.1.4.1.tar.gz \
    https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.1.4.1/libjpeg-turbo-3.1.4.1.tar.gz \
    ecae8008e2cc9ade2f2c1bb9d5e6d4fb73e7c433866a056bd82980741571a022 "$deps/jpeg-source"
  rm -rf "${deps:?}/jpeg" "${deps:?}/jpeg-install"
  $configure -S "$deps/jpeg-source" -B "$deps/jpeg" "${common[@]}" \
    -DCMAKE_INSTALL_PREFIX="$deps/jpeg-install" -DCMAKE_INSTALL_LIBDIR=lib -DENABLE_SHARED=OFF \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DWITH_SIMD=OFF -DWITH_TURBOJPEG=OFF -DWITH_JPEG8=ON \
    -DWITH_TOOLS=OFF -DWITH_TESTS=OFF > "$deps/jpeg-build.log"
  cmake --build "$deps/jpeg" -j "$jobs" --target install >> "$deps/jpeg-build.log"
  echo "$stamp" > "$deps/opencv-install/.complete"
fi

source="$root/native/neroued_vectorizer"
if [ "$variant" = wasm-upstream ]; then
  source="$work/source"; rm -rf "${source:?}"; mkdir -p "$source"
  git archive "$NV_REVISION" | tar -x -C "$source"
fi
$configure -S "$here" -B "$work/build" "${common[@]}" ${launcher[@]+"${launcher[@]}"} \
  -DNV_PROFILE=$([ "$variant" = wasm-profile ] && echo ON || echo OFF) -DNV_SOURCE_DIR="$source" -DCLIPPER2_DIR="$root/third_party/Clipper2" \
  -DPOTRACE_DIR="$deps/potrace" -DLCMS2_DIR="$deps/lcms2" -DJPEG_DIR="$deps/jpeg-install" \
  -DOPENCV_CONFIG_DIR="$deps/opencv-install/cmake" > "$work/configure.log"
cmake --build "$work/build" -j "$jobs"
rm -f "${out:?}"/*vectorizer.*
if [ "$target" = native ]; then
  cp "$work"/build/libvectorizer.* "$out/"
else
  cp "$work/build/vectorizer.js" "$work/build/vectorizer.wasm" "$out/"
fi
if [ "$variant" = wasm ]; then
  mkdir -p "$check"
  cp "$work/build/magnitude_check.js" "$work/build/magnitude_check.wasm" "$check/"
fi
(cd "$out" && ls -l && shasum -a 256 *vectorizer.*)
