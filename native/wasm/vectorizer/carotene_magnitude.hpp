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
 * Copyright (C) 2014-2015, NVIDIA Corporation, all rights reserved.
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
// The float magnitude of Carotene 0.0.1, which the wheel uses for cv::magnitude, ported from OpenCV
// fe38fc60 (third_party/opencv4/hal/carotene/src). It is not the correctly rounded square root.
// * magnitude.cpp, MagnitudeF32: x * x + y * y, not fused for vectors. The compiled wheel fuses the sum of the
//   odd last value (a * a + b * b in one expression), so this uses std::fma there. The exact compiler options
//   of the wheel are unknown. Disassembly was only used to check these two choices.
// * vtransform.hpp: 8 values at a time, then 2, then 1. Each vector element has the same steps. Loads need no
//   alignment, and x and the result may be the same array, as in both product calls.
// * intrinsics.hpp, vsqrtq_f32 and vsqrt_f32: estimate of 1 / sqrt with two steps, then estimate of the reciprocal
//   with two steps. The odd last value uses sqrtf instead.
// Changed for Lumina-Web: the estimate and step instructions (FRSQRTE, FRECPE, FRSQRTS, FRECPS) are replaced by
// the arithmetic in the Arm Architecture Reference Manual. tests/carotene_magnitude_test.cpp compares them with the
// instructions, for every value that is not negative, except NaN. tests/magnitude_check.cpp compares all
// of cv::magnitude with the wheel.
//
// With several threads, OpenCV splits arrays of more than 98304 values into stripes (parallel.cpp), and the odd
// last value of each stripe uses sqrtf. Measured results of the wheel change there. TBB may also join
// stripes differently in each run. This version uses one stripe, like the wheel with one thread.

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>

#ifdef __wasm_simd128__
#    include <wasm_simd128.h>
#endif

namespace lumina_carotene {

inline uint32_t to_bits(float v) {
    uint32_t bits;
    std::memcpy(&bits, &v, sizeof(bits));
    return bits;
}

inline float from_bits(uint32_t bits) {
    float v;
    std::memcpy(&v, &bits, sizeof(v));
    return v;
}

// OpenCV compiles this header as C++11, so the tables are filled at startup.
struct Tables {
    uint8_t rsqrte[512]; // RecipSqrtEstimate(): the index is the lowest exponent bit and the 8 highest fraction bits.
    uint8_t recpe[256];  // RecipEstimate(): the index is the 8 highest fraction bits.

    Tables() {
        for (int i = 0; i < 512; ++i) {
            const int fraction = i & 255;
            // Odd exponents use 0.25..0.5 (128..255), even exponents 0.5..1 (256..511).
            int a = (i & 256) ? 128 + (fraction >> 1) : 256 + fraction;
            a     = a < 256 ? a * 2 + 1 : (((a >> 1) << 1) + 1) * 2;
            int b = 512;
            while (a * (b + 1) * (b + 1) < (1 << 28)) ++b;
            rsqrte[i] = static_cast<uint8_t>(((b + 1) / 2) & 255);
        }
        for (int i = 0; i < 256; ++i) {
            recpe[i] = static_cast<uint8_t>((((1 << 19) / ((256 + i) * 2 + 1) + 1) / 2) & 255);
        }
    }
};
static const Tables kTables;

/// vrsqrte_f32 for values that are not negative.
inline float rsqrte(float value) {
    uint32_t bits = to_bits(value);
    if (bits == 0) return HUGE_VALF;
    if (bits > 0x7f800000u) return NAN;
    if (bits == 0x7f800000u) return 0.0f;
    int exponent      = static_cast<int>(bits >> 23);
    uint32_t fraction = bits & 0x7fffffu;
    if (exponent == 0) {
        while ((fraction & 0x400000u) == 0) {
            fraction <<= 1;
            --exponent;
        }
        fraction = (fraction << 1) & 0x7fffffu;
    }
    const uint32_t index    = (static_cast<uint32_t>(exponent & 1) << 8) | (fraction >> 15);
    const uint32_t estimate = kTables.rsqrte[index];
    return from_bits((static_cast<uint32_t>((380 - exponent) / 2) << 23) | (estimate << 15));
}

/// vrecpe_f32 for values that are not negative.
inline float recpe(float value) {
    const uint32_t bits = to_bits(value);
    if (bits > 0x7f800000u) return NAN;
    if (bits == 0x7f800000u) return 0.0f;
    if (bits < 0x00200000u) return HUGE_VALF; // zero, or below 2^-128
    int exponent      = static_cast<int>(bits >> 23);
    uint32_t fraction = bits & 0x7fffffu;
    if (exponent == 0) {
        if ((fraction & 0x400000u) == 0) {
            exponent = -1;
            fraction = (fraction << 2) & 0x7fffffu;
        } else {
            fraction = (fraction << 1) & 0x7fffffu;
        }
    }
    int result_exponent = 253 - exponent;
    uint32_t result     = static_cast<uint32_t>(kTables.recpe[fraction >> 15]) << 15;
    if (result_exponent == 0) {
        result = 0x400000u | (result >> 1);
    } else if (result_exponent == -1) {
        result          = 0x200000u | (result >> 2);
        result_exponent = 0;
    }
    return from_bits((static_cast<uint32_t>(result_exponent) << 23) | result);
}

inline bool zero_times_infinity(float a, float b) {
    return (a == 0.0f && std::isinf(b)) || (std::isinf(a) && b == 0.0f);
}

/// vrsqrts_f32: (3 - a * b) / 2 with one rounding.
inline float rsqrts(float a, float b) {
    return zero_times_infinity(a, b) ? 1.5f : 0.5f * std::fma(-a, b, 3.0f);
}

/// vrecps_f32: 2 - a * b with one rounding.
inline float recps(float a, float b) {
    return zero_times_infinity(a, b) ? 2.0f : std::fma(-a, b, 2.0f);
}

/// internal::vsqrtq_f32 for one value that is not negative.
inline float approximate_sqrt(float value) {
    float e = rsqrte(value);
    e       = rsqrts(e * e, value) * e;
    e       = rsqrts(e * e, value) * e;
    float r = recpe(e);
    r       = recps(e, r) * r;
    r       = recps(e, r) * r;
    return r;
}

/// carotene::magnitude for one row.
inline void magnitude(const float* x, const float* y, float* out, size_t size) {
    size_t i = 0;
#ifdef LUMINA_CAROTENE_FMA
    // The same steps for four values. `LUMINA_CAROTENE_FMA(a, b, c)` is a * b + c with one rounding.
    const v128_t two = wasm_f32x4_splat(2.0f), three = wasm_f32x4_splat(3.0f), half = wasm_f32x4_splat(0.5f);
    for (; i + 4 <= size; i += 4) {
        const v128_t vx = wasm_v128_load(x + i), vy = wasm_v128_load(y + i);
        const v128_t value = wasm_f32x4_add(wasm_f32x4_mul(vx, vx), wasm_f32x4_mul(vy, vy));
        uint32_t bits[4];
        wasm_v128_store(bits, value);
        bool ordinary = true; // 2^-63 <= value < 2^64: no zeros, denormals or infinities in any step
        for (const uint32_t v : bits) ordinary &= v - 0x20000000u < 0x3f800000u;
        if (!ordinary) {
            for (size_t k = 0; k < 4; ++k) out[i + k] = approximate_sqrt(from_bits(bits[k]));
            continue;
        }
        for (uint32_t& v : bits) {
            v = (((380u - (v >> 23)) / 2u) << 23) | (static_cast<uint32_t>(kTables.rsqrte[(v >> 15) & 511u]) << 15);
        }
        v128_t e = wasm_v128_load(bits);
        for (int step = 0; step < 2; ++step) {
            const v128_t s = LUMINA_CAROTENE_FMA(wasm_f32x4_neg(wasm_f32x4_mul(e, e)), value, three);
            e              = wasm_f32x4_mul(wasm_f32x4_mul(half, s), e);
        }
        wasm_v128_store(bits, e);
        for (uint32_t& v : bits) {
            v = ((253u - (v >> 23)) << 23) | (static_cast<uint32_t>(kTables.recpe[(v >> 15) & 255u]) << 15);
        }
        v128_t r = wasm_v128_load(bits);
        for (int step = 0; step < 2; ++step) {
            r = wasm_f32x4_mul(LUMINA_CAROTENE_FMA(wasm_f32x4_neg(e), r, two), r);
        }
        wasm_v128_store(out + i, r);
    }
#endif
    // Pairs use the approximation, and an odd last element uses sqrtf (vtransform.hpp).
    for (; i + 2 <= size; i += 2) {
        for (size_t k = i; k < i + 2; ++k) {
            const float xx = x[k] * x[k];
            const float yy = y[k] * y[k];
            out[k]         = approximate_sqrt(xx + yy);
        }
    }
    for (; i < size; ++i) out[i] = std::sqrt(std::fma(x[i], x[i], y[i] * y[i]));
}

} // namespace lumina_carotene
