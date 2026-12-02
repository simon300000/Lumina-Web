# SPDX-License-Identifier: AGPL-3.0-only
# Called by build.sh with patched copies of the dependencies. Compile options follow
# native/lumina-svg-core/CMakeLists.txt: Release (-O3 -DNDEBUG), C++17 without extensions, and
# the compiler's default floating-point options. Two settings make decisions follow the macOS
# arm64 wheel, the reference platform: fma_compile.py rounds contracted expressions once, and
# LUMINA_SVG_REFERENCE_REAL (src/reference_real.h) replaces long double in selected code.
cmake_minimum_required(VERSION 3.20)
project(lumina_svg_core_wasm LANGUAGES C CXX)

set(SVG_CORE "${CMAKE_CURRENT_SOURCE_DIR}/../../lumina-svg-core")
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
# Clipper2 relies on a transitive <iterator> include that libc++ 23 removed.
add_compile_options(-pthread -fwasm-exceptions
  "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include iterator>")
add_link_options(-pthread -fwasm-exceptions)
add_compile_definitions(LUMINA_SVG_REFERENCE_REAL=double)

set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(LUNASVG_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(LUNASVG_DISABLE_LOAD_SYSTEM_FONTS ON CACHE BOOL "" FORCE)
set(USE_SYSTEM_PLUTOVG OFF CACHE BOOL "" FORCE)
set(CLIPPER2_TESTS OFF CACHE BOOL "" FORCE)
set(CLIPPER2_EXAMPLES OFF CACHE BOOL "" FORCE)
set(CLIPPER2_UTILS OFF CACHE BOOL "" FORCE)
set(CLIPPER2_USINGZ OFF CACHE STRING "" FORCE)
add_subdirectory("${DEPS_DIR}/lunasvg" lunasvg EXCLUDE_FROM_ALL)
add_subdirectory("${DEPS_DIR}/Clipper2/CPP" clipper2 EXCLUDE_FROM_ALL)

target_sources(lunasvg PRIVATE
  ${SVG_CORE}/src/recorder/alpha.cpp
  ${SVG_CORE}/src/recorder/capability.cpp
  ${SVG_CORE}/src/recorder/exact_path.cpp
  ${SVG_CORE}/src/recorder/numeric.cpp
  ${SVG_CORE}/src/recorder/path_precision.cpp
  ${SVG_CORE}/src/recorder/source_area.cpp
  ${SVG_CORE}/src/recorder/transform.cpp)
target_include_directories(lunasvg PRIVATE ${SVG_CORE}/include)

add_executable(svg_core
  binding.cpp
  strtod.c
  ${SVG_CORE}/src/coordinate_projection.cpp
  ${SVG_CORE}/src/geometry_kernel.cpp
  ${SVG_CORE}/src/hole_compensation.cpp
  ${SVG_CORE}/src/paint_command.cpp
  ${SVG_CORE}/src/result.cpp
  ${SVG_CORE}/src/stroke_expander.cpp)
target_include_directories(svg_core PRIVATE ${SVG_CORE}/include ${SVG_CORE}/src)
target_link_libraries(svg_core PRIVATE lunasvg::lunasvg Clipper2)
set_target_properties(svg_core PROPERTIES OUTPUT_NAME svg-core SUFFIX .js
  LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/library.js;${CMAKE_CURRENT_SOURCE_DIR}/pre.js")
target_link_options(svg_core PRIVATE
  "--js-library=${CMAKE_CURRENT_SOURCE_DIR}/library.js"
  "--pre-js=${CMAKE_CURRENT_SOURCE_DIR}/pre.js"
  # Same results as musl, but without its software long double for common numbers.
  -Wl,--wrap=strtod
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  # The pool is created before the first call, so std::thread never needs the event loop of
  # the calling Worker. In browsers, threads above the limit fail to start; svg-core then
  # continues with fewer. (Node can always create more Workers, so it ignores the strict limit.)
  "-sPTHREAD_POOL_SIZE=Module['threads']-1"
  -sPTHREAD_POOL_SIZE_STRICT=2
  -sDEFAULT_PTHREAD_STACK_SIZE=2MB
  -sSTACK_SIZE=8MB
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  -sINCOMING_MODULE_JS_API=locateFile,wasmBinary,mainScriptUrlOrBlob
  "-sEXPORTED_FUNCTIONS=['_malloc','_free','_setenv','_unsetenv']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','wasmMemory','stringToNewUTF8','PThread']"
  --no-entry)

# The upstream C++ regression test for the integer predicates, run with Node.
add_executable(predicates ${SVG_CORE}/tests/canonical_predicates_regression.cpp)
set_target_properties(predicates PROPERTIES SUFFIX .cjs)
target_include_directories(predicates PRIVATE ${SVG_CORE}/src)
target_link_libraries(predicates PRIVATE Clipper2)
target_link_options(predicates PRIVATE -sENVIRONMENT=node,worker -sEXIT_RUNTIME=1 -sSTACK_SIZE=8MB)

add_executable(destructor_test destructor_test.cpp)
set_target_properties(destructor_test PROPERTIES SUFFIX .cjs)
target_include_directories(destructor_test PRIVATE
  ${SVG_CORE}/include ${SVG_CORE}/src ${DEPS_DIR}/lunasvg/source)
target_link_libraries(destructor_test PRIVATE lunasvg::lunasvg plutovg::plutovg Clipper2)
target_link_options(destructor_test PRIVATE -sENVIRONMENT=node,worker -sEXIT_RUNTIME=1
  -sALLOW_MEMORY_GROWTH=1)

add_executable(strtod_test strtod.c strtod_test.c)
set_target_properties(strtod_test PROPERTIES SUFFIX .cjs)
target_link_options(strtod_test PRIVATE -Wl,--wrap=strtod -sENVIRONMENT=node,worker -sEXIT_RUNTIME=1)
