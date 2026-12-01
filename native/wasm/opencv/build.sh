#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/opencv/opencv.{mjs,wasm} from third_party/opencv5. Nothing is downloaded, and the
# output does not depend on the directory. OpenCV itself is always built from an empty directory, and
# only again when one of its inputs changes: configuring an existing build directory twice gives
# libjpeg-turbo other settings.
#   LUMINA_BUILD_JOBS    parallel jobs (default 6)
#   LUMINA_OPENCV_SIMD   ON (default) or OFF. OFF is only for measurements: its results differ from cv2
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"; root="$(cd "$here/../../.." && pwd -P)"
out="$root/build/wasm/opencv"
[ -z "${LUMINA_OPENCV_OUT+set}" ] || { echo "LUMINA_OPENCV_OUT is not supported; the output directory is $out" >&2; exit 1; }
# This script deletes and writes these paths, so none of them may be a symbolic link.
for path in "$root/build" "$root/build/wasm" "$out" \
  "$out"/{source,cv,install,downloads,binding,opencv.stamp,opencv.mjs,opencv.wasm} \
  "$out"/{configure,build,install,binding-configure}.log; do
  [ ! -L "$path" ] || { echo "refusing to use a symbolic link: $path" >&2; exit 1; }
done

cd "$root"; . tools/env.sh
OPENCV_REVISION=e4f78fbcf1a773fbed69e14500e8b734963eb585
jobs="${LUMINA_BUILD_JOBS:-6}" simd="${LUMINA_OPENCV_SIMD:-ON}"
mkdir -p "$out"
src="$out/source"

[ "$(git -C third_party/opencv5 rev-parse HEAD 2>/dev/null)" = "$OPENCV_REVISION" ] || {
  echo "third_party/opencv5 is not at $OPENCV_REVISION; run:" >&2
  echo "  git submodule update --init --depth 1 third_party/opencv5" >&2
  exit 1
}

launcher=(-DCMAKE_C_COMPILER_LAUNCHER="$here/compile.sh" -DCMAKE_CXX_COMPILER_LAUNCHER="$here/compile.sh")
flags="-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1"
# Error messages contain source paths; use those of the reference wheel instead of local ones.
flags="$flags -ffile-prefix-map=$src=/Users/runner/work/opencv-python/opencv-python/opencv"
flags="$flags -ffile-prefix-map=$out=. -ffile-prefix-map=$here=."
# The HDR decoder reads a temporary file, which Emscripten keeps in memory.
flags="$flags -DOPENCV_HAVE_FILESYSTEM_SUPPORT=1"
[ "$simd" = OFF ] || flags="$flags -msimd128"
common=(-G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_C_FLAGS=$flags" "-DCMAKE_CXX_FLAGS=$flags" "${launcher[@]}")

stamp="$({ echo "$OPENCV_REVISION $simd"; emcc --version | head -1
  cd "$here"; shasum -a 256 build.sh compile.sh hal/* patches/*; } | shasum -a 256)"
if [ "$(cat "$out/opencv.stamp" 2>/dev/null)" != "$stamp" ]; then
  rm -rf "${out:?}"/{opencv.stamp,source,cv,install,downloads}
  mkdir -p "$src"
  git -C third_party/opencv5 archive HEAD -- CMakeLists.txt LICENSE cmake include 3rdparty hal apps \
    platforms doc docs_sphinx samples modules/CMakeLists.txt \
    modules/core modules/flann modules/geometry modules/imgproc modules/imgcodecs | tar -x -C "$src"
  for patch in "$here"/patches/*.patch; do patch -s -p1 -d "$src" < "$patch"; done
  # The image formats are those of the reference wheel.
  emcmake cmake -S "$src" -B "$out/cv" "${common[@]}" \
    -DCMAKE_INSTALL_PREFIX="$out/install" -DOPENCV_CONFIG_INSTALL_PATH=cmake \
    -DOPENCV_DOWNLOAD_PATH="$out/downloads" -DOPENCV_TIMESTAMP=none -DOPENCV_VCSVERSION=5.1.0 \
    -DOpenCV_HAL=lumina_hal -Dlumina_hal_DIR="$here/hal" \
    -DBUILD_LIST=core,flann,geometry,imgproc,imgcodecs -DBUILD_SHARED_LIBS=OFF -DENABLE_PIC=OFF \
    -DCPU_BASELINE= -DCPU_DISPATCH= -DCV_ENABLE_INTRINSICS="$simd" -DCV_TRACE=OFF \
    -DENABLE_CCACHE=OFF -DENABLE_PRECOMPILED_HEADERS=OFF \
    -DWITH_PTHREADS_PF=OFF -DWITH_OPENCL=OFF -DWITH_ITT=OFF -DWITH_LAPACK=OFF -DWITH_EIGEN=OFF \
    -DWITH_PROTOBUF=OFF -DWITH_FLATBUFFERS=OFF -DWITH_IPP=OFF -DWITH_VA=OFF \
    -DWITH_JPEG=ON -DWITH_PNG=ON -DWITH_TIFF=ON -DWITH_WEBP=ON -DWITH_OPENJPEG=ON -DWITH_HARFBUZZ=ON \
    -DWITH_AVIF=OFF -DWITH_OPENEXR=OFF -DWITH_JASPER=OFF -DWITH_SPNG=OFF -DWITH_ZLIB_NG=OFF \
    -DBUILD_ZLIB=ON -DBUILD_JPEG=ON -DBUILD_PNG=ON -DBUILD_TIFF=ON -DBUILD_WEBP=ON \
    -DBUILD_OPENJPEG=ON -DBUILD_HARFBUZZ=ON -DPNG_HARDWARE_OPTIMIZATIONS=OFF \
    -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_DOCS=OFF \
    -DBUILD_opencv_apps=OFF -DBUILD_opencv_js=OFF -DBUILD_JAVA=OFF -DBUILD_opencv_python3=OFF \
    > "$out/configure.log" 2>&1 || { tail -30 "$out/configure.log" >&2; exit 1; }
  # The text of getBuildInformation() contains local paths.
  echo '"OpenCV 5.1.0, built for Lumina-Web\n"' > "$out/cv/modules/core/version_string.inc"
  cmake --build "$out/cv" -j "$jobs" > "$out/build.log" || { tail -30 "$out/build.log" >&2; exit 1; }
  cmake --install "$out/cv" > "$out/install.log"
  echo "$stamp" > "$out/opencv.stamp"
fi

rm -rf "${out:?}/binding"
emcmake cmake -S "$here" -B "$out/binding" "${common[@]}" \
  -DOPENCV_CONFIG_DIR="$out/install/cmake" > "$out/binding-configure.log" 2>&1 ||
  { tail -30 "$out/binding-configure.log" >&2; exit 1; }
cmake --build "$out/binding"
cp "$out/binding/opencv.mjs" "$out/binding/opencv.wasm" "$out/"
(cd "$out" && ls -l opencv.mjs opencv.wasm && shasum -a 256 opencv.mjs opencv.wasm)
