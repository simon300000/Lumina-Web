# SPDX-License-Identifier: AGPL-3.0-only
cmake_minimum_required(VERSION 3.24)
project(lumina_heif LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
add_executable(heif binding.cpp)
target_include_directories(heif PRIVATE ${PREFIX}/include)
target_compile_options(heif PRIVATE -Wall)
target_link_libraries(heif PRIVATE ${PREFIX}/lib/libheif.a ${PREFIX}/lib/libde265.a)
set_target_properties(heif PROPERTIES SUFFIX ".js")
target_link_options(heif PRIVATE
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sFILESYSTEM=0
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=16MB -sSTACK_SIZE=8MB
  -sMEMORY_GROWTH_GEOMETRIC_STEP=0 -sABORTING_MALLOC=0
  -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString
  --no-entry)
