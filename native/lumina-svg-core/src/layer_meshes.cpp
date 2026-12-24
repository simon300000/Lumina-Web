#include "lumina_svg_core/layer_meshes.h"
#include "layer_mesh_internal.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <exception>
#include <limits>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <tuple>
#include <vector>

namespace lumina_svg_core {
namespace {

using detail::ExtrudedPolygon;
using detail::IntPolygon;
using detail::MergeResult;

template <typename Fn>
void parallelForIndices(
    const std::vector<size_t>& order,
    int workers,
    Fn&& fn) {
    if (order.empty()) return;
    if (workers <= 1 || order.size() == 1) {
        for (size_t idx : order) fn(idx);
        return;
    }
    const int nthreads = std::min<int>(workers, static_cast<int>(order.size()));
    std::atomic<size_t> next_pos{0};
    std::exception_ptr first_error;
    std::mutex err_mutex;

    std::vector<std::thread> threads;
    threads.reserve(static_cast<size_t>(nthreads));
    for (int t = 0; t < nthreads; ++t) {
        threads.emplace_back([&]() {
            while (true) {
                const size_t pos = next_pos.fetch_add(1, std::memory_order_relaxed);
                if (pos >= order.size()) break;
                try {
                    fn(order[pos]);
                } catch (...) {
                    std::lock_guard<std::mutex> lock(err_mutex);
                    if (!first_error) first_error = std::current_exception();
                    return;
                }
            }
        });
    }
    for (auto& th : threads) th.join();
    if (first_error) std::rethrow_exception(first_error);
}

bool ringLess(const Clipper2Lib::Path64& a, const Clipper2Lib::Path64& b) {
    if (a.size() != b.size()) return a.size() < b.size();
    for (size_t i = 0; i < a.size(); ++i) {
        if (a[i].x != b[i].x) return a[i].x < b[i].x;
        if (a[i].y != b[i].y) return a[i].y < b[i].y;
    }
    return false;
}

bool polyLess(const IntPolygon& a, const IntPolygon& b) {
    if (ringLess(a.exterior, b.exterior)) return true;
    if (ringLess(b.exterior, a.exterior)) return false;
    if (a.holes.size() != b.holes.size()) return a.holes.size() < b.holes.size();
    for (size_t i = 0; i < a.holes.size(); ++i) {
        if (ringLess(a.holes[i], b.holes[i])) return true;
        if (ringLess(b.holes[i], a.holes[i])) return false;
    }
    return false;
}

bool polyEqual(const IntPolygon& a, const IntPolygon& b) {
    return a.exterior == b.exterior && a.holes == b.holes;
}

void sortPolygonsCanonical(std::vector<IntPolygon>& polys) {
    for (auto& p : polys) {
        std::sort(p.holes.begin(), p.holes.end(), ringLess);
    }
    std::sort(polys.begin(), polys.end(), polyLess);
}

uint64_t hashPolygons(const std::vector<IntPolygon>& polys) {
    uint64_t h = 14695981039346656037ULL;
    auto mix = [&](uint64_t v) {
        h ^= v;
        h *= 1099511628211ULL;
    };
    mix(polys.size());
    for (const auto& p : polys) {
        mix(p.exterior.size());
        for (const auto& pt : p.exterior) {
            mix(static_cast<uint64_t>(pt.x));
            mix(static_cast<uint64_t>(pt.y));
        }
        mix(p.holes.size());
        for (const auto& hole : p.holes) {
            mix(hole.size());
            for (const auto& pt : hole) {
                mix(static_cast<uint64_t>(pt.x));
                mix(static_cast<uint64_t>(pt.y));
            }
        }
    }
    return h;
}

bool polysEqual(const std::vector<IntPolygon>& a, const std::vector<IntPolygon>& b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (!polyEqual(a[i], b[i])) return false;
    }
    return true;
}

struct RunGroup {
    int64_t slot_index = 0;
    int64_t z0_index = 0;
    int64_t z1_index = 0;
    std::vector<int64_t> region_indices;
    size_t weight = 0;
};

struct Slab {
    std::vector<IntPolygon> polygons;
    double z0_mm = 0.0;
    double z1_mm = 0.0;
};

struct ExtrudeTask {
    size_t slot_pos = 0;
    size_t slab_pos = 0;
    size_t poly_pos = 0;
    size_t weight = 0;
};

} // namespace

std::shared_ptr<LayerMeshesOutput> buildLayerMeshes(const LayerMeshesInput& input) {
    if (!std::isfinite(input.grid_mm) || input.grid_mm <= 0.0)
        throw std::invalid_argument("grid_mm must be positive and finite");
    if (input.xy.size() % 2 != 0)
        throw std::invalid_argument("xy must have even length (P * 2)");
    const int64_t num_points = static_cast<int64_t>(input.xy.size() / 2);

    auto validateOffsets = [](const std::vector<int64_t>& offs, int64_t expected_end, const char* name) {
        if (offs.empty() || offs.front() != 0 || offs.back() != expected_end)
            throw std::invalid_argument(std::string(name) + " offsets have invalid bounds");
        for (size_t i = 1; i < offs.size(); ++i) {
            if (offs[i] < offs[i - 1])
                throw std::invalid_argument(std::string(name) + " offsets must be monotonic");
        }
    };
    validateOffsets(input.ring_offsets, num_points, "ring");
    const int64_t num_rings = static_cast<int64_t>(input.ring_offsets.size() - 1);
    validateOffsets(input.polygon_offsets, num_rings, "polygon");
    const int64_t num_polys = static_cast<int64_t>(input.polygon_offsets.size() - 1);
    validateOffsets(input.region_offsets, num_polys, "region");
    const int64_t num_regions = static_cast<int64_t>(input.region_offsets.size() - 1);

    if (input.runs.size() % 4 != 0)
        throw std::invalid_argument("runs must have shape (N, 4)");
    const size_t num_runs = input.runs.size() / 4;

    auto result = std::make_shared<LayerMeshesOutput>();
    if (num_runs == 0) {
        result->worker_count = 1;
        return result;
    }

    if (input.z_planes_mm.size() < 2)
        throw std::invalid_argument("z_planes_mm must have at least 2 entries");
    for (double z : input.z_planes_mm) {
        if (!std::isfinite(z))
            throw std::invalid_argument("z_planes_mm entries must be finite");
    }
    const int64_t num_z = static_cast<int64_t>(input.z_planes_mm.size());

    for (size_t i = 0; i < input.xy.size(); ++i) {
        if (std::abs(input.xy[i]) > (1LL << 28))
            throw std::invalid_argument("xy integer coordinate exceeds safe precision range");
    }

    std::vector<IntPolygon> all_polys(static_cast<size_t>(num_polys));
    std::vector<size_t> poly_weights(static_cast<size_t>(num_polys), 0);
    for (int64_t p = 0; p < num_polys; ++p) {
        const int64_t r0 = input.polygon_offsets[p];
        const int64_t r1 = input.polygon_offsets[p + 1];
        if (r0 == r1) continue;
        auto loadRing = [&](int64_t ridx) {
            const int64_t p0 = input.ring_offsets[ridx];
            const int64_t p1 = input.ring_offsets[ridx + 1];
            Clipper2Lib::Path64 path;
            path.reserve(static_cast<size_t>(p1 - p0));
            for (int64_t k = p0; k < p1; ++k) {
                path.emplace_back(input.xy[k * 2], input.xy[k * 2 + 1]);
            }
            poly_weights[p] += path.size();
            return path;
        };
        all_polys[p].exterior = loadRing(r0);
        for (int64_t r = r0 + 1; r < r1; ++r)
            all_polys[p].holes.push_back(loadRing(r));
    }

    std::map<std::tuple<int64_t, int64_t, int64_t>, std::vector<int64_t>> grouped_runs;
    for (size_t i = 0; i < num_runs; ++i) {
        const int64_t reg = input.runs[i * 4 + 0];
        const int64_t slot = input.runs[i * 4 + 1];
        const int64_t z0 = input.runs[i * 4 + 2];
        const int64_t z1 = input.runs[i * 4 + 3];
        if (reg < 0 || reg >= num_regions)
            throw std::invalid_argument("run region_index out of range");
        if (slot < 0)
            throw std::invalid_argument("run slot_index must be non-negative");
        if (z0 < 0 || z1 <= z0 || z1 >= num_z)
            throw std::invalid_argument("run z indices out of range");
        const double z0_mm = input.z_planes_mm[static_cast<size_t>(z0)];
        const double z1_mm = input.z_planes_mm[static_cast<size_t>(z1)];
        if (!(z1_mm > z0_mm) || static_cast<float>(z0_mm) == static_cast<float>(z1_mm))
            throw std::invalid_argument("run Z interval collapses or is non-positive");
        if (input.region_offsets[reg] == input.region_offsets[reg + 1])
            continue;
        grouped_runs[{slot, z0, z1}].push_back(reg);
    }

    if (grouped_runs.empty()) {
        result->worker_count = 1;
        return result;
    }

    std::vector<RunGroup> groups;
    groups.reserve(grouped_runs.size());
    for (auto& [key, regs] : grouped_runs) {
        if (!input.allow_overlap) {
            std::sort(regs.begin(), regs.end());
            regs.erase(std::unique(regs.begin(), regs.end()), regs.end());
        }
        size_t w = 0;
        for (int64_t r : regs) {
            for (int64_t p = input.region_offsets[r]; p < input.region_offsets[r + 1]; ++p)
                w += poly_weights[p];
        }
        groups.push_back({std::get<0>(key), std::get<1>(key), std::get<2>(key),
                          std::move(regs), w});
    }

    int effective_workers = input.workers;
    if (effective_workers == 0) {
        const unsigned hw = std::thread::hardware_concurrency();
        effective_workers = hw > 0 ? static_cast<int>(hw) : 1;
    }
    if (effective_workers < 1) effective_workers = 1;
    result->worker_count = effective_workers;

    std::vector<MergeResult> merged_groups(groups.size());
    std::vector<size_t> merge_order(groups.size());
    for (size_t i = 0; i < groups.size(); ++i) merge_order[i] = i;
    std::stable_sort(merge_order.begin(), merge_order.end(), [&](size_t a, size_t b) {
        return groups[a].weight > groups[b].weight;
    });

    parallelForIndices(merge_order, effective_workers, [&](size_t gidx) {
        const auto& grp = groups[gidx];
        std::vector<const IntPolygon*> inputs;
        for (int64_t r : grp.region_indices) {
            for (int64_t p = input.region_offsets[r]; p < input.region_offsets[r + 1]; ++p)
                inputs.push_back(&all_polys[p]);
        }
        merged_groups[gidx] = detail::mergeGroupPolygons(inputs, input.allow_overlap);
        sortPolygonsCanonical(merged_groups[gidx].polygons);
    });

    for (const auto& mr : merged_groups) {
        if (mr.used_fast_path) result->fast_merge_groups += 1;
        else result->clipper_merge_groups += 1;
    }

    // Group by slot_index and coalesce identical footprints with contiguous Z ranges.
    std::map<int64_t, std::vector<size_t>> slot_to_groups;
    for (size_t i = 0; i < groups.size(); ++i) {
        if (!merged_groups[i].polygons.empty())
            slot_to_groups[groups[i].slot_index].push_back(i);
    }

    struct SlotSlabs {
        int64_t slot_index = 0;
        std::vector<Slab> slabs;
    };
    std::vector<SlotSlabs> slots_slabs;
    slots_slabs.reserve(slot_to_groups.size());

    for (const auto& [slot_idx, g_indices] : slot_to_groups) {
        struct Bucket {
            uint64_t hash = 0;
            std::vector<IntPolygon> polys;
            std::vector<std::pair<double, double>> intervals;
        };
        std::vector<Bucket> buckets;
        for (size_t gi : g_indices) {
            const auto& polys = merged_groups[gi].polygons;
            const uint64_t h = hashPolygons(polys);
            const double z0 = input.z_planes_mm[static_cast<size_t>(groups[gi].z0_index)];
            const double z1 = input.z_planes_mm[static_cast<size_t>(groups[gi].z1_index)];
            bool found = false;
            for (auto& b : buckets) {
                if (b.hash == h && polysEqual(b.polys, polys)) {
                    b.intervals.emplace_back(z0, z1);
                    found = true;
                    break;
                }
            }
            if (!found) {
                buckets.push_back({h, polys, {{z0, z1}}});
            }
        }

        SlotSlabs ss;
        ss.slot_index = slot_idx;
        for (auto& b : buckets) {
            std::sort(b.intervals.begin(), b.intervals.end());
            double cur_s = b.intervals[0].first;
            double cur_e = b.intervals[0].second;
            for (size_t k = 1; k < b.intervals.size(); ++k) {
                if (b.intervals[k].first <= cur_e + 1e-9) {
                    cur_e = std::max(cur_e, b.intervals[k].second);
                    result->coalesced_slab_count += 1;
                } else {
                    ss.slabs.push_back({b.polys, cur_s, cur_e});
                    cur_s = b.intervals[k].first;
                    cur_e = b.intervals[k].second;
                }
            }
            ss.slabs.push_back({std::move(b.polys), cur_s, cur_e});
        }
        std::sort(ss.slabs.begin(), ss.slabs.end(), [](const Slab& a, const Slab& b) {
            if (a.z0_mm != b.z0_mm) return a.z0_mm < b.z0_mm;
            if (a.z1_mm != b.z1_mm) return a.z1_mm < b.z1_mm;
            if (a.polygons.empty() != b.polygons.empty()) return a.polygons.size() < b.polygons.size();
            return !a.polygons.empty() && !b.polygons.empty() && polyLess(a.polygons[0], b.polygons[0]);
        });
        slots_slabs.push_back(std::move(ss));
    }

    // Flatten polygon extrusion tasks across all slots/slabs and schedule by weight descending.
    std::vector<ExtrudeTask> tasks;
    for (size_t sp = 0; sp < slots_slabs.size(); ++sp) {
        for (size_t lp = 0; lp < slots_slabs[sp].slabs.size(); ++lp) {
            const auto& polys = slots_slabs[sp].slabs[lp].polygons;
            for (size_t pp = 0; pp < polys.size(); ++pp) {
                size_t w = polys[pp].exterior.size();
                for (const auto& h : polys[pp].holes) w += h.size();
                tasks.push_back({sp, lp, pp, w});
            }
        }
    }

    std::vector<ExtrudedPolygon> task_outputs(tasks.size());
    std::vector<size_t> task_order(tasks.size());
    for (size_t i = 0; i < tasks.size(); ++i) task_order[i] = i;
    std::stable_sort(task_order.begin(), task_order.end(), [&](size_t a, size_t b) {
        return tasks[a].weight > tasks[b].weight;
    });

    parallelForIndices(task_order, effective_workers, [&](size_t tidx) {
        const auto& t = tasks[tidx];
        const auto& slab = slots_slabs[t.slot_pos].slabs[t.slab_pos];
        task_outputs[tidx] = detail::extrudeCanonicalPolygon(
            slab.polygons[t.poly_pos], input.grid_mm, slab.z0_mm, slab.z1_mm);
    });

    // Assemble deterministic per-slot meshes via prefix sums.
    result->slots.resize(slots_slabs.size());
    std::vector<size_t> slot_vcounts(slots_slabs.size(), 0);
    std::vector<size_t> slot_fcounts(slots_slabs.size(), 0);
    std::vector<size_t> slot_ccounts(slots_slabs.size(), 0);
    for (size_t tidx = 0; tidx < tasks.size(); ++tidx) {
        const size_t sp = tasks[tidx].slot_pos;
        slot_vcounts[sp] += task_outputs[tidx].vertices.size() / 3;
        slot_fcounts[sp] += task_outputs[tidx].faces.size() / 3;
        slot_ccounts[sp] += 1;
    }

    for (size_t sp = 0; sp < slots_slabs.size(); ++sp) {
        auto& sm = result->slots[sp];
        sm.slot_index = slots_slabs[sp].slot_index;
        if (slot_vcounts[sp] > std::numeric_limits<uint32_t>::max())
            throw std::runtime_error("Slot mesh exceeds uint32 vertex indices");
        sm.vertices.reserve(slot_vcounts[sp] * 3);
        sm.faces.reserve(slot_fcounts[sp] * 3);
        sm.component_ranges.reserve(slot_ccounts[sp] * 4);
    }

    for (size_t tidx = 0; tidx < tasks.size(); ++tidx) {
        const size_t sp = tasks[tidx].slot_pos;
        auto& sm = result->slots[sp];
        const auto& ep = task_outputs[tidx];
        const uint64_t v_start = sm.vertices.size() / 3;
        const uint64_t f_start = sm.faces.size() / 3;
        const uint32_t v_off = static_cast<uint32_t>(v_start);

        sm.vertices.insert(sm.vertices.end(), ep.vertices.begin(), ep.vertices.end());
        for (uint32_t idx : ep.faces) sm.faces.push_back(idx + v_off);

        const uint64_t v_end = sm.vertices.size() / 3;
        const uint64_t f_end = sm.faces.size() / 3;
        sm.component_ranges.push_back(v_start);
        sm.component_ranges.push_back(v_end);
        sm.component_ranges.push_back(f_start);
        sm.component_ranges.push_back(f_end);
        sm.hole_count += ep.hole_count;
        sm.area_mm2 += ep.area_mm2;
    }

    return result;
}

} // namespace lumina_svg_core
