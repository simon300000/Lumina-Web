# SPDX-License-Identifier: AGPL-3.0-only
# neroued_vectorizer 0.2.0 V1 with a pixel interface. Emscripten builds produce vectorizer.js/.wasm;
# native builds produce a shared library with the same C ABI for comparison.
cmake_minimum_required(VERSION 3.24)
project(lumina_vectorizer LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

foreach(dir NV_SOURCE_DIR CLIPPER2_DIR POTRACE_DIR LCMS2_DIR JPEG_DIR)
  if(NOT IS_DIRECTORY "${${dir}}")
    message(FATAL_ERROR "${dir} is not set: use build.sh")
  endif()
endforeach()
find_package(OpenCV 4.13.0 EXACT CONFIG REQUIRED COMPONENTS core imgproc
  NO_DEFAULT_PATH NO_CMAKE_FIND_ROOT_PATH PATHS "${OPENCV_CONFIG_DIR}")

set(NV ${NV_SOURCE_DIR}/src)
file(GLOB LCMS2_SOURCES ${LCMS2_DIR}/src/*.c)
set(SOURCES
  binding.cpp
  icc.cpp
  ${LCMS2_SOURCES}
  ${NV}/pipeline.cpp
  ${NV}/preprocess/preprocess.cpp
  ${NV}/segment/color_segment.cpp
  ${NV}/segment/slic.cpp
  ${NV}/segment/morphology.cpp
  ${NV}/boundary/boundary_graph.cpp
  ${NV}/boundary/subpixel_refine.cpp
  ${NV}/boundary/aa_detector.cpp
  ${NV}/contour/assembly.cpp
  ${NV}/contour/thin_line.cpp
  ${NV}/curve/bezier.cpp
  ${NV}/curve/fitting.cpp
  ${NV}/trace/potrace.cpp
  ${NV}/trace/coverage.cpp
  ${NV}/trace/topology.cpp
  ${NV}/output/svg_writer.cpp
  ${NV}/output/shape_merge.cpp
  ${CLIPPER2_DIR}/CPP/Clipper2Lib/src/clipper.engine.cpp
  # The four files used by upstream's ci/potrace-CMakeLists.txt
  ${POTRACE_DIR}/src/potracelib.c
  ${POTRACE_DIR}/src/trace.c
  ${POTRACE_DIR}/src/decompose.c
  ${POTRACE_DIR}/src/curve.c)

if(EMSCRIPTEN)
  add_executable(vectorizer ${SOURCES})
else()
  add_library(vectorizer SHARED ${SOURCES})
  set_target_properties(vectorizer PROPERTIES C_VISIBILITY_PRESET hidden CXX_VISIBILITY_PRESET hidden)
endif()

target_include_directories(vectorizer PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/stubs # spdlog/spdlog.h, opencv2/imgcodecs.hpp
  ${NV}
  ${NV_SOURCE_DIR}/include
  ${CLIPPER2_DIR}/CPP/Clipper2Lib/include
  ${POTRACE_DIR}/src
  ${LCMS2_DIR}/include
  ${JPEG_DIR}/include)
target_compile_definitions(vectorizer PRIVATE
  NV_HAS_LCMS2=1 CMS_NO_PTHREADS=1 CMS_NO_REGISTER_KEYWORD=1
  NV_HAS_POTRACE=1 POTRACE="potrace" VERSION="1.16" HAVE_INTTYPES_H=1 HAVE_STDINT_H=1)
target_compile_options(vectorizer PRIVATE -Wall -Wno-unknown-pragmas -Wno-unused-function
  # Clipper2 2.0.1 uses std::back_inserter without including <iterator>.
  "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include iterator>")
if(EMSCRIPTEN)
  # Outside its own build, OpenCV only uses WebAssembly SIMD with this definition.
  set_source_files_properties(${NV}/segment/slic.cpp PROPERTIES
    COMPILE_FLAGS "-DCV_WASM_SIMD=1 -include wasm_simd128.h")
endif()
target_link_libraries(vectorizer PRIVATE opencv_imgproc opencv_core ${JPEG_DIR}/lib/libjpeg.a)

if(NV_PROFILE)
  target_compile_definitions(vectorizer PRIVATE NV_STAGE_LOG=1)
  target_link_options(vectorizer PRIVATE --profiling-funcs)
endif()

if(EMSCRIPTEN)
  set_target_properties(vectorizer PROPERTIES SUFFIX ".js")
  target_link_options(vectorizer PRIVATE
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sFILESYSTEM=0
    -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=16MB -sSTACK_SIZE=8MB
    -sMEMORY_GROWTH_GEOMETRIC_STEP=0 -sABORTING_MALLOC=0
    -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF64,UTF8ToString
    --no-entry)

  # For web/test/vectorizer/magnitude.test.ts: the same OpenCV library, but not part of the site
  add_executable(magnitude_check tests/magnitude_check.cpp)
  set_target_properties(magnitude_check PROPERTIES SUFFIX ".js")
  target_link_libraries(magnitude_check PRIVATE opencv_core)
  target_link_options(magnitude_check PRIVATE
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1
    -sEXPORTED_FUNCTIONS=_malloc -sEXPORTED_RUNTIME_METHODS=HEAPU8 --no-entry)
endif()
