// Target-grid projection shares the parser's canonical boundary rule.
#include "coordinate_projection.h"
#include "reference_real.h"
#include <cmath>
#include <stdexcept>

namespace lumina_svg_core::projection {
namespace cb = lumina::canonical;

void appendRing(
    ParsedRegions& parsed,
    const double* values,
    std::size_t count,
    double units_per_coordinate,
    bool require_integer_coordinates) {
    Path path;
    for (std::size_t i = 0; i < count; ++i) {
        const ReferenceReal x =
            static_cast<ReferenceReal>(values[2 * i]) * units_per_coordinate;
        const ReferenceReal y =
            static_cast<ReferenceReal>(values[2 * i + 1]) * units_per_coordinate;
        if (!std::isfinite(x) || !std::isfinite(y)
            || std::abs(x) > 0x1p52L || std::abs(y) > 0x1p52L)
            throw std::invalid_argument(
                "Projection exceeds exact downstream integer coordinates");
        if (require_integer_coordinates
            && (std::trunc(x) != x || std::trunc(y) != y))
            throw std::invalid_argument(
                "Canonical grid coordinates must be exact integers");
        const Clipper2Lib::Point64 point(
            require_integer_coordinates ? static_cast<int64_t>(x)
                                        : std::llround(x),
            require_integer_coordinates ? static_cast<int64_t>(y)
                                        : std::llround(y));
        if (path.empty() || path.back() != point) path.push_back(point);
    }
    if (path.size() > 1 && path.front() == path.back()) path.pop_back();
    parsed.paths.push_back(std::move(path));
}

void appendPolygons(const Node& root, std::vector<PolygonRings>& output) {
    // Depth first in child order, without recursion.
    std::vector<const Node*> pending;
    const auto addChildren = [&pending](const Node& node) {
        for (auto child = node.children.rbegin(); child != node.children.rend(); ++child)
            pending.push_back(child->get());
    };
    addChildren(root);
    while (!pending.empty()) {
        const auto& node = *pending.back();
        pending.pop_back();
        if (!node.is_hole && !node.path.empty()) {
            std::vector<const Path*> holes;
            for (const auto& hole : node.children) {
                if (hole->is_hole && !hole->path.empty())
                    holes.push_back(&hole->path);
            }
            output.push_back({&node.path, std::move(holes)});
        }
        addChildren(node);
    }
}

void validateScale(double units_per_coordinate) {
    if (!std::isfinite(units_per_coordinate) || units_per_coordinate <= 0)
        throw std::invalid_argument("Target-grid scale must be positive and finite");
}

std::vector<Node> projectRegions(const ParsedRegions& parsed) {
    std::vector<Node> trees(parsed.ranges.size());
    // Global noding preserves paint ownership through the stable ring ranges.
    // In particular, a vertex on another paint's edge is inserted in both.
    auto noded = cb::NodeToGrid<int64_t>(parsed.paths);
    for (std::size_t i = 0; i < parsed.ranges.size(); ++i) {
        const auto [begin, end] = parsed.ranges[i];
        std::vector<Path> region(noded.begin() + begin, noded.begin() + end);
        // Snap rounding can turn an inserted intersection into a tiny
        // local crossing. Resolve the labelled region's winding on the
        // target integer grid before the shared canonical area export.
        Clipper2Lib::Clipper64 clipper;
        clipper.PreserveCollinear(true);
        clipper.AddSubject(region);
        Clipper2Lib::PolyTree64 coverage;
        if (!clipper.Execute(Clipper2Lib::ClipType::Union,
                             Clipper2Lib::FillRule::NonZero, coverage))
            throw std::runtime_error("Target-grid region union failed");
        const auto paths = cb::PolyTreePaths<int64_t>(coverage);
        cb::BuildFacesFromNoded<int64_t>(cb::NodeToGrid<int64_t>(paths), trees[i]);
    }
    return trees;
}

std::vector<Node> canonicalizeGridRegions(const ParsedRegions& parsed) {
    std::vector<Node> trees(parsed.ranges.size());
    for (std::size_t i = 0; i < parsed.ranges.size(); ++i) {
        const auto [begin, end] = parsed.ranges[i];
        const std::vector<Path> region(
            parsed.paths.begin() + begin, parsed.paths.begin() + end);
        // Owned coverage is already quantized and resolved by paint order.
        // Rebuild its canonical faces without a second boolean cleanup.
        cb::BuildFilledFaces<int64_t>(region, trees[i]);
    }
    return trees;
}
} // namespace lumina_svg_core::projection
