# SPDX-License-Identifier: AGPL-3.0-only
# mapbox/earcut.hpp v3.2.3 (ISC), the version bundled in the mapbox-earcut 2.1.0
# wheels used by upstream (the wheel copy only adds #include <type_traits>).
cmake_minimum_required(VERSION 3.20)
project(lumina_earcut LANGUAGES CXX)

add_executable(lumina_earcut binding.cpp)
target_compile_features(lumina_earcut PRIVATE cxx_std_17)
target_compile_options(lumina_earcut PRIVATE -fwasm-exceptions)
target_include_directories(lumina_earcut PRIVATE
  "${CMAKE_CURRENT_SOURCE_DIR}/../../../third_party/earcut.hpp/include")
set_target_properties(lumina_earcut PROPERTIES OUTPUT_NAME earcut SUFFIX .mjs)
target_link_options(lumina_earcut PRIVATE
  -fwasm-exceptions
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  -sSTACK_SIZE=8MB
  -sFILESYSTEM=0
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAPU32','HEAPF64']"
  --no-entry)
