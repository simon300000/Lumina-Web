// Copyright 2025 neroued (ChromaPrint3D), Apache-2.0.
// Modified for Lumina Studio: reuse the area/perimeter hole criteria and
// 100000/mm grid from vector_mesh_builder.cpp, without offsets, simplification,
// color grouping, or mesh operations. Canonical noded boundary faces preserve
// painted islands and derive filled coverage after one global union.
// See THIRD_PARTY_NOTICES.md and THIRD_PARTY_LICENSES/ChromaPrint3D.txt.

#include "hole_compensation.h"
#include "reference_real.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <memory>
#include <numeric>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace clipper = Clipper2Lib;
namespace lumina_svg_core::compensation {
namespace {

// This surface (hole-compensation criteria) evaluates in floating point and
// never snaps to the integer grid, so one noding pass already settles its
// linework. The integer area output needs the bounded settle pass the shared
// rule applies; both go through the same implementation.
constexpr double kClipperScale = 100000.0;

using CanonicalPoint = lumina::canonical::PointOf<long double>;
using SimpleRing = lumina::canonical::SimpleRing<long double>;
using Noder = lumina::canonical::BoundaryNoder<long double>;

inline long double Cross(const CanonicalPoint& a, const CanonicalPoint& b) {
  return lumina::canonical::Cross<long double>(a, b);
}

inline long double SignedArea(const CanonicalPath& path) {
  return lumina::canonical::SignedArea<long double>(path);
}

inline void SplitTouchingRing(const CanonicalPath& path,
                              std::vector<SimpleRing>& rings) {
  lumina::canonical::SplitTouchingRing<long double>(path, rings);
}

inline void BuildRingTree(std::vector<SimpleRing> rings, CanonicalNode& output) {
  lumina::canonical::BuildRingTree<long double>(std::move(rings), output);
}

// Hole-compensation entry: the compensated coverage arrives as a PolyTree and
// is re-expressed with the shared rule.
void NormalizeTouchingRings(const clipper::PolyTree64& input, CanonicalNode& output) {
  const auto paths = lumina::canonical::PolyTreePaths<long double>(input);
  lumina::canonical::BuildRingsFromNoded<long double>(Noder(paths).Run(), output);
}

// Hole-compensation entry: every path is noded and oriented with the
// represented area on one side. The shared rule's face walk re-expresses
// them as rings that meet only along their boundaries.
inline std::vector<SimpleRing> TraceBoundaryFaces(
    const std::vector<CanonicalPath>& paths) {
  return lumina::canonical::TraceFilledFaces<long double>(paths);
}

int64_t CoordinateToGrid(double value) {
  const ReferenceReal scaled = static_cast<ReferenceReal>(value) * kClipperScale;
  if (!std::isfinite(value) ||
      std::abs(scaled) > static_cast<long double>(clipper::MAX_COORD)) {
    throw std::invalid_argument(
        "SVG compensation coordinate is non-finite or outside the native range");
  }
  return static_cast<int64_t>(std::llround(scaled));
}

// Adapted from ChromaPrint3D PathPerimeter: convert operands before subtraction.
double PathPerimeter(const CanonicalPath& path) {
  double length = 0.0;
  for (std::size_t index = 0; index < path.size(); ++index) {
    const auto& current = path[index];
    const auto& next = path[(index + 1) % path.size()];
    const long double dx = next.x - current.x;
    const long double dy = next.y - current.y;
    length += std::hypot(dx, dy);
  }
  return length;
}

bool SelectHole(const PolygonParts& hole, double max_area, double max_width) {
  ReferenceReal area = std::abs(SignedArea(*hole.shell));
  double perimeter = PathPerimeter(*hole.shell);
  for (const auto* island : hole.interiors) {
    area -= std::abs(SignedArea(*island));
    perimeter += PathPerimeter(*island);
  }
  area /= kClipperScale * kClipperScale;
  perimeter /= kClipperScale;
  if (area <= 0.0) return false;
  return (max_area > 0.0 && area <= max_area) ||
         (max_width > 0.0 && perimeter > 0.0 &&
          area / (0.5 * perimeter) <= max_width);
}

std::vector<PolygonParts> TreePolygons(const CanonicalNode& tree) {
  std::vector<PolygonParts> polygons;
  std::vector<const CanonicalNode*> pending{&tree};
  while (!pending.empty()) {
    const auto* node = pending.back();
    pending.pop_back();
    for (const auto& child : node->children) pending.push_back(child.get());
    if (node->is_hole || node->path.empty()) continue;
    PolygonParts polygon{&node->path, {}};
    for (const auto& hole : node->children) polygon.interiors.push_back(&hole->path);
    polygons.push_back(std::move(polygon));
  }
  return polygons;
}

CanonicalPath OrientedPath(const CanonicalPath& path, bool positive) {
  CanonicalPath oriented = path;
  if ((SignedArea(path) > 0) != positive) std::reverse(oriented.begin(), oriented.end());
  return oriented;
}

std::vector<PolygonParts> EmptyComponents(
    const CanonicalNode& tree, std::vector<std::unique_ptr<CanonicalNode>>& domains) {
  std::vector<PolygonParts> components;
  std::vector<const CanonicalNode*> pending{&tree};
  while (!pending.empty()) {
    const auto* node = pending.back();
    pending.pop_back();
    for (const auto& child : node->children) pending.push_back(child.get());
    if (!node->is_hole) continue;
    if (node->children.empty()) {
      components.push_back({&node->path, {}});
      continue;
    }
    std::vector<CanonicalPath> paths{OrientedPath(node->path, true)};
    for (const auto& island : node->children) paths.push_back(OrientedPath(island->path, false));
    auto domain = std::make_unique<CanonicalNode>();
    BuildRingTree(TraceBoundaryFaces(paths), *domain);
    const auto polygons = TreePolygons(*domain);
    components.insert(components.end(), polygons.begin(), polygons.end());
    domains.push_back(std::move(domain));
  }
  return components;
}

std::vector<PolygonParts> SelectAndFill(
    const CanonicalNode& tree, const std::vector<PolygonParts>& voids,
    double max_area, double max_width, CanonicalNode& filled) {
  std::vector<PolygonParts> selected;
  std::vector<CanonicalPath> remaining;
  for (const auto& shell : tree.children) remaining.push_back(shell->path);
  for (const auto& component : voids) {
    if (SelectHole(component, max_area, max_width)) {
      selected.push_back(component);
    } else {
      remaining.push_back(OrientedPath(*component.shell, false));
      for (const auto* island : component.interiors) {
        remaining.push_back(OrientedPath(*island, true));
      }
    }
  }
  BuildRingTree(TraceBoundaryFaces(remaining), filled);
  return selected;
}

}  // namespace

void ValidateThreshold(double value, const char* name) {
  if (!std::isfinite(value) || value < 0.0) {
    throw std::invalid_argument(std::string(name) +
                                " must be finite and nonnegative");
  }
}

void AppendRing(clipper::Paths64& paths, const double* values, std::size_t count) {
  clipper::Path64 path;
  path.reserve(count);
  for (std::size_t index = 0; index < count; ++index) {
    path.emplace_back(CoordinateToGrid(values[2 * index]),
                      CoordinateToGrid(values[2 * index + 1]));
  }
  if (path.size() >= 3) paths.push_back(std::move(path));
}

void WriteRingMm(const CanonicalPath& path, bool positive, double* values) {
  const auto count = path.size();
  const bool reverse = (SignedArea(path) > 0.0) != positive;
  for (std::size_t index = 0; index < count; ++index) {
    const auto& point = path[reverse ? count - 1 - index : index];
    values[2 * index] = static_cast<double>(point.x / kClipperScale);
    values[2 * index + 1] = static_cast<double>(point.y / kClipperScale);
  }
}

void FindHoles(const clipper::Paths64& paths, double max_area, double max_width,
               HoleResult& result) {
  clipper::PolyTree64 union_tree;
  clipper::Clipper64 engine;
  engine.AddSubject(paths);
  if (!engine.Execute(clipper::ClipType::Union, clipper::FillRule::NonZero, union_tree)) {
    throw std::runtime_error("SVG compensation coverage union failed");
  }
  NormalizeTouchingRings(union_tree, result.tree);
  const auto voids = EmptyComponents(result.tree, result.void_domains);
  result.holes = SelectAndFill(result.tree, voids, max_area, max_width, result.filled);
  result.coverage = TreePolygons(result.filled);
}

}  // namespace lumina_svg_core::compensation
