# SPDX-License-Identifier: AGPL-3.0-only
# Called by build.sh with a patched copy of neroued_3mf and the pinned zlib.
cmake_minimum_required(VERSION 3.20)
project(n3mf_wasm LANGUAGES C CXX)

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# Legacy WebAssembly exceptions are needed by the oldest supported browsers.
add_compile_options(-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1)
add_link_options(-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=1)

# Upstream silently writes uncompressed files when it does not find zlib.
set(ZLIB "${DEPS_DIR}/zlib")
add_library(z STATIC
  ${ZLIB}/adler32.c ${ZLIB}/crc32.c ${ZLIB}/deflate.c ${ZLIB}/trees.c ${ZLIB}/zutil.c
  ${ZLIB}/compress.c ${ZLIB}/inflate.c ${ZLIB}/inftrees.c ${ZLIB}/inffast.c)
target_include_directories(z PUBLIC "${ZLIB}")

set(N3MF "${DEPS_DIR}/neroued_3mf")
set(N3MF_VERSION 0.4.2)
set(PROJECT_VERSION 0.4.2)
set(PROJECT_VERSION_MAJOR 0)
set(PROJECT_VERSION_MINOR 4)
set(PROJECT_VERSION_PATCH 2)
configure_file("${N3MF}/include/neroued/3mf/version.h.in"
  "${CMAKE_CURRENT_BINARY_DIR}/include/neroued/3mf/version.h" @ONLY)

# OpenMP stays off: it would also keep whole XML sections in memory.
add_executable(n3mf binding.cpp
  ${N3MF}/src/types.cpp ${N3MF}/src/builder.cpp ${N3MF}/src/zip.cpp
  ${N3MF}/src/opc.cpp ${N3MF}/src/writer.cpp ${N3MF}/src/watermark_detect.cpp)
target_include_directories(n3mf PRIVATE ../common "${N3MF}/include" "${N3MF}/src"
  "${CMAKE_CURRENT_BINARY_DIR}/include")
target_compile_definitions(n3mf PRIVATE NEROUED_3MF_HAS_ZLIB=1)
target_link_libraries(n3mf PRIVATE z)
set_target_properties(n3mf PROPERTIES SUFFIX .js)
target_link_options(n3mf PRIVATE
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  # The XML writer keeps 64 KiB plus 16 KiB buffers on the stack.
  -sSTACK_SIZE=1MB
  -sSTACK_OVERFLOW_CHECK=1
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  # Grow in small steps so that a large mesh does not reserve much unused memory.
  -sMEMORY_GROWTH_GEOMETRIC_STEP=0.05
  -sINCOMING_MODULE_JS_API=locateFile,wasmBinary
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8']"
  --no-entry)
