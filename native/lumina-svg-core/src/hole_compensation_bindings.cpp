// Copyright 2025 neroued (ChromaPrint3D), Apache-2.0.
// Modified for Lumina Studio: reuse the area/perimeter hole criteria and
// 100000/mm grid from vector_mesh_builder.cpp, without offsets, simplification,
// color grouping, or mesh operations. Canonical noded boundary faces preserve
// painted islands and derive filled coverage after one global union.
// See THIRD_PARTY_NOTICES.md and THIRD_PARTY_LICENSES/ChromaPrint3D.txt.

#include "hole_compensation.h"

#include <pybind11/numpy.h>
#include <pybind11/pybind11.h>

#include <stdexcept>
#include <vector>

namespace py = pybind11;
namespace clipper = Clipper2Lib;
namespace compensation = lumina_svg_core::compensation;
namespace {

using compensation::CanonicalPath;
using compensation::PolygonParts;

clipper::Paths64 ReadRings(const py::iterable& rings) {
  clipper::Paths64 paths;
  for (const py::handle ring : rings) {
    auto coordinates =
        py::array_t<double, py::array::c_style | py::array::forcecast>::ensure(ring);
    if (!coordinates || coordinates.ndim() != 2 || coordinates.shape(1) != 2) {
      throw std::invalid_argument("SVG compensation rings require float64 Nx2 coordinates");
    }
    compensation::AppendRing(
        paths, coordinates.data(), static_cast<std::size_t>(coordinates.shape(0)));
  }
  return paths;
}

py::array_t<double> RingArray(const CanonicalPath& path, bool positive) {
  const auto count = static_cast<py::ssize_t>(path.size());
  py::array_t<double> coordinates({count, py::ssize_t{2}});
  compensation::WriteRingMm(path, positive, coordinates.mutable_data());
  return coordinates;
}

py::list ExportPolygons(const std::vector<PolygonParts>& polygons) {
  py::list result;
  for (const auto& polygon : polygons) {
    py::list interiors;
    for (const auto* interior : polygon.interiors) {
      interiors.append(RingArray(*interior, false));
    }
    result.append(py::make_tuple(RingArray(*polygon.shell, true), interiors));
  }
  return result;
}

py::tuple FindHolesMm(const py::iterable& rings, double max_area, double max_width) {
  compensation::ValidateThreshold(max_area, "max_hole_area_mm2");
  compensation::ValidateThreshold(max_width, "max_hole_width_mm");
  const auto paths = ReadRings(rings);
  compensation::HoleResult result;
  {
    py::gil_scoped_release release;
    compensation::FindHoles(paths, max_area, max_width, result);
  }
  return py::make_tuple(ExportPolygons(result.holes), ExportPolygons(result.coverage));
}

}  // namespace

PYBIND11_MODULE(_lumina_svg_compensation, module) {
  module.doc() = "Optional physical-mm SVG hole compensation / 可选 SVG 毫米孔洞补偿";
  module.def(
      "find_holes_mm", &FindHolesMm, py::arg("rings"),
      py::arg("max_hole_area_mm2"), py::arg("max_hole_width_mm"),
      R"doc(Find enclosed holes and filled coverage in physical millimetres.
识别物理毫米坐标中的封闭孔洞，并返回补偿后的覆盖区域。

Args:
    rings: Float64 Nx2 rings, shells CCW and holes CW.
        float64 Nx2 环坐标，外环逆时针，孔环顺时针。
    max_hole_area_mm2: Nonnegative hole area threshold; zero disables it.
        非负孔洞面积阈值，零表示关闭面积判断。
    max_hole_width_mm: Nonnegative 2*area/perimeter threshold; zero disables it.
        非负 2*面积/周长阈值，零表示关闭宽度判断。

Returns:
    (holes, filled_coverage), each a list of (shell, interiors) owning arrays.
    (孔洞, 补偿后覆盖区域)，两者均为拥有内存的 (外环, 内环列表) 列表。

Raises:
    ValueError: A setting or coordinate cannot be represented.
        参数或坐标无效或超出表示范围。
)doc");
}
