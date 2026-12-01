// SPDX-FileCopyrightText: 2024 - 2026 Arm Limited and/or its affiliates <open-source-office@arm.com>
//
// SPDX-License-Identifier: Apache-2.0
#pragma once
// Scalar C++ version of kleidicv_resize_linear_u8 for one channel, from KleidiCV 26.09
// (kleidicv/src/resize/resize_linear_{api,neon}.cpp and resize_linear_generic_u8_neon.h).
// Changed for Lumina-Web: NEON intrinsics are replaced by the same arithmetic per pixel, including
// the source positions that depend on 16- and 8-pixel blocks; other channel counts are removed.

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace lumina_kleidicv {

using std::size_t;

inline int64_t rounding_div(uint64_t nom, uint64_t denom) { return (int64_t)((nom + denom / 2) / denom); }

// Q16 source coordinate of the center of a destination pixel, plus half a Q15 step.
inline int64_t aligned_scale(uint64_t x, uint64_t nom, uint64_t denom) {
  return rounding_div(((x << 16) + (1 << 15)) * nom, denom) - (1 << 15) + 1;
}

inline uint8_t lerp(int a, int b, int fraction) { return (uint8_t)(a + (((b - a) * fraction + (1 << 14)) >> 15)); }

inline void resize_generic(const uint8_t *src, size_t src_step, size_t src_width, size_t src_height, uint8_t *dst,
                           size_t dst_step, size_t dst_width, size_t dst_height, size_t ratio, bool upsize) {
  // Source positions and weights per destination pixel. -1: outside the lookup table, reads as 0.
  std::vector<int32_t> left(dst_width), right(dst_width), fraction(dst_width);

  const auto scale_x = [&](size_t x) { return (uint32_t)rounding_div(((uint64_t)x * src_width) << 16, dst_width); };
  const auto fill = [&](size_t dx, size_t count, int64_t base, int64_t coordinate, size_t table_size) {
    const uint32_t start = (uint32_t)(int32_t)(coordinate - base * 65536);
    for (size_t lane = 0; lane < count; lane++) {
      const uint32_t delta = scale_x(lane) + start;
      int8_t index0 = (int8_t)(delta >> 16), index1 = (int8_t)(index0 + 1);
      if (upsize) {
        const int8_t last = (int8_t)(table_size - 1);
        index0 = std::min(std::max(index0, (int8_t)0), last);
        index1 = std::min(std::max(index1, (int8_t)0), last);
      }
      const auto position = [&](int8_t index) {
        return (uint8_t)index < table_size ? (int32_t)(base + (uint8_t)index) : -1;
      };
      left[dx + lane] = position(index0);
      right[dx + lane] = position(index1);
      fraction[dx + lane] = (delta & 0xffff) >> 1;
    }
  };

  // Blocks of 16 pixels, always an even number of them
  const size_t full_size = 16 * ratio;
  const size_t full_blocks = src_width >= full_size ? dst_width / 32 * 2 : 0;
  const int64_t max_full = src_width > full_size ? (int64_t)(src_width - full_size) : 0;
  const int64_t step = rounding_div(((uint64_t)src_width * 16) << 32, dst_width);
  int64_t wide = rounding_div((uint64_t)src_width << 31, dst_width) - (int64_t{1} << 31) + (int64_t{3} << 15);
  size_t dx = 0;
  for (size_t i = 0; i < full_blocks; i++, dx += 16, wide += step) {
    const int64_t coordinate = wide >> 16;
    fill(dx, 16, std::clamp(coordinate >> 16, int64_t{0}, max_full), coordinate, full_size);
  }

  // Blocks of 8 pixels; the last one may overlap the one before
  const size_t half_size = ratio == 3 ? 32 : 16;
  const size_t half_blocks = (dst_width - dx + 7) / 8;
  int64_t coordinate = aligned_scale(dx, src_width, dst_width);
  const int64_t pixel_step = rounding_div((uint64_t)src_width << 16, dst_width);
  const int64_t half_step = rounding_div(((uint64_t)src_width * 8) << 16, dst_width);
  const int64_t max_half = (int64_t)(src_width - half_size);
  for (size_t i = 0; i < half_blocks; i++, dx += 8, coordinate += half_step) {
    const size_t start = std::min(dx, dst_width - 8);
    coordinate -= (int64_t)(dx - start) * pixel_step;
    dx = start;
    fill(dx, 8, std::clamp(coordinate >> 16, int64_t{0}, max_half), coordinate, half_size);
  }

  for (size_t y = 0; y < dst_height; y++) {
    const int64_t sy = aligned_scale(y, src_height, dst_height);
    const int64_t last = (int64_t)src_height - 1;
    const uint8_t *top = src + std::clamp(sy >> 16, int64_t{0}, last) * src_step;
    const uint8_t *bottom = src + std::clamp((sy >> 16) + 1, int64_t{0}, last) * src_step;
    const int fraction_y = (int)((sy & 0xffff) >> 1);
    uint8_t *out = dst + y * dst_step;
    for (size_t x = 0; x < dst_width; x++) {
      const int32_t l = left[x], r = right[x];
      const uint8_t above = lerp(l < 0 ? 0 : top[l], r < 0 ? 0 : top[r], fraction[x]);
      const uint8_t below = lerp(l < 0 ? 0 : bottom[l], r < 0 ? 0 : bottom[r], fraction[x]);
      out[x] = lerp(above, below, fraction_y);
    }
  }
}

// kleidicv_resize_{2x2,4x4}_stripe_u8: exact weights in units of 1 / (2 * scale).
inline void resize_up(const uint8_t *src, size_t src_step, size_t src_width, size_t src_height, uint8_t *dst,
                      size_t dst_step, size_t scale) {
  const int unit = (int)scale * 2;
  const auto position = [&](size_t i, size_t size, size_t &first, size_t &second, int &weight) {
    const int64_t p = (int64_t)(2 * i + 1) - (int64_t)scale; // in units of 1 / unit
    if (p < 0) {
      first = second = 0;
      weight = 0;
    } else {
      first = (size_t)(p / unit);
      second = std::min(first + 1, size - 1);
      weight = (int)(p % unit);
    }
  };
  for (size_t y = 0; y < src_height * scale; y++) {
    size_t y0, y1;
    int wy;
    position(y, src_height, y0, y1, wy);
    const uint8_t *top = src + y0 * src_step, *bottom = src + y1 * src_step;
    uint8_t *out = dst + y * dst_step;
    for (size_t x = 0; x < src_width * scale; x++) {
      size_t x0, x1;
      int wx;
      position(x, src_width, x0, x1, wx);
      const int sum = (top[x0] * (unit - wx) + top[x1] * wx) * (unit - wy) +
                      (bottom[x0] * (unit - wx) + bottom[x1] * wx) * wy;
      out[x] = (uint8_t)((sum + unit * unit / 2) / (unit * unit));
    }
  }
}

// Returns false where KleidiCV returns "not implemented".
inline bool resize_linear_1ch(const uint8_t *src, size_t src_step, size_t src_width, size_t src_height, uint8_t *dst,
                              size_t dst_step, size_t dst_width, size_t dst_height) {
  const size_t limit = (size_t{1} << 24) - 1;
  if (src_width > limit || src_height > limit || dst_width > limit || dst_height > limit)
    return false;
  if (src_width == 2 * dst_width && src_height == 2 * dst_height) {
    for (size_t y = 0; y < dst_height; y++) {
      const uint8_t *row0 = src + 2 * y * src_step, *row1 = row0 + src_step;
      for (size_t x = 0; x < dst_width; x++)
        dst[y * dst_step + x] = (uint8_t)((row0[2 * x] + row0[2 * x + 1] + row1[2 * x] + row1[2 * x + 1] + 2) >> 2);
    }
    return true;
  }
  for (size_t scale : {size_t{2}, size_t{4}}) {
    if (src_width * scale == dst_width && src_height * scale == dst_height) {
      resize_up(src, src_step, src_width, src_height, dst, dst_step, scale);
      return true;
    }
  }
  size_t ratio;
  const bool upsize = dst_width >= src_width;
  if (upsize) {
    if (src_width < 16)
      return false;
    ratio = dst_width * 14 > src_width * 15 ? 1 : 2;
  } else {
    if (dst_width * 3 < src_width || dst_width < 8)
      return false;
    ratio = dst_width * 2 >= src_width ? 2 : 3;
    if (src_width < (ratio == 2 ? 16u : 32u))
      return false;
  }
  resize_generic(src, src_step, src_width, src_height, dst, dst_step, dst_width, dst_height, ratio, upsize);
  return true;
}

} // namespace lumina_kleidicv
