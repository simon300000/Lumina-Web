// SPDX-License-Identifier: AGPL-3.0-only
// Compares cv::magnitude with the wheel's OpenCV, which uses Carotene's MagnitudeF32 (third_party/opencv4,
// fe38fc60, hal/carotene/src: magnitude.cpp, vtransform.hpp and intrinsics.hpp).
//
//   magnitude_check record <file> <threads>   native, linked to the wheel's OpenCV. Only run in the oracle's sandbox.
//   magnitude_check check <file> <threads>    the same comparison as magnitude_check() below
//
// WebAssembly: magnitude_check(data, size) returns the number of differences, or -1 for a wrong file. Linked to
// the same OpenCV library as vectorizer.wasm, so it uses the cv::magnitude that the product uses.
//
// Rules:
// * The reference uses one thread. This was chosen after measuring the wheel with more threads, where the
//   end of an odd stripe changes by up to 1 ulp (parallel.cpp: cvRound(len / 65536) stripes, at least one).
//   A recording only counts if thread_evidence.h shows no other threads and no CPU time of other threads.
// * All float32 bits must be equal. No tolerance. Two NaN values are equal, because WebAssembly does not
//   define their bits. Long results are only compared by hash and by the values at stripe ends.
// * Only what the product uses: both calls (color_segment.cpp and slic.cpp) use continuous one-channel float32
//   images, and write the result over x. The inputs there are finite. NaN and infinity are included to compare
//   each branch.
// * The inputs cover: the loops for 8 and 2 values and for the odd last one (every length from 1 to 24), each
//   with special values; both sides of the limits of carotene_magnitude.hpp (squares around 2^-126, 2^-63,
//   2^64 and 2^128); values where the estimate and sqrtf differ; and lengths around multiples of 65536.
// * These rules are newer than the failures of checker1-512 and holes-512, than a draft of
//   carotene_magnitude.hpp, than checks of its steps (estimates against NEON instructions; SIMD against scalar,
//   built alone as WebAssembly) and than checks of the wheel's cv::magnitude. They are older than the first
//   comparison of all of the draft with the wheel, and than its first successful build in vectorizer.wasm.
#include "thread_evidence.h"

#include <opencv2/core.hpp>
#include <opencv2/core/utility.hpp>

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#ifdef __EMSCRIPTEN__
#    include <emscripten/emscripten.h>
#endif

static uint64_t state;
static uint32_t next() {
    state = state * 6364136223846793005ull + 1442695040888963407ull;
    return static_cast<uint32_t>(state >> 32);
}
static float as_float(uint32_t bits) {
    float v;
    std::memcpy(&v, &bits, 4);
    return v;
}
static uint32_t as_bits(float v) {
    uint32_t bits;
    std::memcpy(&bits, &v, 4);
    return bits;
}

struct Results {
    std::vector<uint32_t> values; // float32 bits
    std::vector<uint64_t> hashes;
    int last_is_different = 0; // inputs where the odd last value is not the value of the loop for 2
};

static std::vector<float> magnitude(std::vector<float> x, const std::vector<float>& y, int rows = 1) {
    const int cols = static_cast<int>(x.size()) / rows;
    cv::Mat mx(rows, cols, CV_32F, x.data());
    const cv::Mat my(rows, cols, CV_32F, const_cast<float*>(y.data()));
    cv::magnitude(mx, my, mx); // as in the product
    return x;
}

static Results calculate() {
    Results out;
    state           = 1;
    const auto save = [&](const std::vector<float>& v) {
        for (const float f : v) out.values.push_back(as_bits(f));
    };
    // The same inputs in the loops for 8 and 2 values (at two positions), and as the odd last value
    const auto check = [&](const std::vector<float>& x, const std::vector<float>& y) {
        const std::vector<float> all = magnitude(x, y); // an even number of values
        save(all);
        save(magnitude({x.begin() + 1, x.end() - 1}, {y.begin() + 1, y.end() - 1}));
        for (size_t i = 0; i < x.size(); ++i) {
            const float last = magnitude({1.5f, 2.25f, x[i]}, {2.5f, 0.75f, y[i]})[2];
            out.values.push_back(as_bits(last));
            out.last_is_different += as_bits(last) != as_bits(all[i]) && !std::isnan(last);
        }
    };

    const uint32_t patterns[] = {
        0x00000000, 0x00000001, 0x007fffff, 0x00800000, 0x1a3504f3, 0x1fffffff, 0x20000000, 0x203504f3, // squares up to 2^-125
        0x2fffffff, 0x30000000, 0x3c23d70a, 0x3f7fffff, 0x3f800000, 0x3fb504f3, 0x42c80000, 0x447a0000,
        0x4f7fffff, 0x4f800000, 0x5f3504f3, 0x5f7fffff, 0x5f800000, 0x7f7fffff, 0x7f800000, 0x7fc00000}; // up to overflow
    std::vector<float> values, x, y;
    for (const uint32_t bits : patterns) {
        values.push_back(as_float(bits));
        values.push_back(as_float(bits | 0x80000000u));
    }
    for (const float a : values) {
        for (const float b : values) x.push_back(a), y.push_back(b);
    }
    check(x, y);

    // 0: the size of gradients; 1: any bits; 2: squares around 2^-126 (with denormal sums); 3: around 2^-63; 4: around
    // 2^64; 5: around 2^128
    const uint32_t exponents[] = {0, 0, 62, 94, 158, 189};
    for (int group = 0; group < 6; ++group) {
        x.resize(2048), y.resize(2048);
        for (size_t i = 0; i < x.size(); ++i) {
            for (float* v : {&x[i], &y[i]}) {
                const uint32_t bits = next();
                if (group == 0) *v = (static_cast<float>(bits >> 8) - 8388608.0f) / 16384.0f;
                else if (group == 1) *v = as_float(bits);
                else *v = as_float((bits & 0x807fffffu) | ((exponents[group] + next() % 5) << 23));
            }
        }
        check(x, y);
    }

    for (size_t length = 1; length <= 24; ++length) {
        x.resize(length), y.resize(length);
        for (size_t i = 0; i < length; ++i) {
            x[i] = static_cast<float>(next() >> 12) / 1024.0f, y[i] = static_cast<float>(next() >> 12) / 2048.0f;
        }
        save(magnitude(x, y));
    }

    // Around the stripes of 65536 values. 600 x 600 is the size of the checker1-512 and holes-512 edge maps.
    for (const auto [rows, cols] : {std::pair{1, 65535}, {1, 65536}, {1, 65537}, {1, 98304}, {1, 98305}, {1, 131073},
                                    {1, 196607}, {449, 601}, {600, 600}}) {
        const size_t size = static_cast<size_t>(rows) * cols;
        x.resize(size), y.resize(size);
        for (size_t i = 0; i < size; ++i) {
            x[i] = static_cast<float>(next() >> 16) / 64.0f, y[i] = static_cast<float>(next() >> 16) / 128.0f;
        }
        const std::vector<float> result = magnitude(x, y, rows);
        uint64_t hash                   = 1469598103934665603ull;
        for (const float v : result) hash = (hash ^ as_bits(v)) * 1099511628211ull;
        out.hashes.push_back(hash);
        const size_t stripes = static_cast<size_t>(cvRound(std::max(1.0, static_cast<double>(size) / 65536)));
        for (size_t i = 1; i <= stripes; ++i) out.values.push_back(as_bits(result[(i * size + stripes / 2) / stripes - 1]));
        for (size_t i = size - 3; i < size; ++i) out.values.push_back(as_bits(result[i]));
    }
    return out;
}

// File: the two counts (uint32), the values and the hashes, little endian.
static std::vector<uint8_t> encode(const Results& r) {
    const uint32_t counts[2] = {static_cast<uint32_t>(r.values.size()), static_cast<uint32_t>(r.hashes.size())};
    std::vector<uint8_t> out(sizeof(counts) + r.values.size() * 4 + r.hashes.size() * 8);
    std::memcpy(out.data(), counts, sizeof(counts));
    std::memcpy(out.data() + sizeof(counts), r.values.data(), r.values.size() * 4);
    std::memcpy(out.data() + sizeof(counts) + r.values.size() * 4, r.hashes.data(), r.hashes.size() * 8);
    return out;
}

static int compare(const Results& mine, const uint8_t* data, size_t size) {
    const std::vector<uint8_t> bytes = encode(mine);
    if (size != bytes.size() || std::memcmp(data, bytes.data(), 8) != 0) return -1;
    int different = 0;
    for (size_t i = 0; i < mine.values.size(); ++i) {
        uint32_t wheel;
        std::memcpy(&wheel, data + 8 + i * 4, 4);
        const float a = as_float(mine.values[i]), b = as_float(wheel);
        if (mine.values[i] == wheel || (std::isnan(a) && std::isnan(b))) continue;
        if (different++ < 10) std::printf("DIFFERENT value %zu: %a (%08x), wheel %a (%08x)\n", i, a, mine.values[i], b, wheel);
    }
    for (size_t i = 0; i < mine.hashes.size(); ++i) {
        if (std::memcmp(&mine.hashes[i], data + 8 + mine.values.size() * 4 + i * 8, 8) == 0) continue;
        if (different++ < 10) std::printf("DIFFERENT hash %zu\n", i);
    }
    return different;
}

#ifdef __EMSCRIPTEN__
extern "C" EMSCRIPTEN_KEEPALIVE int magnitude_check(const uint8_t* data, size_t size) {
    return compare(calculate(), data, size);
}
#else
int main(int argc, char** argv) {
    if (argc != 4) return 2;
    const bool record = std::strcmp(argv[1], "record") == 0;
    cv::setNumThreads(std::atoi(argv[3]));
    std::printf("threads=%d\n", cv::getNumThreads());
    const ThreadEvidence evidence;
    const Results results = calculate();
    evidence.print();
    std::printf("values=%zu hashes=%zu last_is_different=%d\n", results.values.size(), results.hashes.size(),
                results.last_is_different);
    if (results.last_is_different == 0) return 2; // the inputs could not tell the estimate from sqrtf
    std::vector<uint8_t> bytes = encode(results);
    FILE* file                 = std::fopen(argv[2], record ? "wbx" : "rb");
    if (!file) return 2;
    if (record) {
        const bool written = std::fwrite(bytes.data(), 1, bytes.size(), file) == bytes.size();
        return std::fclose(file) == 0 && written ? 0 : 2;
    }
    bytes.resize(bytes.size() + 1);
    const size_t size = std::fread(bytes.data(), 1, bytes.size(), file);
    std::fclose(file);
    const int different = compare(results, bytes.data(), size);
    std::printf("different=%d\n", different);
    return different == 0 ? 0 : 1;
}
#endif
