#ifndef LUMINA_SVG_CORE_LAYER_MESHES_H
#define LUMINA_SVG_CORE_LAYER_MESHES_H

#include <cstdint>
#include <memory>
#include <vector>

namespace lumina_svg_core {

struct LayerMeshesInput {
    std::vector<int64_t> xy;              // flattened [P * 2] in integer grid units
    std::vector<int64_t> ring_offsets;    // [R + 1]
    std::vector<int64_t> polygon_offsets; // [M + 1]
    std::vector<int64_t> region_offsets;  // [K + 1]
    std::vector<int64_t> runs;            // flattened [N * 4]: region, slot, z0, z1
    std::vector<double> z_planes_mm;      // [Z]
    double grid_mm = 0.0;
    int workers = 0;
    bool allow_overlap = false;
};

struct SlotMeshData {
    int64_t slot_index = 0;
    std::vector<float> vertices;          // flattened [V * 3]
    std::vector<uint32_t> faces;          // flattened [F * 3]
    std::vector<uint64_t> component_ranges; // flattened [C * 4]: v0, v1, f0, f1
    uint64_t hole_count = 0;
    double area_mm2 = 0.0;
};

struct LayerMeshesOutput {
    std::vector<SlotMeshData> slots;
    int worker_count = 1;
    uint64_t fast_merge_groups = 0;
    uint64_t clipper_merge_groups = 0;
    uint64_t coalesced_slab_count = 0;
};

std::shared_ptr<LayerMeshesOutput> buildLayerMeshes(const LayerMeshesInput& input);

} // namespace lumina_svg_core

#endif // LUMINA_SVG_CORE_LAYER_MESHES_H
