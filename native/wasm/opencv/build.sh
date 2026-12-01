#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$(cd "$here/../../.." && pwd)"
cd "$root"; . tools/env.sh
OPENCV_REVISION=e4f78fbcf1a773fbed69e14500e8b734963eb585
jobs="${LUMINA_BUILD_JOBS:-6}"
out="${LUMINA_OPENCV_OUT:-$root/build/wasm/opencv}"; mkdir -p "$out"; out="$(cd "$out" && pwd)"
simd="${LUMINA_OPENCV_SIMD:-ON}"

[ "$(git -C third_party/opencv5 rev-parse HEAD)" = "$OPENCV_REVISION" ] ||
  { echo "third_party/opencv5 is not at $OPENCV_REVISION" >&2; exit 1; }

src="$out/source"
if [ ! -f "$src/.complete" ]; then
  rm -rf "$src"; mkdir -p "$src"
  git -C third_party/opencv5 archive HEAD -- CMakeLists.txt LICENSE cmake include 3rdparty hal apps platforms doc docs_sphinx samples \
    modules/CMakeLists.txt modules/core modules/flann modules/geometry modules/imgproc modules/imgcodecs | tar -x -C "$src"
  for patch in "$here"/patches/*.patch; do patch -s -p1 -d "$src" < "$patch"; done
  touch "$src/.complete"
fi
launcher=(-DCMAKE_C_COMPILER_LAUNCHER="$here/compile.sh" -DCMAKE_CXX_COMPILER_LAUNCHER="$here/compile.sh")
flags="-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1 -ffile-prefix-map=$src=/Users/runner/work/opencv-python/opencv-python/opencv -ffile-prefix-map=$out=. -ffile-prefix-map=$here=."
# The HDR decoder reads a temporary file, which Emscripten keeps in memory.
flags="$flags -DOPENCV_HAVE_FILESYSTEM_SUPPORT=1"
[ "$simd" = ON ] && flags="$flags -msimd128"
emcmake cmake -G Ninja -S "$src" -B "$out/cv" -DCMAKE_BUILD_TYPE=Release \
  "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags" \
  "${launcher[@]}" -DCMAKE_INSTALL_PREFIX="$out/install" -DOPENCV_CONFIG_INSTALL_PATH=cmake -DOPENCV_TIMESTAMP=none -DOPENCV_VCSVERSION=5.1.0 -DPNG_HARDWARE_OPTIMIZATIONS=OFF \
  -DOPENCV_DOWNLOAD_PATH="$out/downloads" \
  -DOpenCV_HAL=lumina_hal -Dlumina_hal_DIR="$here/hal" \
  -DBUILD_LIST=core,flann,geometry,imgproc,imgcodecs -DBUILD_SHARED_LIBS=OFF -DENABLE_PIC=OFF \
  -DCPU_BASELINE= -DCPU_DISPATCH= -DCV_ENABLE_INTRINSICS=$simd -DCV_TRACE=OFF \
  -DENABLE_CCACHE=OFF -DENABLE_PRECOMPILED_HEADERS=OFF \
  -DWITH_PTHREADS_PF=OFF -DWITH_OPENCL=OFF -DWITH_ITT=OFF -DWITH_LAPACK=OFF -DWITH_EIGEN=OFF \
  -DWITH_PROTOBUF=OFF -DWITH_FLATBUFFERS=OFF -DWITH_IPP=OFF -DWITH_VA=OFF \
  -DWITH_AVIF=OFF -DWITH_OPENEXR=OFF -DWITH_JASPER=OFF -DWITH_SPNG=OFF -DWITH_ZLIB_NG=OFF \
  -DWITH_JPEG=ON -DWITH_PNG=ON -DWITH_TIFF=ON -DWITH_WEBP=ON -DWITH_OPENJPEG=ON -DWITH_HARFBUZZ=ON \
  -DWITH_IMGCODEC_GIF=ON \
  -DBUILD_ZLIB=ON -DBUILD_JPEG=ON -DBUILD_PNG=ON -DBUILD_TIFF=ON -DBUILD_WEBP=ON -DBUILD_OPENJPEG=ON -DBUILD_HARFBUZZ=ON \
  -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_DOCS=OFF -DBUILD_opencv_apps=OFF \
  -DBUILD_opencv_js=OFF -DBUILD_JAVA=OFF -DBUILD_opencv_python3=OFF > "$out/configure.log"
cmake --build "$out/cv" -j "$jobs" > "$out/build.log"
cmake --install "$out/cv" > "$out/install.log"
emcmake cmake -G Ninja -S "$here" -B "$out/binding" -DCMAKE_BUILD_TYPE=Release \
  "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags" "${launcher[@]}" -DOPENCV_CONFIG_DIR="$out/install/cmake" > "$out/binding-configure.log"
cmake --build "$out/binding"
cp "$out/binding/opencv.mjs" "$out/binding/opencv.wasm" "$out/"
(cd "$out" && ls -l opencv.mjs opencv.wasm && shasum -a 256 opencv.mjs opencv.wasm)
