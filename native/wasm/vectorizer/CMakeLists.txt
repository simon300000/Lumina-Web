# SPDX-License-Identifier: AGPL-3.0-only
# neroued_vectorizer 0.3.0 with a pixel interface. Called by build.sh.
cmake_minimum_required(VERSION 3.24)
project(lumina_vectorizer LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

foreach(dir LCMS2_DIR ZLIB_DIR JPEG_DIR OPENCV_CONFIG_DIR)
  if(NOT IS_DIRECTORY "${${dir}}")
    message(FATAL_ERROR "${dir} is not set: use build.sh")
  endif()
endforeach()
find_package(OpenCV 4.14.0 EXACT CONFIG REQUIRED COMPONENTS core imgproc
  NO_DEFAULT_PATH NO_CMAKE_FIND_ROOT_PATH PATHS "${OPENCV_CONFIG_DIR}")

set(NV ${CMAKE_CURRENT_SOURCE_DIR}/../../neroued_vectorizer)
# Without the optional quality metrics (they need LunaSVG): no part of Lumina's interface asks for them.
file(GLOB_RECURSE NV_SOURCES CONFIGURE_DEPENDS ${NV}/src/*.cpp)
list(FILTER NV_SOURCES EXCLUDE REGEX "/src/(vectorizer|logging|eval/quality)\\.cpp$")
list(LENGTH NV_SOURCES count)
if(NOT count EQUAL 22)
  message(FATAL_ERROR "expected 22 vectorizer source files, found ${count}")
endif()
file(GLOB LCMS2_SOURCES ${LCMS2_DIR}/src/*.c)

add_executable(vectorizer binding.cpp ${NV_SOURCES} ${LCMS2_SOURCES}
  ${ZLIB_DIR}/adler32.c ${ZLIB_DIR}/crc32.c ${ZLIB_DIR}/inffast.c ${ZLIB_DIR}/inflate.c
  ${ZLIB_DIR}/inftrees.c ${ZLIB_DIR}/uncompr.c ${ZLIB_DIR}/zutil.c)
target_include_directories(vectorizer PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/stubs # spdlog/logger.h, opencv2/imgcodecs.hpp
  ${NV}/src ${NV}/include ${LCMS2_DIR}/include ${ZLIB_DIR} ${JPEG_DIR}/include)
target_compile_definitions(vectorizer PRIVATE NV_HAS_LCMS2=1 CMS_NO_REGISTER_KEYWORD=1)
target_compile_options(vectorizer PRIVATE -Wall -Wno-unknown-pragmas -Wno-unused-function
  -Wno-deprecated-non-prototype)
target_link_libraries(vectorizer PRIVATE opencv_imgproc opencv_core ${JPEG_DIR}/lib/libjpeg.a)
set_target_properties(vectorizer PROPERTIES SUFFIX ".js"
  LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/library.js")
target_link_options(vectorizer PRIVATE
  "--js-library=${CMAKE_CURRENT_SOURCE_DIR}/library.js"
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sFILESYSTEM=0
  # The Workers start before the first call (as in svg-core), so std::thread never waits for the
  # event loop of the calling Worker.
  "-sPTHREAD_POOL_SIZE=Module['threads']-1" -sPTHREAD_POOL_SIZE_STRICT=2
  -sDEFAULT_PTHREAD_STACK_SIZE=2MB -sSTACK_SIZE=8MB
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=32MB -sABORTING_MALLOC=0
  -sINCOMING_MODULE_JS_API=locateFile,wasmBinary,mainScriptUrlOrBlob
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','wasmMemory','PThread']"
  --no-entry)
