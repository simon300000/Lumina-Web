// Python-free interface of the target-grid projection.
#ifndef LUMINA_SVG_CORE_COORDINATE_PROJECTION_H
#define LUMINA_SVG_CORE_COORDINATE_PROJECTION_H

#include "canonical_boundary.h"

#include <cstddef>
#include <cstdint>
#include <utility>
#include <vector>

namespace lumina_svg_core::projection {

using Path = lumina::canonical::PathOf<int64_t>;
using Node = lumina::canonical::CanonicalNode<int64_t>;

struct ParsedRegions {
    std::vector<Path> paths;
    std::vector<std::pair<std::size_t, std::size_t>> ranges;
};

// Pointers stay valid while the source tree is alive. Paths omit the closing point.
struct PolygonRings {
    const Path* shell;
    std::vector<const Path*> holes;
};

void validateScale(double units_per_coordinate);

// Appends one ring of `count` interleaved x/y pairs. The caller records region ranges.
void appendRing(
    ParsedRegions& parsed,
    const double* values,
    std::size_t count,
    double units_per_coordinate,
    bool require_integer_coordinates);

std::vector<Node> projectRegions(const ParsedRegions& parsed);
std::vector<Node> canonicalizeGridRegions(const ParsedRegions& parsed);
void appendPolygons(const Node& node, std::vector<PolygonRings>& output);

} // namespace lumina_svg_core::projection

#endif
