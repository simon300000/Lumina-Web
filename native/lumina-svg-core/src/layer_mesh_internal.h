#ifndef LUMINA_SVG_CORE_LAYER_MESH_INTERNAL_H
#define LUMINA_SVG_CORE_LAYER_MESH_INTERNAL_H

#include <clipper2/clipper.h>
#include <cstdint>
#include <vector>

namespace lumina_svg_core::detail {

struct IntPolygon {
    Clipper2Lib::Path64 exterior;
    std::vector<Clipper2Lib::Path64> holes;
    int64_t coordinate_alias_count = 0;
};

struct MergeResult {
    std::vector<IntPolygon> polygons;
    bool used_fast_path = true;
};

struct ExtrudedPolygon {
    std::vector<float> vertices;
    std::vector<uint32_t> faces;
    uint64_t hole_count = 0;
    double area_mm2 = 0.0;
};

int64_t signedTwiceArea(const Clipper2Lib::Path64& ring);
Clipper2Lib::Path64 cleanRing(const Clipper2Lib::Path64& raw, bool remove_collinear);
Clipper2Lib::Path64 canonicalizeRingStart(const Clipper2Lib::Path64& ring);
void orientAndCanonicalizePolygon(IntPolygon& poly, bool remove_collinear);

MergeResult mergeGroupPolygons(
    const std::vector<const IntPolygon*>& inputs,
    bool allow_overlap);

ExtrudedPolygon extrudeCanonicalPolygon(
    const IntPolygon& poly,
    double grid_mm,
    double z0_mm,
    double z1_mm);

} // namespace lumina_svg_core::detail

#endif // LUMINA_SVG_CORE_LAYER_MESH_INTERNAL_H
