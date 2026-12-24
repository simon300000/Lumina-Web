// SPDX-License-Identifier: AGPL-3.0-only
// C ABI over lumina-svg-core. It replaces src/*bindings.cpp for WebAssembly.
//
// Functions that can fail return a null pointer and set the last error. Returned handles are
// owned by the caller and freed with the matching *_free function. Array pointers stay valid
// until their handle is freed, but JS views must be recreated after every call because memory
// can grow. One instance runs one call at a time.

#include "coordinate_projection.h"
#include "hole_compensation.h"
#include "lumina_svg_core/geometry_kernel.h"
#include "lumina_svg_core/paint_command.h"

#include <emscripten/emscripten.h>

#include <cfloat>
#include <cstdint>
#include <memory>
#include <new>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#define API extern "C" EMSCRIPTEN_KEEPALIVE

namespace {

using lumina_svg_core::GeometryCollection;
using lumina_svg_core::NativeResult;
namespace compensation = lumina_svg_core::compensation;
namespace projection = lumina_svg_core::projection;

// Same exception groups as pybind11. Shared with svg_core.ts.
enum ErrorKind { NONE = 0, VALUE_ERROR = 1, RUNTIME_ERROR = 2, MEMORY_ERROR = 3 };
int error_kind = NONE;
std::string error_message;

void set_error(ErrorKind kind, const char* message) noexcept {
    error_kind = kind;
    try {
        error_message = message;
    } catch (...) {
        error_message.clear();
    }
}

template <typename F>
auto guarded(F&& body) -> decltype(body()) {
    error_kind = NONE;
    try {
        return body();
    } catch (const std::bad_alloc& error) {
        set_error(MEMORY_ERROR, error.what());
    } catch (const std::invalid_argument& error) {
        set_error(VALUE_ERROR, error.what());
    } catch (const std::domain_error& error) {
        set_error(VALUE_ERROR, error.what());
    } catch (const std::length_error& error) {
        set_error(VALUE_ERROR, error.what());
    } catch (const std::range_error& error) {
        set_error(VALUE_ERROR, error.what());
    } catch (const std::exception& error) {
        set_error(RUNTIME_ERROR, error.what());
    } catch (...) {
        set_error(RUNTIME_ERROR, "Caught an unknown exception!");
    }
    return {};
}

// Regions -> polygons -> rings -> points. Ring 0 of each polygon is the shell. Coordinates are
// interleaved x/y; print-grid integers are at most 2^52, so f64 stores them exactly.
struct PolygonTable {
    std::vector<uint32_t> regions{0};
    std::vector<uint32_t> polygons{0};
    std::vector<uint32_t> rings{0};
    std::vector<double> coordinates;

    void end_ring() { rings.push_back(static_cast<uint32_t>(coordinates.size() / 2)); }
    void end_polygon() { polygons.push_back(static_cast<uint32_t>(rings.size() - 1)); }
    void end_region() { regions.push_back(static_cast<uint32_t>(polygons.size() - 1)); }
};

void append_grid_ring(PolygonTable& table, const projection::Path& path) {
    for (std::size_t i = 0; i <= path.size(); ++i) {
        const auto& point = path[i % path.size()];
        table.coordinates.push_back(static_cast<double>(point.x));
        table.coordinates.push_back(static_cast<double>(point.y));
    }
    table.end_ring();
}

std::unique_ptr<PolygonTable> grid_table(const std::vector<projection::Node>& trees) {
    auto table = std::make_unique<PolygonTable>();
    for (const auto& tree : trees) {
        std::vector<projection::PolygonRings> parts;
        projection::appendPolygons(tree, parts);
        for (const auto& part : parts) {
            append_grid_ring(*table, *part.shell);
            for (const auto* hole : part.holes) append_grid_ring(*table, *hole);
            table->end_polygon();
        }
        table->end_region();
    }
    return table;
}

void append_mm_polygons(PolygonTable& table, const std::vector<compensation::PolygonParts>& parts) {
    const auto append = [&table](const compensation::CanonicalPath& path, bool positive) {
        const auto start = table.coordinates.size();
        table.coordinates.resize(start + 2 * path.size());
        compensation::WriteRingMm(path, positive, table.coordinates.data() + start);
        table.end_ring();
    };
    for (const auto& part : parts) {
        append(*part.shell, true);
        for (const auto* interior : part.interiors) append(*interior, false);
        table.end_polygon();
    }
    table.end_region();
}

projection::ParsedRegions read_regions(
    const uint32_t* region_offsets, uint32_t region_count, const uint32_t* ring_offsets,
    const double* coordinates, double units, bool integers) {
    projection::ParsedRegions parsed;
    for (uint32_t region = 0; region < region_count; ++region) {
        const auto start = parsed.paths.size();
        for (auto ring = region_offsets[region]; ring < region_offsets[region + 1]; ++ring) {
            projection::appendRing(parsed, coordinates + 2 * ring_offsets[ring],
                                   ring_offsets[ring + 1] - ring_offsets[ring], units, integers);
        }
        parsed.ranges.emplace_back(start, parsed.paths.size());
    }
    return parsed;
}

template <typename T>
uint32_t* put(uint32_t* out, const std::vector<T>& values) {
    *out++ = static_cast<uint32_t>(reinterpret_cast<std::uintptr_t>(values.data()));
    *out++ = static_cast<uint32_t>(values.size());
    return out;
}

using ResultHandle = std::shared_ptr<NativeResult>;

// A recording with its commands as flat arrays. Each command has COMMAND_SCALARS numbers; the offset
// tables hold count + 1 entries. Kinds, verbs, caps and joins are the enum values of lunasvg.h.
struct Recording {
    lumina_svg_core::RecorderResult result;
    std::vector<double> scalars;
    std::vector<uint32_t> verb_offsets{0}, point_offsets{0}, dash_offsets{0}, potential_offsets{0}, kind_offsets{0};
    std::vector<uint8_t> verbs, potentials;
    std::vector<double> points, dashes;
    std::string source_kinds;

    explicit Recording(lumina_svg_core::RecorderResult&& value) : result(std::move(value)) {
        for (const auto& c : result.commands) {
            const auto& t = c.transform;
            // Order shared with svg_core.ts.
            for (double v : {
                     static_cast<double>(c.kind), t.a, t.b, t.c, t.d, t.e, t.f,
                     static_cast<double>(c.rgba[0]), static_cast<double>(c.rgba[1]),
                     static_cast<double>(c.rgba[2]), static_cast<double>(c.rgba[3]),
                     static_cast<double>(c.fill_rule), c.stroke.width, c.stroke.miter_limit,
                     c.stroke.dash_offset, static_cast<double>(c.stroke.line_cap),
                     static_cast<double>(c.stroke.line_join), c.has_partial_alpha ? 1.0 : 0.0,
                     c.paint_opacity, c.non_scaling_stroke ? 1.0 : 0.0, c.group_opacity,
                     static_cast<double>(c.source_index),
                     static_cast<double>(c.relative_path_operation_count),
                     static_cast<double>(c.transform_operation_count), c.path_input_precision_error,
                     c.path_input_precision_error_x, c.path_input_precision_error_y,
                     c.path_lowering_precision_error, c.path_coordinates_exact ? 1.0 : 0.0,
                     c.transform_coordinates_exact ? 1.0 : 0.0, c.source_fill_area_upper_bound,
                     c.source_has_lowered_curve ? 1.0 : 0.0,
                     c.stroke_direction_input_ambiguous ? 1.0 : 0.0,
                     c.isolated_stroke_direction_input_ambiguous ? 1.0 : 0.0,
                     c.transform_linear_precision_error, c.transform_translation_precision_error})
                scalars.push_back(v);
            for (auto verb : c.path_verbs) verbs.push_back(static_cast<uint8_t>(verb));
            for (const auto& point : c.path_points) {
                points.push_back(point.x);
                points.push_back(point.y);
            }
            dashes.insert(dashes.end(), c.stroke.dash_array.begin(), c.stroke.dash_array.end());
            potentials.insert(potentials.end(), c.source_subpath_area_potential.begin(),
                              c.source_subpath_area_potential.end());
            source_kinds += c.source_kind;
            verb_offsets.push_back(static_cast<uint32_t>(verbs.size()));
            point_offsets.push_back(static_cast<uint32_t>(points.size() / 2));
            dash_offsets.push_back(static_cast<uint32_t>(dashes.size()));
            potential_offsets.push_back(static_cast<uint32_t>(potentials.size()));
            kind_offsets.push_back(static_cast<uint32_t>(source_kinds.size()));
        }
        // Only the arrays are read from now on.
        std::vector<lunasvg::PaintCommand>().swap(result.commands);
    }
};

}  // namespace

API int lsc_error_kind() { return error_kind; }
API const char* lsc_error_message() { return error_message.c_str(); }

// Numeric facts about the build, used by tests: result schema, recorder schema,
// sizeof(long double), LDBL_MANT_DIG, sizeof(size_t).
API void lsc_build_info(uint32_t* out) {
    out[0] = lumina_svg_core::RESULT_SCHEMA_VERSION;
    out[1] = lumina_svg_core::RECORDER_SCHEMA_VERSION;
    out[2] = sizeof(long double);
    out[3] = LDBL_MANT_DIG;
    out[4] = sizeof(std::size_t);
}

API ResultHandle* lsc_analyze(const char* svg, uint32_t size, double width_mm,
                              double tolerance_mm, int allow_strokes) {
    return guarded([&] {
        return new ResultHandle(lumina_svg_core::analyzeSvgData(
            std::string(svg, size), width_mm, tolerance_mm, allow_strokes != 0));
    });
}

API void lsc_result_free(ResultHandle* handle) { delete handle; }
API const char* lsc_result_status(const ResultHandle* handle) { return (*handle)->status.c_str(); }
API const char* lsc_result_reason(const ResultHandle* handle) {
    return (*handle)->reason_code.c_str();
}

// Order shared with svg_core.ts.
API void lsc_result_scalars(const ResultHandle* handle, double* out) {
    const NativeResult& r = **handle;
    for (double value : r.bbox) *out++ = value;
    for (double value : r.viewport_bounds) *out++ = value;
    for (double value : {
             static_cast<double>(r.schema_version), r.image_vectorizer_origin ? 1.0 : 0.0,
             r.scale_factor, r.grid_to_source_unit, r.max_flattening_error_mm,
             r.max_quantization_error_mm, r.recorder_seconds, r.kernel_seconds, r.bounds_seconds,
             r.replay_seconds, r.topology_seconds, r.normalization_raw_seconds,
             r.composite_seconds, r.normalization_visible_seconds, r.export_seconds,
             static_cast<double>(r.replay_worker_count), static_cast<double>(r.input_paint_count)})
        *out++ = value;
    for (const auto* c : {&r.raw, &r.visible, &r.silhouette}) {
        *out++ = static_cast<double>(c->geometryCount());
        *out++ = static_cast<double>(c->componentCount());
        *out++ = static_cast<double>(c->holeCount());
    }
    *out++ = static_cast<double>(r.unprintable_fragments.count());
}

// (pointer, element count) pairs in the field order of result.h. `which`: raw, visible, silhouette.
API void lsc_collection_arrays(const ResultHandle* handle, int which, uint32_t* out) {
    const NativeResult& r = **handle;
    const GeometryCollection& c = which == 0 ? r.raw : which == 1 ? r.visible : r.silhouette;
    out = put(out, c.coordinates);
    out = put(out, c.ring_offsets);
    out = put(out, c.polygon_offsets);
    out = put(out, c.geometry_offsets);
    out = put(out, c.hole_parent);
    out = put(out, c.rgba);
    out = put(out, c.rgba_f64);
    out = put(out, c.draw_indices);
    out = put(out, c.source_indices);
    out = put(out, c.source_kinds);
    out = put(out, c.contributor_offsets);
    out = put(out, c.contributor_draw_indices);
    out = put(out, c.contributor_source_indices);
    out = put(out, c.contributor_source_kinds);
    put(out, c.contributor_weights);
}

API void lsc_unprintable_arrays(const ResultHandle* handle, uint32_t* out) {
    const auto& f = (*handle)->unprintable_fragments;
    out = put(out, f.reason_ids);
    out = put(out, f.rgba);
    out = put(out, f.rgba_f64);
    out = put(out, f.draw_indices);
    out = put(out, f.source_indices);
    out = put(out, f.source_kinds);
    put(out, f.subpath_indices);
}

// record_paint_commands and record_paint_commands_svg: both read the same bytes in C++.
API Recording* lsc_record(const char* svg, uint32_t size) {
    return guarded([&] {
        return new Recording(lumina_svg_core::recordPaintCommandsSvg(std::string(svg, size)));
    });
}

API void lsc_recording_free(Recording* recording) { delete recording; }
API const char* lsc_recording_status(const Recording* r) { return r->result.status.c_str(); }
API const char* lsc_recording_reason(const Recording* r) { return r->result.reason_code.c_str(); }

// Schema version, bounds, viewport, image-vectorizer origin, non-scaling stroke.
API void lsc_recording_scalars(const Recording* recording, double* out) {
    const auto& r = recording->result;
    for (double value : {static_cast<double>(r.schema_version), double(r.bounds.x), double(r.bounds.y),
                         double(r.bounds.w), double(r.bounds.h), double(r.viewport.x),
                         double(r.viewport.y), double(r.viewport.w), double(r.viewport.h),
                         r.image_vectorizer_origin ? 1.0 : 0.0, r.has_non_scaling_stroke ? 1.0 : 0.0})
        *out++ = value;
}

API void lsc_recording_arrays(const Recording* r, uint32_t* out) {
    out = put(out, r->scalars);
    out = put(out, r->verb_offsets);
    out = put(out, r->verbs);
    out = put(out, r->point_offsets);
    out = put(out, r->points);
    out = put(out, r->dash_offsets);
    out = put(out, r->dashes);
    out = put(out, r->potential_offsets);
    out = put(out, r->potentials);
    out = put(out, r->kind_offsets);
    *out++ = static_cast<uint32_t>(reinterpret_cast<std::uintptr_t>(r->source_kinds.data()));
    *out++ = static_cast<uint32_t>(r->source_kinds.size());
}

API PolygonTable* lsc_project_regions(const uint32_t* region_offsets, uint32_t region_count,
                                      const uint32_t* ring_offsets, const double* coordinates,
                                      double units_per_coordinate) {
    return guarded([&] {
        projection::validateScale(units_per_coordinate);
        const auto parsed = read_regions(region_offsets, region_count, ring_offsets, coordinates,
                                         units_per_coordinate, false);
        return grid_table(projection::projectRegions(parsed)).release();
    });
}

API PolygonTable* lsc_canonicalize_regions(const uint32_t* region_offsets, uint32_t region_count,
                                           const uint32_t* ring_offsets,
                                           const double* coordinates) {
    return guarded([&] {
        const auto parsed =
            read_regions(region_offsets, region_count, ring_offsets, coordinates, 1.0, true);
        return grid_table(projection::canonicalizeGridRegions(parsed)).release();
    });
}

// Region 0 holds the selected holes and region 1 the filled coverage. Rings are not closed.
API PolygonTable* lsc_find_holes_mm(const uint32_t* ring_offsets, uint32_t ring_count,
                                    const double* coordinates, double max_area, double max_width) {
    return guarded([&] {
        compensation::ValidateThreshold(max_area, "max_hole_area_mm2");
        compensation::ValidateThreshold(max_width, "max_hole_width_mm");
        Clipper2Lib::Paths64 paths;
        for (uint32_t ring = 0; ring < ring_count; ++ring) {
            compensation::AppendRing(paths, coordinates + 2 * ring_offsets[ring],
                                     ring_offsets[ring + 1] - ring_offsets[ring]);
        }
        compensation::HoleResult result;
        compensation::FindHoles(paths, max_area, max_width, result);
        auto table = std::make_unique<PolygonTable>();
        append_mm_polygons(*table, result.holes);
        append_mm_polygons(*table, result.coverage);
        return table.release();
    });
}

API void lsc_table_arrays(const PolygonTable* table, uint32_t* out) {
    out = put(out, table->regions);
    out = put(out, table->polygons);
    out = put(out, table->rings);
    put(out, table->coordinates);
}

API void lsc_table_free(PolygonTable* table) { delete table; }
