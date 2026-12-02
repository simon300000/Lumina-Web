#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Compiles magnitude_check.cpp for gen_vectorizer_magnitude.py and pipeline_stages.cpp for
# check_vectorizer_stages.py, linked to the wheel's OpenCV ("wheel") and to our native one ("ours").
# Needs "native/wasm/vectorizer/build.sh native" first. Linking only reads the wheel's libraries.
# Only run the programs in the oracle's sandbox.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$(pwd -P)"
. tools/env.sh
for dir in build build/oracle build/oracle/opencv-ops; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
deps="$root/build/deps/vectorizer-native"
opencv="$deps/opencv-install"
wheel="$LUMINA_TOOLCHAIN_DIR/oracle/lib/python3.12/site-packages/neroued_vectorizer/.dylibs"
out="$root/build/oracle/opencv-ops"; mkdir -p "$out"
wasm=native/wasm/vectorizer src=native/neroued_vectorizer/src clipper=third_party/Clipper2/CPP/Clipper2Lib
wheel_libs=("$wheel"/libopencv_{imgproc,core}.4.13.0.dylib)
our_libs=("$opencv"/lib/libopencv_{imgproc,core}.a -lz -framework Accelerate)

flags=(-std=c++20 -O2 -ffp-contract=off "-I$opencv/include/opencv4")
clang++ "${flags[@]}" "$wasm/tests/magnitude_check.cpp" "${wheel_libs[@]}" -o "$out/magnitude-wheel"
if [ "${1:-}" = magnitude ]; then exit; fi

# The sources and definitions of native/wasm/vectorizer/CMakeLists.txt, with the options of its release build
defs=(-O3 -DNDEBUG -DNV_HAS_LCMS2=1 -DCMS_NO_PTHREADS=1 -DCMS_NO_REGISTER_KEYWORD=1 -DNV_HAS_POTRACE=1
  '-DPOTRACE="potrace"' '-DVERSION="1.16"' -DHAVE_INTTYPES_H=1 -DHAVE_STDINT_H=1)
include=("-I$wasm/stubs" "-I$wasm/tests" "-I$wasm" "-I$src" -Inative/neroued_vectorizer/include "-I$clipper/include"
  "-I$deps/potrace/src" "-I$deps/lcms2/include" "-I$deps/jpeg-install/include" "-I$opencv/include/opencv4")
objects=()
compile() { # compiler source options...
  local compiler="$1" source="$2" object
  shift 2
  object="$out/$(basename "$(dirname "$source")")-$(basename "$source").o"
  "$compiler" "$@" "${defs[@]}" "${include[@]}" -fno-fast-math -c "$source" -o "$object"
  objects+=("$object")
}
for file in "$wasm"/tests/{pipeline_stages,color_segment_stages}.cpp "$wasm/icc.cpp" "$src"/preprocess/preprocess.cpp \
  "$src"/segment/{slic,morphology}.cpp "$src"/boundary/{boundary_graph,subpixel_refine,aa_detector}.cpp \
  "$src"/contour/{assembly,thin_line}.cpp "$src"/curve/{bezier,fitting}.cpp "$src"/trace/{potrace,coverage,topology}.cpp \
  "$src"/output/{svg_writer,shape_merge}.cpp "$clipper/src/clipper.engine.cpp"; do
  compile clang++ "$file" -std=c++20 -include iterator
done
for file in "$deps"/lcms2/src/*.c "$deps"/potrace/src/{potracelib,trace,decompose,curve}.c; do compile clang "$file"; done
clang++ "${objects[@]}" "$deps/jpeg-install/lib/libjpeg.a" "${our_libs[@]}" -o "$out/stages-ours"
clang++ "${objects[@]}" "$deps/jpeg-install/lib/libjpeg.a" "${wheel_libs[@]}" -o "$out/stages-wheel"
