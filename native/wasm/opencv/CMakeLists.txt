# SPDX-License-Identifier: AGPL-3.0-only
cmake_minimum_required(VERSION 3.24)
project(lumina_opencv LANGUAGES C CXX)

find_package(OpenCV 5.1.0 EXACT CONFIG REQUIRED COMPONENTS core geometry imgproc imgcodecs
  NO_DEFAULT_PATH NO_CMAKE_FIND_ROOT_PATH PATHS "${OPENCV_CONFIG_DIR}")

add_executable(opencv binding.cpp)
target_compile_features(opencv PRIVATE cxx_std_17)
target_link_libraries(opencv PRIVATE opencv_imgcodecs opencv_imgproc opencv_geometry opencv_core)
set_target_properties(opencv PROPERTIES SUFFIX .mjs)
target_link_options(opencv PRIVATE
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=32MB -sSTACK_SIZE=8MB
  -sMEMORY_GROWTH_GEOMETRIC_STEP=0 -sABORTING_MALLOC=0 -sEXIT_RUNTIME=0
  -sEXPORTED_FUNCTIONS=_main,_malloc,_free
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString,stringToUTF8,lengthBytesUTF8)
