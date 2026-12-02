# SPDX-License-Identifier: AGPL-3.0-only
# The raw_r target of rawpy 0.28.0's LibRaw build (LibRaw-cmake 6e26c9e7), without the parts that
# cannot change rawpy's results: Jasper (linked into the wheel, but LibRaw 0.22.2 never calls it) and
# Little CMS (only used with ICC profile parameters that rawpy does not have).
cmake_minimum_required(VERSION 3.24)
project(lumina_libraw LANGUAGES C CXX)

file(GLOB_RECURSE SOURCES "${LIBRAW_DIR}/src/*.cpp")
list(FILTER SOURCES EXCLUDE REGEX "_ph\\.cpp$")
# GLOB order must not depend on the file system.
list(SORT SOURCES)
set(ZLIB_SOURCES)
foreach(name adler32 crc32 inffast inflate inftrees uncompr zutil)
  list(APPEND ZLIB_SOURCES "${ZLIB_DIR}/${name}.c")
endforeach()

add_executable(libraw binding.cpp ${SOURCES} ${ZLIB_SOURCES})
target_include_directories(libraw PRIVATE ${CMAKE_CURRENT_SOURCE_DIR} ${LIBRAW_DIR} ${ZLIB_DIR} ${JPEG_DIR}/include)
target_compile_definitions(libraw PRIVATE
  LIBRAW_NODLL USE_ZLIB USE_JPEG USE_JPEG8 USE_X3FTOOLS USE_6BY9RPI)
target_compile_options(libraw PRIVATE -w)
target_link_libraries(libraw PRIVATE ${JPEG_DIR}/lib/libjpeg.a)
set_target_properties(libraw PROPERTIES SUFFIX ".js")
target_link_options(libraw PRIVATE
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sFILESYSTEM=0
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=16MB -sSTACK_SIZE=8MB
  -sMEMORY_GROWTH_GEOMETRIC_STEP=0 -sABORTING_MALLOC=0
  -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString
  --no-entry)
