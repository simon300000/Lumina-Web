// SPDX-License-Identifier: AGPL-3.0-only
// C ABI for mapbox_earcut.triangulate_float64 (mapbox-earcut 2.1.0).

#include <emscripten/emscripten.h>

#include <array>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <type_traits>
#include <vector>

#include <mapbox/earcut.hpp>

#define API extern "C" EMSCRIPTEN_KEEPALIVE

// Returns a malloc'd index buffer (never null on success) and its length.
// The caller validates ring_ends. Returns null when memory runs out.
API std::uint32_t* le_triangulate_float64(const double* vertices, const std::uint32_t* ring_ends,
                                          int ring_count, int* index_count) {
    using Point = std::array<double, 2>;
    try {
        std::vector<std::vector<Point>> polygon;
        polygon.reserve(static_cast<std::size_t>(ring_count));
        std::uint32_t start = 0;
        for (int ring = 0; ring < ring_count; ++ring) {
            std::vector<Point> points;
            points.reserve(ring_ends[ring] - start);
            for (std::uint32_t i = start; i < ring_ends[ring]; ++i) {
                points.push_back({vertices[2 * i], vertices[2 * i + 1]});
            }
            polygon.push_back(std::move(points));
            start = ring_ends[ring];
        }
        const std::vector<std::uint32_t> indices = mapbox::earcut<std::uint32_t>(polygon);
        *index_count = static_cast<int>(indices.size());
        auto* out = static_cast<std::uint32_t*>(std::malloc(indices.size() * sizeof(std::uint32_t) + 1));
        if (out != nullptr && !indices.empty()) {
            std::memcpy(out, indices.data(), indices.size() * sizeof(std::uint32_t));
        }
        return out;
    } catch (const std::exception&) {
        return nullptr;
    }
}
