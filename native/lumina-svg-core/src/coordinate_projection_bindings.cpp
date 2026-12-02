// Python bindings for the target-grid projection.
#include "coordinate_projection.h"
#include <pybind11/numpy.h>
#include <pybind11/pybind11.h>
#include <stdexcept>
#include <vector>

namespace py = pybind11;
namespace projection = lumina_svg_core::projection;
namespace {
using projection::Node;
using projection::Path;

projection::ParsedRegions readRegions(
    const py::iterable& regions,
    double units_per_coordinate,
    bool require_integer_coordinates) {
    projection::ParsedRegions parsed;
    for (const auto region : regions) {
        const auto start = parsed.paths.size();
        for (const auto ring : py::reinterpret_borrow<py::iterable>(region)) {
            const auto input = py::array_t<
                double, py::array::c_style | py::array::forcecast>::ensure(ring);
            if (!input || input.ndim() != 2 || input.shape(1) != 2)
                throw std::invalid_argument("Projection rings must have shape (N, 2)");
            projection::appendRing(
                parsed, input.data(), static_cast<std::size_t>(input.shape(0)),
                units_per_coordinate, require_integer_coordinates);
        }
        parsed.ranges.emplace_back(start, parsed.paths.size());
    }
    return parsed;
}

py::array_t<int64_t> coordinates(const Path& path) {
    py::array_t<int64_t> output({static_cast<py::ssize_t>(path.size() + 1), py::ssize_t{2}});
    auto data = output.mutable_unchecked<2>();
    for (std::size_t i = 0; i <= path.size(); ++i) {
        const auto& point = path[i % path.size()];
        data(i, 0) = point.x;
        data(i, 1) = point.y;
    }
    return output;
}

py::list emitRegions(const std::vector<Node>& trees) {
    py::list output;
    for (const auto& tree : trees) {
        std::vector<projection::PolygonRings> parts;
        projection::appendPolygons(tree, parts);
        py::list polygons;
        for (const auto& part : parts) {
            py::list holes;
            for (const auto* hole : part.holes) holes.append(coordinates(*hole));
            polygons.append(py::make_tuple(coordinates(*part.shell), holes));
        }
        output.append(polygons);
    }
    return output;
}

py::list projectRegions(const py::iterable& regions, double units_per_coordinate) {
    projection::validateScale(units_per_coordinate);
    const auto parsed = readRegions(regions, units_per_coordinate, false);
    std::vector<Node> trees;
    {
        py::gil_scoped_release release;
        trees = projection::projectRegions(parsed);
    }
    return emitRegions(trees);
}

py::list canonicalizeGridRegions(const py::iterable& regions) {
    const auto parsed = readRegions(regions, 1.0, true);
    std::vector<Node> trees;
    {
        py::gil_scoped_release release;
        trees = projection::canonicalizeGridRegions(parsed);
    }
    return emitRegions(trees);
}
} // namespace

void bindCoordinateProjection(py::module_& module) {
    module.def("project_regions_to_grid", &projectRegions,
               py::arg("regions"), py::arg("units_per_coordinate"),
               "Project labelled rings onto one canonical integer grid; ties round away from zero.");
    module.def("canonicalize_grid_regions", &canonicalizeGridRegions,
               py::arg("regions"),
               "Canonicalize already-owned integer-grid coverage without changing its fill.");
}
