// SPDX-License-Identifier: AGPL-3.0-only
// Compares carotene_magnitude.hpp with the NEON instructions of an arm64 computer, for every float32
// that is not negative, including zero, denormals and infinity. NaN is left out.
#include "../carotene_magnitude.hpp"

#include <arm_neon.h>

#include <array>
#include <cstdio>
#include <thread>
#include <vector>

// internal::vrsqrtq_f32, vrecpq_f32 and vsqrtq_f32 in Carotene's intrinsics.hpp
static float32x4_t carotene_sqrt(float32x4_t val) {
    float32x4_t e = vrsqrteq_f32(val);
    e             = vmulq_f32(vrsqrtsq_f32(vmulq_f32(e, e), val), e);
    e             = vmulq_f32(vrsqrtsq_f32(vmulq_f32(e, e), val), e);
    float32x4_t r = vrecpeq_f32(e);
    r             = vmulq_f32(vrecpsq_f32(e, r), r);
    r             = vmulq_f32(vrecpsq_f32(e, r), r);
    return r;
}

int main() {
    using namespace lumina_carotene;
    constexpr uint32_t last = 0x7f800000u, parts = 6;
    std::vector<std::array<uint64_t, 4>> counts(parts);
    std::vector<std::thread> threads;
    for (uint32_t part = 0; part < parts; ++part) {
        threads.emplace_back([&, part] {
            auto& [checked, bad_rsqrte, bad_recpe, bad_sqrt] = counts[part];
            for (uint64_t bits = part; bits <= last; bits += parts) {
                const float value      = from_bits(static_cast<uint32_t>(bits));
                const float32x4_t v    = vdupq_n_f32(value);
                const uint32_t rsqrt_e = to_bits(vgetq_lane_f32(vrsqrteq_f32(v), 0));
                const uint32_t recp_e  = to_bits(vgetq_lane_f32(vrecpeq_f32(v), 0));
                const float expected   = vgetq_lane_f32(carotene_sqrt(v), 0);
                const float actual     = approximate_sqrt(value);
                ++checked;
                bad_rsqrte += rsqrt_e != to_bits(rsqrte(value));
                bad_recpe += recp_e != to_bits(recpe(value));
                const bool same = to_bits(expected) == to_bits(actual) || (std::isnan(expected) && std::isnan(actual));
                if (!same && bad_sqrt++ == 0) {
                    std::printf("first sqrt difference in part %u: value=%a expected=%a actual=%a\n", part, value, expected, actual);
                }
            }
        });
    }
    for (auto& thread : threads) thread.join();
    std::array<uint64_t, 4> total{};
    for (const auto& c : counts) for (int i = 0; i < 4; ++i) total[i] += c[i];
    std::printf("checked=%llu rsqrte_differences=%llu recpe_differences=%llu sqrt_differences=%llu\n",
                total[0], total[1], total[2], total[3]);
    return total[0] == static_cast<uint64_t>(last) + 1 && total[1] + total[2] + total[3] == 0 ? 0 : 1;
}
