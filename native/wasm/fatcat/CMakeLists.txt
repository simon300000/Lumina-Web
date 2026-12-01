# SPDX-License-Identifier: AGPL-3.0-only
# Called by build.sh with a patched copy of fatcat-metadata and the pinned dependencies.
cmake_minimum_required(VERSION 3.20)
project(fatcat_wasm LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
# fatcat uses newlocale/strtod_l, which need _GNU_SOURCE.
# Legacy WebAssembly exceptions are needed by the oldest supported browsers.
add_compile_options(-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1 -D_GNU_SOURCE)
add_link_options(-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1)

# Upstream would use system packages or download these when they are missing.
add_library(nlohmann_json INTERFACE)
target_include_directories(nlohmann_json INTERFACE "${DEPS_DIR}/nlohmann_json/include")
add_library(tinyxml2 STATIC "${DEPS_DIR}/tinyxml2/tinyxml2.cpp")
target_include_directories(tinyxml2 PUBLIC "${DEPS_DIR}/tinyxml2")

set(FATCAT "${DEPS_DIR}/fatcat-metadata")
file(READ "${FATCAT}/compatibility/current-src/translations/supported-targets.json"
  FATCAT_SUPPORTED_TARGETS_JSON)
configure_file("${FATCAT}/cpp/cmake/supported_targets.h.in" generated/supported_targets.h @ONLY)

file(GLOB fatcat_sources CONFIGURE_DEPENDS "${FATCAT}/cpp/src/*.cpp")
list(LENGTH fatcat_sources count)
if(NOT count EQUAL 16)
  message(FATAL_ERROR "expected 16 fatcat source files, found ${count}")
endif()
add_executable(fatcat binding.cpp ${fatcat_sources})
target_include_directories(fatcat PRIVATE ../common "${FATCAT}/cpp/include"
  "${CMAKE_CURRENT_BINARY_DIR}/generated")
target_link_libraries(fatcat PRIVATE nlohmann_json tinyxml2)
target_compile_definitions(fatcat PRIVATE FATCAT_DATA_SHA256="${FATCAT_DATA_SHA256}")
set_target_properties(fatcat PROPERTIES SUFFIX .js)
target_link_options(fatcat PRIVATE
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  -sFORCE_FILESYSTEM=1
  # JSON parsing, preset inheritance and std::regex are recursive.
  -sSTACK_SIZE=8MB
  -sSTACK_OVERFLOW_CHECK=1
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  -sINCOMING_MODULE_JS_API=locateFile,wasmBinary
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','FS','UTF8ToString']"
  --no-entry)
