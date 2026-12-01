// SPDX-License-Identifier: AGPL-3.0-only
#pragma once
// OpenCV custom HAL. The macOS arm64 wheel uses Carotene and KleidiCV; these are the functions
// used by Lumina-Layers for which they do not return the same pixels as OpenCV's own code.

#ifdef OPENCV_IMGPROC_HAL_REPLACEMENT_HPP

#include "carotene.hpp"
#include "kleidicv.hpp"

// One-channel INTER_LINEAR. KleidiCV comes first, then Carotene, then OpenCV, as in the wheel with
// more than one thread. Carotene's own code for both scales in 1..2 is not reached in that order.
static inline int lumina_resize(int src_type, const uchar *src, size_t src_step, int src_width, int src_height,
                                uchar *dst, size_t dst_step, int dst_width, int dst_height, double inv_scale_x,
                                double inv_scale_y, int interpolation) {
  if (src_type != CV_8UC1 || interpolation != CV_HAL_INTER_LINEAR)
    return CV_HAL_ERROR_NOT_IMPLEMENTED;
  if (lumina_kleidicv::resize_linear_1ch(src, src_step, src_width, src_height, dst, dst_step, dst_width, dst_height))
    return CV_HAL_ERROR_OK;
  if (!lumina_carotene::is_resize_linear_supported(src_width, dst_width, dst_height))
    return CV_HAL_ERROR_NOT_IMPLEMENTED;
  lumina_carotene::resize_linear_1ch(src, src_step, src_width, src_height, dst, dst_step, dst_width, dst_height,
                                     (float)(1.0 / inv_scale_x), (float)(1.0 / inv_scale_y));
  return CV_HAL_ERROR_OK;
}
#undef cv_hal_resize
#define cv_hal_resize lumina_resize

static inline int lumina_cvtBGRtoHSV(const uchar *src, size_t src_step, uchar *dst, size_t dst_step, int width,
                                     int height, int depth, int scn, bool swap_blue, bool full_range, bool is_hsv) {
  if (depth != CV_8U || scn != 3 || full_range || !is_hsv)
    return CV_HAL_ERROR_NOT_IMPLEMENTED;
  lumina_carotene::bgr2hsv(src, src_step, dst, dst_step, width, height, swap_blue);
  return CV_HAL_ERROR_OK;
}
#undef cv_hal_cvtBGRtoHSV
#define cv_hal_cvtBGRtoHSV lumina_cvtBGRtoHSV

#endif
