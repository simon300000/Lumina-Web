# SPDX-License-Identifier: AGPL-3.0-only
# Links Pillow 13.0.0's codecs with the library versions used by its wheel.
# Run build.sh, which unpacks the sources and installs the libraries in prefix/.
cmake_minimum_required(VERSION 3.20)
project(lumina_imagecodec LANGUAGES C)

set(THIRD_PARTY "${CMAKE_CURRENT_SOURCE_DIR}/../../../third_party/opencv5/3rdparty")
set(PREFIX "${CMAKE_CURRENT_BINARY_DIR}/prefix")
set(PILLOW "${CMAKE_CURRENT_BINARY_DIR}/src/pillow/src")

# --- libtiff 4.7.2: same codecs as the wheel (no ZSTD, WebP, LERC or JBIG) ---
set(TIFF "${THIRD_PARTY}/libtiff")
set(LIBTIFF_MAJOR_VERSION 4)
set(LIBTIFF_MINOR_VERSION 7)
set(LIBTIFF_MICRO_VERSION 2)
set(LIBTIFF_VERSION 4.7.2)
file(READ "${TIFF}/RELEASE-DATE" LIBTIFF_RELEASE_DATE)
string(STRIP "${LIBTIFF_RELEASE_DATE}" LIBTIFF_RELEASE_DATE)
foreach(bits 8 16 32 64)
  set(TIFF_INT${bits}_T int${bits}_t)
  set(TIFF_UINT${bits}_T uint${bits}_t)
endforeach()
set(TIFF_SSIZE_T int32_t)
set(TIFF_SSIZE_FORMAT PRId32)
set(TIFF_SIZE_FORMAT PRIu32)
set(SIZEOF_SIZE_T 4)
set(HOST_FILLORDER FILLORDER_LSB2MSB)
set(HOST_BIG_ENDIAN 0)
set(STRIP_SIZE_DEFAULT 8192)
set(TIFF_MAX_DIR_COUNT 1048576)
set(STRIPCHOP_DEFAULT ON)
foreach(feature
    HAVE_IEEEFP HAVE_ASSERT_H HAVE_FCNTL_H HAVE_FSEEKO HAVE_STRINGS_H HAVE_SYS_TYPES_H HAVE_UNISTD_H
    CCITT_SUPPORT JPEG_SUPPORT LOGLUV_SUPPORT LZW_SUPPORT NEXT_SUPPORT OJPEG_SUPPORT PACKBITS_SUPPORT
    PIXARLOG_SUPPORT THUNDER_SUPPORT ZIP_SUPPORT LZMA_SUPPORT SUBIFD_SUPPORT MDI_SUPPORT
    DEFAULT_EXTRASAMPLE_AS_ALPHA CHECK_JPEG_YCBCR_SUBSAMPLING
    JPEG_DUAL_MODE_8_12 HAVE_JPEGTURBO_DUAL_MODE_8_12)
  set(${feature} 1)
endforeach()
foreach(header tif_config.h tiffconf.h tiffvers.h)
  configure_file("${TIFF}/${header}.cmake.in" "tiff/${header}" @ONLY)
endforeach()
file(GLOB TIFF_SOURCES CONFIGURE_DEPENDS "${TIFF}/tif_*.c")
list(FILTER TIFF_SOURCES EXCLUDE REGEX "tif_win32\\.c$")
add_library(tiff STATIC ${TIFF_SOURCES})
target_include_directories(tiff PUBLIC "${TIFF}" "${CMAKE_CURRENT_BINARY_DIR}/tiff" "${PREFIX}/include")

# --- libwebp 1.6.0: decoder and demuxer ---
set(WEBP "${THIRD_PARTY}/libwebp")
file(GLOB WEBP_SOURCES CONFIGURE_DEPENDS
  "${WEBP}/src/dec/*.c" "${WEBP}/src/demux/*.c" "${WEBP}/src/dsp/*.c" "${WEBP}/src/utils/*.c")
add_library(webp STATIC ${WEBP_SOURCES})
target_include_directories(webp PUBLIC "${WEBP}" "${WEBP}/src")

# --- Little CMS 2.19.1: only for LAB images ---
set(LCMS "${CMAKE_CURRENT_BINARY_DIR}/src/lcms2")
file(GLOB LCMS_SOURCES CONFIGURE_DEPENDS "${LCMS}/src/*.c")
add_library(lcms2 STATIC ${LCMS_SOURCES})
target_include_directories(lcms2 PUBLIC "${LCMS}/include")
target_compile_definitions(lcms2 PRIVATE CMS_NO_PTHREADS)

# --- Pillow codecs ---
set(PILLOW_SOURCES)
foreach(name Storage Palette Mode Convert ConvertYCbCr Matrix Copy Unpack UnpackYCC Pack
    RawDecode ZipDecode ZipEncode JpegDecode GifDecode PackDecode TiffDecode)
  list(APPEND PILLOW_SOURCES "${PILLOW}/libImaging/${name}.c")
endforeach()
add_executable(imagecodec binding.c font.c jpeg.c lab.c ${PILLOW_SOURCES})
target_include_directories(imagecodec PRIVATE shim "${PILLOW}/libImaging" "${PREFIX}/include/freetype2")
target_compile_options(imagecodec PRIVATE -Wno-c23-extensions)
target_compile_definitions(imagecodec PRIVATE
  HAVE_PROTOTYPES STDC_HEADERS HAVE_UNISTD_H HAVE_LIBZ HAVE_LIBJPEG HAVE_LIBTIFF)
target_link_libraries(imagecodec PRIVATE
  lcms2 tiff webp "${PREFIX}/lib/libjpeg.a" "${PREFIX}/lib/libz.a" "${PREFIX}/lib/liblzma.a"
  "${PREFIX}/lib/libfreetype.a")
set_target_properties(imagecodec PROPERTIES SUFFIX .mjs)
target_link_options(imagecodec PRIVATE
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1
  -sMAXIMUM_MEMORY=4GB
  -sSTACK_SIZE=1MB
  -sFILESYSTEM=0
  "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAPU32']"
  --no-entry)
