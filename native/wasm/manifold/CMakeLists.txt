# SPDX-License-Identifier: AGPL-3.0-only
# Manifold 3.5.5 (Apache-2.0) with Clipper2 46f63917 (BSL-1.0) as static libraries inside
# their own WebAssembly module. build.sh prepares the source copies and explains the options.
cmake_minimum_required(VERSION 3.20)
project(lumina_manifold LANGUAGES CXX)

# PyPI wheel (pyproject.toml): -DMANIFOLD_PYBIND=ON -DMANIFOLD_CBIND=OFF -DMANIFOLD_PAR=ON
# -DMANIFOLD_TEST=OFF -DBUILD_SHARED_LIBS=OFF, Release. Here: no Python/C/JS bindings and
# MANIFOLD_PAR=OFF (no TBB, no threads). Release adds -O3 -ffp-contract=off
# -fexcess-precision=standard to Manifold (its CMakeLists.txt), as in the wheel.
set(MANIFOLD_PAR OFF CACHE BOOL "" FORCE)
set(MANIFOLD_CROSS_SECTION ON CACHE BOOL "" FORCE)
set(MANIFOLD_CROSS_SECTION_BACKEND clipper2 CACHE STRING "" FORCE)
set(MANIFOLD_TEST OFF CACHE BOOL "" FORCE)
set(MANIFOLD_PYBIND OFF CACHE BOOL "" FORCE)
set(MANIFOLD_CBIND OFF CACHE BOOL "" FORCE)
set(MANIFOLD_JSBIND OFF CACHE BOOL "" FORCE)
set(MANIFOLD_DEBUG OFF CACHE BOOL "" FORCE)
set(MANIFOLD_DOWNLOADS OFF CACHE BOOL "" FORCE)
set(MANIFOLD_USE_BUILTIN_CLIPPER2 ON CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)
# FetchContent takes the prepared copy instead of downloading. manifoldDeps.cmake checks the
# mixed-case name, FetchContent the upper-case one.
set(FETCHCONTENT_SOURCE_DIR_Clipper2 "${CLIPPER2_SOURCE}" CACHE PATH "" FORCE)
set(FETCHCONTENT_SOURCE_DIR_CLIPPER2 "${CLIPPER2_SOURCE}" CACHE PATH "" FORCE)
set(FETCHCONTENT_FULLY_DISCONNECTED ON CACHE BOOL "" FORCE)

# Clipper2 uses std::back_inserter without including <iterator>, which libc++ 23 no longer
# includes on the way. Force the header instead of patching the sources.
add_compile_options(-fwasm-exceptions "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include iterator>")
add_subdirectory("${MANIFOLD_SOURCE}" manifold EXCLUDE_FROM_ALL)

add_executable(lumina_manifold binding.cpp)
target_compile_features(lumina_manifold PRIVATE cxx_std_17)
target_compile_options(lumina_manifold PRIVATE -O3 -ffp-contract=off)
target_link_libraries(lumina_manifold PRIVATE manifold)
set_target_properties(lumina_manifold PROPERTIES OUTPUT_NAME manifold SUFFIX .js)
target_link_options(lumina_manifold PRIVATE
  -fwasm-exceptions
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  -sSTACK_SIZE=8MB
  -sFILESYSTEM=0
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAP32','HEAPU32','HEAPF32','HEAPF64','UTF8ToString']"
  --no-entry)
