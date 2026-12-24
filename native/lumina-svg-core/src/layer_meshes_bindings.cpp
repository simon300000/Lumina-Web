#include "lumina_svg_core/layer_meshes.h"

#include <pybind11/numpy.h>
#include <pybind11/pybind11.h>
#include <pybind11/stl.h>

#include <cmath>
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <vector>

namespace py = pybind11;

namespace {

using lumina_svg_core::LayerMeshesInput;
using lumina_svg_core::LayerMeshesOutput;
using lumina_svg_core::SlotMeshData;

struct SlotMeshView {
    std::shared_ptr<LayerMeshesOutput> owner;
    size_t index = 0;
    const SlotMeshData& data() const { return owner->slots[index]; }
};

py::capsule outputOwner(const std::shared_ptr<LayerMeshesOutput>& owner) {
    return py::capsule(
        new std::shared_ptr<LayerMeshesOutput>(owner),
        [](void* ptr) {
            delete static_cast<std::shared_ptr<LayerMeshesOutput>*>(ptr);
        });
}

template <typename T>
py::array view2D(
    const std::vector<T>& vec,
    py::ssize_t cols,
    const std::shared_ptr<LayerMeshesOutput>& owner) {
    const py::ssize_t rows = static_cast<py::ssize_t>(vec.size()) / cols;
    py::array arr(
        py::dtype::of<T>(),
        {rows, cols},
        {static_cast<py::ssize_t>(sizeof(T)) * cols,
         static_cast<py::ssize_t>(sizeof(T))},
        vec.data(),
        outputOwner(owner));
    arr.attr("setflags")(false);
    return arr;
}

std::vector<int64_t> readOffsets(const py::array& raw, const char* name) {
    auto arr = py::array_t<int64_t, py::array::c_style | py::array::forcecast>::ensure(raw);
    if (!arr || arr.ndim() != 1)
        throw std::invalid_argument(std::string(name) + " must be a 1D integer array");
    const auto buf = arr.unchecked<1>();
    std::vector<int64_t> out(static_cast<size_t>(arr.shape(0)));
    for (py::ssize_t i = 0; i < arr.shape(0); ++i) out[static_cast<size_t>(i)] = buf(i);
    return out;
}

std::vector<int64_t> readXY(const py::array& raw, double grid_mm) {
    if (!std::isfinite(grid_mm) || grid_mm <= 0.0)
        throw std::invalid_argument("grid_mm must be positive and finite");
    if (raw.ndim() != 2 || raw.shape(1) != 2)
        throw std::invalid_argument("xy must have shape (P, 2)");
    const py::ssize_t n = raw.shape(0);
    std::vector<int64_t> out(static_cast<size_t>(n) * 2);

    if (py::isinstance<py::array_t<int64_t>>(raw) ||
        raw.dtype().kind() == 'i' || raw.dtype().kind() == 'u') {
        auto arr = py::array_t<int64_t, py::array::c_style | py::array::forcecast>::ensure(raw);
        if (!arr) throw std::invalid_argument("xy integer array conversion failed");
        const auto buf = arr.unchecked<2>();
        for (py::ssize_t i = 0; i < n; ++i) {
            out[static_cast<size_t>(i) * 2 + 0] = buf(i, 0);
            out[static_cast<size_t>(i) * 2 + 1] = buf(i, 1);
        }
        return out;
    }

    auto arr = py::array_t<double, py::array::c_style | py::array::forcecast>::ensure(raw);
    if (!arr) throw std::invalid_argument("xy must be int64 or float64");
    const auto buf = arr.unchecked<2>();
    for (py::ssize_t i = 0; i < n; ++i) {
        const double sx = buf(i, 0) / grid_mm;
        const double sy = buf(i, 1) / grid_mm;
        if (!std::isfinite(sx) || !std::isfinite(sy) ||
            std::abs(sx) > 0x1p28 || std::abs(sy) > 0x1p28) {
            throw std::invalid_argument("xy float64 coordinate out of grid range");
        }
        out[static_cast<size_t>(i) * 2 + 0] = static_cast<int64_t>(std::floor(sx + 0.5));
        out[static_cast<size_t>(i) * 2 + 1] = static_cast<int64_t>(std::floor(sy + 0.5));
    }
    return out;
}

std::shared_ptr<LayerMeshesOutput> buildLayerMeshesPy(
    const py::array& xy,
    const py::array& ring_offsets,
    const py::array& polygon_offsets,
    const py::array& region_offsets,
    const py::array& runs,
    const py::array& z_planes_mm,
    double grid_mm,
    int workers,
    bool allow_overlap) {
    LayerMeshesInput input;
    input.grid_mm = grid_mm;
    input.workers = workers;
    input.allow_overlap = allow_overlap;
    input.xy = readXY(xy, grid_mm);
    input.ring_offsets = readOffsets(ring_offsets, "ring_offsets");
    input.polygon_offsets = readOffsets(polygon_offsets, "polygon_offsets");
    input.region_offsets = readOffsets(region_offsets, "region_offsets");

    auto runs_arr = py::array_t<int64_t, py::array::c_style | py::array::forcecast>::ensure(runs);
    if (!runs_arr || runs_arr.ndim() != 2 || runs_arr.shape(1) != 4)
        throw std::invalid_argument("runs must have shape (N, 4)");
    {
        const auto buf = runs_arr.unchecked<2>();
        const py::ssize_t n = runs_arr.shape(0);
        input.runs.resize(static_cast<size_t>(n) * 4);
        for (py::ssize_t i = 0; i < n; ++i) {
            for (py::ssize_t c = 0; c < 4; ++c)
                input.runs[static_cast<size_t>(i) * 4 + static_cast<size_t>(c)] = buf(i, c);
        }
    }

    auto z_arr = py::array_t<double, py::array::c_style | py::array::forcecast>::ensure(z_planes_mm);
    if (!z_arr || z_arr.ndim() != 1)
        throw std::invalid_argument("z_planes_mm must be a 1D float64 array");
    {
        const auto buf = z_arr.unchecked<1>();
        input.z_planes_mm.resize(static_cast<size_t>(z_arr.shape(0)));
        for (py::ssize_t i = 0; i < z_arr.shape(0); ++i)
            input.z_planes_mm[static_cast<size_t>(i)] = buf(i);
    }

    py::gil_scoped_release release;
    return lumina_svg_core::buildLayerMeshes(input);
}

} // namespace

void bindLayerMeshes(py::module_& module) {
    py::class_<SlotMeshView>(module, "SlotMesh")
        .def_property_readonly("slot_index", [](const SlotMeshView& v) { return v.data().slot_index; })
        .def_property_readonly("vertices", [](const SlotMeshView& v) {
            return view2D(v.data().vertices, 3, v.owner);
        })
        .def_property_readonly("faces", [](const SlotMeshView& v) {
            return view2D(v.data().faces, 3, v.owner);
        })
        .def_property_readonly("component_ranges", [](const SlotMeshView& v) {
            return view2D(v.data().component_ranges, 4, v.owner);
        })
        .def_property_readonly("vertex_count", [](const SlotMeshView& v) {
            return static_cast<uint64_t>(v.data().vertices.size() / 3);
        })
        .def_property_readonly("face_count", [](const SlotMeshView& v) {
            return static_cast<uint64_t>(v.data().faces.size() / 3);
        })
        .def_property_readonly("component_count", [](const SlotMeshView& v) {
            return static_cast<uint64_t>(v.data().component_ranges.size() / 4);
        })
        .def_property_readonly("hole_count", [](const SlotMeshView& v) { return v.data().hole_count; })
        .def_property_readonly("area_mm2", [](const SlotMeshView& v) { return v.data().area_mm2; });

    py::class_<LayerMeshesOutput, std::shared_ptr<LayerMeshesOutput>>(module, "LayerMeshesResult")
        .def_property_readonly("slots", [](const std::shared_ptr<LayerMeshesOutput>& self) {
            py::tuple out(self->slots.size());
            for (size_t i = 0; i < self->slots.size(); ++i)
                out[i] = SlotMeshView{self, i};
            return out;
        })
        .def_property_readonly("slot_indices", [](const std::shared_ptr<LayerMeshesOutput>& self) {
            py::array_t<int64_t> out(static_cast<py::ssize_t>(self->slots.size()));
            auto buf = out.mutable_unchecked<1>();
            for (size_t i = 0; i < self->slots.size(); ++i)
                buf(static_cast<py::ssize_t>(i)) = self->slots[i].slot_index;
            out.attr("setflags")(false);
            return out;
        })
        .def_readonly("worker_count", &LayerMeshesOutput::worker_count)
        .def_readonly("fast_merge_groups", &LayerMeshesOutput::fast_merge_groups)
        .def_readonly("clipper_merge_groups", &LayerMeshesOutput::clipper_merge_groups)
        .def_readonly("coalesced_slab_count", &LayerMeshesOutput::coalesced_slab_count)
        .def_property_readonly("total_vertices", [](const LayerMeshesOutput& self) {
            uint64_t total = 0;
            for (const auto& s : self.slots) total += s.vertices.size() / 3;
            return total;
        })
        .def_property_readonly("total_faces", [](const LayerMeshesOutput& self) {
            uint64_t total = 0;
            for (const auto& s : self.slots) total += s.faces.size() / 3;
            return total;
        });

    module.def(
        "build_layer_meshes",
        &buildLayerMeshesPy,
        py::arg("xy"),
        py::arg("ring_offsets"),
        py::arg("polygon_offsets"),
        py::arg("region_offsets"),
        py::arg("runs"),
        py::arg("z_planes_mm"),
        py::arg("grid_mm"),
        py::arg("workers") = 0,
        py::arg("allow_overlap") = false,
        "Merge co-grid layer runs per (slot, z0, z1) and extrude watertight closed meshes.");
}
