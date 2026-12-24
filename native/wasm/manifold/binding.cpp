// SPDX-License-Identifier: AGPL-3.0-only
// C ABI for the manifold3d 3.5.5 calls used by upstream core/ (model_surface, cloisonne_mesh,
// cloisonne_optics, keychain_attachment, manifold_compat) and by trimesh 5.2.2
// boolean.union(engine="manifold"). Each call mirrors one Python binding
// (bindings/python/manifold3d.cpp in the submodule).
//
// Every function sets lm_error(): 0 on success, 1 when memory ran out (std::bad_alloc),
// 2 for any other C++ exception (message in lm_error_message()).

#include <emscripten/emscripten.h>

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <new>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <vector>

#include "manifold/cross_section.h"
#include "manifold/manifold.h"

#define API extern "C" EMSCRIPTEN_KEEPALIVE

using manifold::CrossSection;
using manifold::Manifold;
using manifold::MeshGL;
using manifold::MeshGL64;

namespace {

int error = 0;
std::string message;

template <class F>
auto guarded(F f, decltype(f()) failed) -> decltype(f()) {
    error = 0;
    try {
        return f();
    } catch (const std::bad_alloc&) {
        error = 1;
    } catch (const std::exception& e) {
        error = 2;
        message = e.what();
    } catch (...) {
        error = 2;
        message = "unknown C++ exception";
    }
    return failed;
}

Manifold* heap(Manifold&& value) { return new Manifold(std::move(value)); }
CrossSection* heap(CrossSection&& value) { return new CrossSection(std::move(value)); }

template <class T>
std::vector<T> copies(const T* const* items, std::uint32_t count) {
    std::vector<T> out;
    out.reserve(count);
    for (std::uint32_t i = 0; i < count; ++i) out.push_back(*items[i]);
    return out;
}

// Copies a mesh into two malloc'd buffers. info = {props, tris, numProp, numVert, numTri}.
template <class Mesh>
int export_mesh(const Mesh& mesh, std::uint32_t* info) {
    using Precision = typename std::decay_t<decltype(mesh.vertProperties)>::value_type;
    const std::size_t props = mesh.vertProperties.size();
    const std::size_t tris = mesh.triVerts.size();
    for (const auto index : mesh.triVerts) {
        if (static_cast<std::uint64_t>(index) > UINT32_MAX) throw std::length_error("triangle index exceeds uint32");
    }
    auto* p = static_cast<Precision*>(std::malloc(props * sizeof(Precision) + 1));
    auto* t = static_cast<std::uint32_t*>(std::malloc(tris * sizeof(std::uint32_t) + 1));
    if (p == nullptr || t == nullptr) {
        std::free(p);
        std::free(t);
        throw std::bad_alloc();
    }
    if (props != 0) std::memcpy(p, mesh.vertProperties.data(), props * sizeof(Precision));
    for (std::size_t i = 0; i < tris; ++i) t[i] = static_cast<std::uint32_t>(mesh.triVerts[i]);
    info[0] = static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(p));
    info[1] = static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(t));
    info[2] = static_cast<std::uint32_t>(mesh.numProp);
    info[3] = static_cast<std::uint32_t>(mesh.numProp == 0 ? 0 : props / mesh.numProp);
    info[4] = static_cast<std::uint32_t>(tris / 3);
    return 1;
}

}  // namespace

API int lm_error() { return error; }
API const char* lm_error_message() { return message.c_str(); }

// m3d.Manifold(m3d.Mesh64(vertices (N, 3) float64, faces (M, 3) uint64))
API Manifold* lm_from_mesh64(const double* vertices, std::uint32_t vertex_count, const std::uint32_t* faces,
                             std::uint32_t face_count) {
    return guarded(
        [&] {
            MeshGL64 mesh;
            mesh.numProp = 3;
            mesh.tolerance = 0;
            mesh.vertProperties.assign(vertices, vertices + 3 * std::size_t{vertex_count});
            mesh.triVerts.assign(faces, faces + 3 * std::size_t{face_count});
            return heap(Manifold(mesh));
        },
        static_cast<Manifold*>(nullptr));
}

// Manifold(mesh=Mesh(vert_properties (N, 3) float32, tri_verts (M, 3) uint32))
API Manifold* lm_from_mesh32(const float* vertices, std::uint32_t vertex_count, const std::uint32_t* faces,
                             std::uint32_t face_count) {
    return guarded(
        [&] {
            MeshGL mesh;
            mesh.numProp = 3;
            mesh.tolerance = 0;
            mesh.vertProperties.assign(vertices, vertices + 3 * std::size_t{vertex_count});
            mesh.triVerts.assign(faces, faces + 3 * std::size_t{face_count});
            return heap(Manifold(mesh));
        },
        static_cast<Manifold*>(nullptr));
}

// m3d.Manifold()
API Manifold* lm_new() {
    return guarded([&] { return new Manifold(); }, static_cast<Manifold*>(nullptr));
}

API void lm_delete(Manifold* solid) { delete solid; }

API Manifold* lm_add(const Manifold* a, const Manifold* b) {
    return guarded([&] { return heap(*a + *b); }, static_cast<Manifold*>(nullptr));
}

API Manifold* lm_subtract(const Manifold* a, const Manifold* b) {
    return guarded([&] { return heap(*a - *b); }, static_cast<Manifold*>(nullptr));
}

// a ^ b
API Manifold* lm_intersect(const Manifold* a, const Manifold* b) {
    return guarded([&] { return heap(*a ^ *b); }, static_cast<Manifold*>(nullptr));
}

// Manifold.batch_boolean(solids, OpType.Add); Manifold.compose(solids) is the same call.
API Manifold* lm_batch_add(const Manifold* const* solids, std::uint32_t count) {
    return guarded([&] { return heap(Manifold::BatchBoolean(copies(solids, count), manifold::OpType::Add)); },
                   static_cast<Manifold*>(nullptr));
}

API Manifold* lm_translate(const Manifold* solid, double x, double y, double z) {
    return guarded([&] { return heap(solid->Translate({x, y, z})); }, static_cast<Manifold*>(nullptr));
}

API Manifold* lm_scale(const Manifold* solid, double x, double y, double z) {
    return guarded([&] { return heap(solid->Scale({x, y, z})); }, static_cast<Manifold*>(nullptr));
}

API Manifold* lm_simplify(const Manifold* solid, double tolerance) {
    return guarded([&] { return heap(solid->Simplify(tolerance)); }, static_cast<Manifold*>(nullptr));
}

// slice(height): the Python binding also applies the default fill rule (Positive).
API CrossSection* lm_slice(const Manifold* solid, double height) {
    return guarded([&] { return heap(CrossSection(solid->Slice(height))); }, static_cast<CrossSection*>(nullptr));
}

// matrix: 3 rows of 4 (numpy transform[:3, :]); la::mat3x4 is column-major.
API Manifold* lm_transform(const Manifold* solid, const double* matrix) {
    return guarded(
        [&] {
            manifold::mat3x4 m;
            for (int row = 0; row < 3; ++row) {
                for (int col = 0; col < 4; ++col) m[col][row] = matrix[4 * row + col];
            }
            return heap(solid->Transform(m));
        },
        static_cast<Manifold*>(nullptr));
}

API int lm_status(const Manifold* solid) {
    return guarded([&] { return static_cast<int>(solid->Status()); }, -1);
}

API int lm_is_empty(const Manifold* solid) {
    return guarded([&] { return solid->IsEmpty() ? 1 : 0; }, -1);
}

API double lm_volume(const Manifold* solid) {
    return guarded([&] { return solid->Volume(); }, 0.0);
}

API int lm_genus(const Manifold* solid) {
    return guarded([&] { return solid->Genus(); }, 0);
}

// len(solid.decompose())
API int lm_num_components(const Manifold* solid) {
    return guarded([&] { return static_cast<int>(solid->Decompose().size()); }, -1);
}

// to_mesh64(); vertex properties are double.
API int lm_to_mesh64(const Manifold* solid, std::uint32_t* info) {
    return guarded([&] { return export_mesh(solid->GetMeshGL64(), info); }, 0);
}

// to_mesh(); vertex properties are float.
API int lm_to_mesh32(const Manifold* solid, std::uint32_t* info) {
    return guarded([&] { return export_mesh(solid->GetMeshGL(), info); }, 0);
}

// m3d.CrossSection(contours, fillrule): rings of interleaved x, y; ring_ends holds the end
// point of each ring.
API CrossSection* lm_section_new(const double* points, const std::uint32_t* ring_ends, std::uint32_t ring_count,
                                 int fill_rule) {
    return guarded(
        [&] {
            manifold::Polygons contours(ring_count);
            std::uint32_t start = 0;
            for (std::uint32_t ring = 0; ring < ring_count; ++ring) {
                for (std::uint32_t i = start; i < ring_ends[ring]; ++i) {
                    contours[ring].push_back({points[2 * i], points[2 * i + 1]});
                }
                start = ring_ends[ring];
            }
            return new CrossSection(contours, static_cast<CrossSection::FillRule>(fill_rule));
        },
        static_cast<CrossSection*>(nullptr));
}

API void lm_section_delete(CrossSection* section) { delete section; }

// The Python binding: Manifold::Extrude(self.ToPolygons(), height, 0, 0.0f, (1.0f, 1.0f)).
API Manifold* lm_section_extrude(const CrossSection* section, double height) {
    return guarded(
        [&] { return heap(Manifold::Extrude(section->ToPolygons(), height, 0, 0.0, manifold::vec2(1.0, 1.0))); },
        static_cast<Manifold*>(nullptr));
}

API CrossSection* lm_section_subtract(const CrossSection* a, const CrossSection* b) {
    return guarded([&] { return heap(*a - *b); }, static_cast<CrossSection*>(nullptr));
}

API CrossSection* lm_section_intersect(const CrossSection* a, const CrossSection* b) {
    return guarded([&] { return heap(*a ^ *b); }, static_cast<CrossSection*>(nullptr));
}

// CrossSection.batch_boolean(sections, OpType.Add)
API CrossSection* lm_section_batch_add(const CrossSection* const* sections, std::uint32_t count) {
    return guarded(
        [&] { return heap(CrossSection::BatchBoolean(copies(sections, count), manifold::OpType::Add)); },
        static_cast<CrossSection*>(nullptr));
}

// CrossSection.compose(sections)
API CrossSection* lm_section_compose(const CrossSection* const* sections, std::uint32_t count) {
    return guarded([&] { return heap(CrossSection::Compose(copies(sections, count))); },
                   static_cast<CrossSection*>(nullptr));
}

API CrossSection* lm_section_simplify(const CrossSection* section, double epsilon) {
    return guarded([&] { return heap(section->Simplify(epsilon)); }, static_cast<CrossSection*>(nullptr));
}

// offset(delta, JoinType.Miter) with the binding's defaults miter_limit=2.0, circular_segments=0.
API CrossSection* lm_section_offset_miter(const CrossSection* section, double delta) {
    return guarded([&] { return heap(section->Offset(delta, CrossSection::JoinType::Miter, 2.0, 0)); },
                   static_cast<CrossSection*>(nullptr));
}

API double lm_section_area(const CrossSection* section) {
    return guarded([&] { return section->Area(); }, 0.0);
}

API int lm_section_is_empty(const CrossSection* section) {
    return guarded([&] { return section->IsEmpty() ? 1 : 0; }, -1);
}

// decompose(): a malloc'd array of new sections. info = {array, count}.
API int lm_section_decompose(const CrossSection* section, std::uint32_t* info) {
    return guarded(
        [&] {
            std::vector<CrossSection> parts = section->Decompose();
            auto** out = static_cast<CrossSection**>(std::calloc(parts.size() + 1, sizeof(CrossSection*)));
            if (out == nullptr) throw std::bad_alloc();
            try {
                for (std::size_t i = 0; i < parts.size(); ++i) out[i] = heap(std::move(parts[i]));
            } catch (...) {
                for (std::size_t i = 0; i < parts.size(); ++i) delete out[i];
                std::free(out);
                throw;
            }
            info[0] = static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(out));
            info[1] = static_cast<std::uint32_t>(parts.size());
            return 1;
        },
        0);
}

// to_polygons(): two malloc'd buffers. info = {points, ring_ends, point count, ring count}.
API int lm_section_to_polygons(const CrossSection* section, std::uint32_t* info) {
    return guarded(
        [&] {
            const manifold::Polygons rings = section->ToPolygons();
            std::size_t count = 0;
            for (const auto& ring : rings) count += ring.size();
            auto* points = static_cast<double*>(std::malloc(2 * count * sizeof(double) + 1));
            auto* ends = static_cast<std::uint32_t*>(std::malloc(rings.size() * sizeof(std::uint32_t) + 1));
            if (points == nullptr || ends == nullptr) {
                std::free(points);
                std::free(ends);
                throw std::bad_alloc();
            }
            std::size_t at = 0;
            for (std::size_t ring = 0; ring < rings.size(); ++ring) {
                for (const auto& point : rings[ring]) {
                    points[2 * at] = point.x;
                    points[2 * at + 1] = point.y;
                    ++at;
                }
                ends[ring] = static_cast<std::uint32_t>(at);
            }
            info[0] = static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(points));
            info[1] = static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(ends));
            info[2] = static_cast<std::uint32_t>(count);
            info[3] = static_cast<std::uint32_t>(rings.size());
            return 1;
        },
        0);
}
