# SPDX-License-Identifier: AGPL-3.0-only
# libexpat 2.9.0 (MIT), the version used by upstream's CPython 3.12.16.
cmake_minimum_required(VERSION 3.20)
project(lumina_expat LANGUAGES C)

set(EXPAT_LIB "${CMAKE_CURRENT_SOURCE_DIR}/../../../third_party/expat/expat/lib")

add_executable(lumina_expat binding.c
  ${EXPAT_LIB}/xcs.c ${EXPAT_LIB}/xmlparse.c ${EXPAT_LIB}/xmlrole.c ${EXPAT_LIB}/xmltok.c)
set_target_properties(lumina_expat PROPERTIES OUTPUT_NAME expat SUFFIX .js C_STANDARD 11)
target_include_directories(lumina_expat PRIVATE ${CMAKE_CURRENT_SOURCE_DIR} ${EXPAT_LIB})
target_compile_options(lumina_expat PRIVATE -O3)

# expat limits its own memory use (100 times the input, from 64 MiB). To reach that limit at the
# same point as in CPython, its structures need 64-bit pointers and sizes. Mode 2 compiles for
# wasm64 and then lowers the module to wasm32, so it runs in every browser. Emscripten marks this
# spelling as deprecated, but the pinned version supports it.
target_compile_options(lumina_expat PRIVATE -sMEMORY64=2 -Wno-experimental -Wno-deprecated)
target_link_options(lumina_expat PRIVATE
  -sMEMORY64=2 -Wno-experimental -Wno-deprecated
  -O3
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  -sSTACK_SIZE=8MB
  -sFILESYSTEM=0
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAPU32']"
  --no-entry)
