# SPDX-License-Identifier: AGPL-3.0-only
# GEOS (LGPL-2.1) is built from the pinned submodule as a static library inside
# its own WebAssembly module; nothing else is linked into this module.
cmake_minimum_required(VERSION 3.20)
project(lumina_geos LANGUAGES CXX)

set(LUMINA_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../../..")

# Same configuration as the Shapely 2.2.0 wheels (ci/install_geos.sh: Release,
# BUILD_TESTING=OFF). GEOS itself adds -ffp-contract=off.
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(BUILD_GEOSOP OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
# libc++ 23 dropped transitive includes that GEOS 3.14.1 relies on. Force the
# missing standard headers instead of patching the submodule.
add_compile_options(-fwasm-exceptions
  "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include type_traits>"
  "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include algorithm>")
add_subdirectory("${LUMINA_ROOT}/third_party/geos" geos EXCLUDE_FROM_ALL)

add_executable(lumina_geos binding.cpp)
target_compile_features(lumina_geos PRIVATE cxx_std_17)
target_compile_options(lumina_geos PRIVATE -ffp-contract=off)
target_link_libraries(lumina_geos PRIVATE geos_c geos)
set_target_properties(lumina_geos PROPERTIES OUTPUT_NAME geos SUFFIX .mjs)
target_link_options(lumina_geos PRIVATE
  -fwasm-exceptions
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  -sSTACK_SIZE=8MB
  -sFILESYSTEM=0
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAP32','HEAPU32','HEAPF64']"
  --no-entry)
