// Copyright 2025 neroued (ChromaPrint3D), Apache-2.0.
// Modified for Lumina Studio: reuse the area/perimeter hole criteria and
// 100000/mm grid from vector_mesh_builder.cpp, without offsets, simplification,
// color grouping, or mesh operations. Canonical noded boundary faces preserve
// painted islands and derive filled coverage after one global union.
// See THIRD_PARTY_NOTICES.md and THIRD_PARTY_LICENSES/ChromaPrint3D.txt.

#ifndef LUMINA_SVG_CORE_HOLE_COMPENSATION_H
#define LUMINA_SVG_CORE_HOLE_COMPENSATION_H

#include <clipper2/clipper.h>
#include "canonical_boundary.h"

#include <cstddef>
#include <memory>
#include <vector>

namespace lumina_svg_core::compensation {

using CanonicalPath = lumina::canonical::PathOf<long double>;
using CanonicalNode = lumina::canonical::CanonicalNode<long double>;

struct PolygonParts {
  const CanonicalPath* shell;
  std::vector<const CanonicalPath*> interiors;
};

// Holes and coverage point into the owned trees, so results cannot be copied.
struct HoleResult {
  HoleResult() = default;
  HoleResult(const HoleResult&) = delete;
  HoleResult& operator=(const HoleResult&) = delete;

  CanonicalNode tree;
  CanonicalNode filled;
  std::vector<std::unique_ptr<CanonicalNode>> void_domains;
  std::vector<PolygonParts> holes;
  std::vector<PolygonParts> coverage;
};

void ValidateThreshold(double value, const char* name);

// Appends one ring of `count` interleaved x/y millimetre pairs.
void AppendRing(Clipper2Lib::Paths64& paths, const double* values, std::size_t count);

void FindHoles(const Clipper2Lib::Paths64& paths, double max_area, double max_width,
               HoleResult& result);

// Writes path.size() interleaved x/y millimetre pairs with the requested orientation.
void WriteRingMm(const CanonicalPath& path, bool positive, double* values);

}  // namespace lumina_svg_core::compensation

#endif
