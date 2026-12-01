/*
 * By downloading, copying, installing or using the software you agree to this license.
 * If you do not agree to this license, do not download, install,
 * copy or use the software.
 *
 *
 *                           License Agreement
 *                For Open Source Computer Vision Library
 *                        (3-clause BSD License)
 *
 * Copyright (C) 2015, NVIDIA Corporation, all rights reserved.
 * Third party copyrights are property of their respective owners.
 *
 * Redistribution and use in source and binary forms, with or without modification,
 * are permitted provided that the following conditions are met:
 *
 *   * Redistributions of source code must retain the above copyright notice,
 *     this list of conditions and the following disclaimer.
 *
 *   * Redistributions in binary form must reproduce the above copyright notice,
 *     this list of conditions and the following disclaimer in the documentation
 *     and/or other materials provided with the distribution.
 *
 *   * Neither the names of the copyright holders nor the names of the contributors
 *     may be used to endorse or promote products derived from this software
 *     without specific prior written permission.
 *
 * This software is provided by the copyright holders and contributors "as is" and
 * any express or implied warranties, including, but not limited to, the implied
 * warranties of merchantability and fitness for a particular purpose are disclaimed.
 * In no event shall copyright holders or contributors be liable for any direct,
 * indirect, incidental, special, exemplary, or consequential damages
 * (including, but not limited to, procurement of substitute goods or services;
 * loss of use, data, or profits; or business interruption) however caused
 * and on any theory of liability, whether in contract, strict liability,
 * or tort (including negligence or otherwise) arising in any way out of
 * the use of this software, even if advised of the possibility of such damage.
 */
#pragma once
// Scalar C++ versions of the two functions of Carotene 0.0.1 (third_party/opencv5/hal/carotene/src)
// whose results differ from OpenCV's own code. Changed for Lumina-Web: NEON intrinsics are replaced
// by the same arithmetic per pixel.

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace lumina_carotene {

// ---- colorconvert.cpp: rgb2hsv and bgr2hsv with hrange = 180 ----

// FRECPE, one FRECPS step and the conversion of vroundq_u32_f32, for x = 1..1530.
inline int32_t reciprocal(float x, float scale) {
  uint32_t bits;
  std::memcpy(&bits, &x, 4);
  const uint32_t a = (256 + ((bits >> 15) & 255)) * 2 + 1;
  const uint32_t r = ((1u << 19) / a + 1) / 2;
  bits = ((253 - (bits >> 23)) << 23) | ((r & 255) << 15);
  float estimate;
  std::memcpy(&estimate, &bits, 4);
  const float step = 2.0f - estimate * x; // exact
  const float refined = estimate * step;
  return (int32_t)std::nearbyint(refined * scale);
}

struct HsvTables {
  int32_t s[256], h[256];
  HsvTables() {
    s[0] = h[0] = 0; // always multiplied by a difference of 0
    for (int i = 1; i < 256; i++) {
      s[i] = reciprocal((float)i, (float)(255 << 12));
      h[i] = reciprocal((float)(i * 6), (float)(180 << 12));
    }
  }
};

inline void bgr2hsv(const uint8_t *src_base, size_t src_step, uint8_t *dst_base, size_t dst_step, int width,
                    int height, bool swap_blue) {
  static const HsvTables tables;
  const int blue = swap_blue ? 2 : 0;
  const int vector_width = width & ~7;
  for (int y = 0; y < height; y++) {
    const uint8_t *src = src_base + y * src_step;
    uint8_t *dst = dst_base + y * dst_step;
    for (int x = 0; x < width; x++, src += 3, dst += 3) {
      const int b = src[blue], g = src[1], r = src[blue ^ 2];
      const int v = std::max(std::max(r, g), b);
      const int diff = v - std::min(std::min(r, g), b);
      int h = v == r ? g - b : v == g ? b - r + 2 * diff : r - g + 4 * diff;
      if (x < vector_width) {
        const int16_t s16 = (int16_t)((diff * tables.s[v] + 2048) >> 8);
        const int16_t h16 = (int16_t)((h * tables.h[diff] + 2048) >> 8);
        dst[0] = (uint8_t)((h16 >> 4) + (h16 < 0 ? 180 : 0));
        dst[1] = (uint8_t)(s16 >> 4);
      } else {
        const int s = v == 0 ? 0 : (int)((float)(diff * (255 << 12)) * (1.0f / (float)v));
        h = diff == 0 ? 0 : h * (int)((float)(180 << 12) / (6.f * (float)diff) + 0.5);
        h = (h + 2048) >> 12;
        h += h < 0 ? 180 : 0;
        dst[0] = (uint8_t)std::clamp(h, 0, 255);
        dst[1] = (uint8_t)((s + 2048) >> 12);
      }
      dst[2] = (uint8_t)v;
    }
  }
}

// ---- resize.cpp: resizeLinearOpenCVchan<1> ----

inline bool is_resize_linear_supported(int src_width, int dst_width, int dst_height) {
  return src_width >= 8 && dst_width >= 8 && dst_height >= 8;
}

inline void resize_linear_1ch(const uint8_t *src, size_t src_step, int src_width, int src_height, uint8_t *dst,
                              size_t dst_step, int dst_width, int dst_height, float wr, float hr) {
  std::vector<int> low(dst_width), high(dst_width);
  std::vector<uint8_t> weight(dst_width), row(src_width);
  const float offset_x = std::fmaf(0.5f, wr, -0.5f), offset_y = std::fmaf(0.5f, hr, -0.5f);
  for (int x = 0; x < dst_width; x++) {
    const float w = std::fmaf(wr, (float)x, offset_x);
    const int truncated = (int)w;
    const int right = truncated + ((float)truncated < w ? 1 : 0);
    weight[x] = (uint8_t)(uint32_t)(((float)right - w) * 128.0f);
    high[x] = std::min(right, src_width - 1);
    low[x] = std::min(std::max(right - 1, 0), src_width - 1);
  }
  for (int y = 0; y < dst_height; y++) {
    const float w = std::fmaf((float)y, hr, offset_y);
    const int top = (int)std::floor(w);
    const int weight_y = (uint8_t)(((float)(top + 1) - w) * 128);
    const uint8_t *row0 = src + std::max(top, 0) * src_step;
    const uint8_t *row1 = src + std::min(top + 1, src_height - 1) * src_step;
    for (int x = 0; x < src_width; x++)
      row[x] = (uint8_t)((row0[x] * weight_y + row1[x] * (128 - weight_y) + 64) >> 7);
    uint8_t *out = dst + y * dst_step;
    for (int x = 0; x < dst_width; x++)
      out[x] = (uint8_t)((row[low[x]] * weight[x] + row[high[x]] * (128 - weight[x]) + 64) >> 7);
  }
}

} // namespace lumina_carotene
