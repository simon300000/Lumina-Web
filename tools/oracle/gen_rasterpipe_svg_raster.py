# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/pipeline/processing_ops/svg_rasterizer.py: rasterize_svg, _parse_svg_length_to_px
and _svg_canvas_height_width_ratio.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_svg_raster.py

Runs upstream e31d78c8 (resvg-py 0.5.0) on tests/fixtures/common/svg and on synthetic SVGs written to
tests/fixtures/rasterpipe/svg_raster/inputs (canvas sizes for the ratio and the pixel budget). Writes
tests/fixtures/rasterpipe/svg_raster/: cases.json (arguments, result shape and array key, or the error
class and message) and arrays.npz (RGBA results). The cache is cleared before each case.
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core.pipeline.processing_ops import svg_rasterizer as sr

OUT = FIXTURES / "rasterpipe" / "svg_raster"
INPUTS = OUT / "inputs"
INPUTS.mkdir(parents=True, exist_ok=True)
arrays: dict[str, np.ndarray] = {}


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.ascontiguousarray(a)
    key = array_digest(a)[:16]
    arrays.setdefault(key, np.array(a))
    return {"array": key, "dtype": a.dtype.str, "shape": list(a.shape)}


lengths = ["10", "10px", " 2.5in ", "3cm", "12mm", "40Q", "9pt", "2pc", "1e1", ".5", "5.", "1E+2MM", "0", "-3",
           "10%", "abc", "", None, "10 px", "10\n", "\t7pt\t", "1e400", "10em", "+5"]
length_cases = [[raw, sr._parse_svg_length_to_px(raw)] for raw in lengths]

canvases = {
    "wh_px.svg": 'width="200" height="100"',
    "wh_mm.svg": 'width="50mm" height="80mm" viewBox="0 0 10 10"',
    "vb_only.svg": 'viewBox="0 0 300 120"',
    "vb_commas.svg": 'viewBox="0,0,40,160"',
    "pct_vb.svg": 'width="100%" height="100%" viewBox="0 0 64 32"',
    "pct_half.svg": 'width="50%" height="100%" viewBox="0 0 64 32"',
    "em_vb.svg": 'width="10em" height="5em" viewBox="0 0 10 50"',
    "width_only.svg": 'width="100" viewBox="0 0 10 30"',
    "bad_vb.svg": 'viewBox="0 0 -5 10"',
    "none.svg": '',
    "tall.svg": 'width="10" height="4000"',
    "wide.svg": 'width="4000" height="10"',
}
for name, attrs in canvases.items():
    (INPUTS / name).write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" {attrs}><rect x="1" y="1" width="6" height="4" fill="#c03"/>'
        '<circle cx="5" cy="5" r="3" fill="#2a7" fill-opacity="0.5"/></svg>\n', encoding="utf-8")
# From tests/test_svg_rasterizer_crisp_edges_unit.py.
crisp = {
    "crisp_two_colors.svg": '<rect x="0" y="0" width="100" height="100" fill="#ff0000"/>'
                            '<polygon points="10,10 90,30 70,90 20,70" fill="#0000ff"/>',
    "crisp_thin_lines.svg": '<path d="M10 15 L90 27" fill="none" stroke="#f00" stroke-width="0.8"/>'
                            '<path d="M10 70 C30 30 70 95 90 60" fill="none" stroke="#00f" stroke-width="0.8"/>',
    "crisp_padding.svg": '<rect x="20" y="25" width="60" height="50" fill="#fe0000"/>'
                         '<path d="M30 35 L65 40 L45 60 Z" fill="#00f" fill-opacity="0.5"/>',
}
for name, body in crisp.items():
    (INPUTS / name).write_text(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">{body}</svg>\n', encoding="utf-8")
(INPUTS / "bad_xml.svg").write_text("<svg", encoding="utf-8")

ratio_files = [f"rasterpipe/svg_raster/inputs/{n}" for n in [*canvases, "bad_xml.svg"]] + \
    [f"common/svg/{n}" for n in ["basic_shapes.svg", "nested_viewbox.svg", "empty.svg"]]
ratio_cases = [[rel, sr._svg_canvas_height_width_ratio(str(FIXTURES / rel))] for rel in ratio_files]

common = sorted(p.name for p in (FIXTURES / "common" / "svg").iterdir())
COVER = {"pixels_per_mm": 2.0, "crop_to_content": False, "_min_quality_px": 1, "_max_longest_px": 512,
         "_cache_result": False}
calls: list[tuple[str, float, dict[str, Any]]] = []
for name in common:
    calls.append((f"common/svg/{name}", 12.0, {"pixels_per_mm": 10.0}))
for name in ["basic_shapes.svg", "gradient.svg", "holes.svg", "strokes.svg"]:
    rel = f"common/svg/{name}"
    calls += [(rel, 60.0, {}), (rel, 7.3, {"pixels_per_mm": 20.0}), (rel, 30.0, {"crop_to_content": False}),
              (rel, 60.0, COVER), (rel, 25.0, {"pixels_per_mm": 3.7, "_max_total_pixels": 5000})]
for name in canvases:
    rel = f"rasterpipe/svg_raster/inputs/{name}"
    calls += [(rel, 20.0, COVER), (rel, 20.0, {"_max_total_pixels": 20000, "_min_quality_px": 300})]
calls += [("rasterpipe/svg_raster/inputs/wide.svg", 400.0, {"_max_longest_px": 1}),
          ("rasterpipe/svg_raster/inputs/tall.svg", 1.0, {"_max_total_pixels": 1}),
          ("common/svg/basic_shapes.svg", 0.01, {"_min_quality_px": 0})]
for name in crisp:
    rel = f"rasterpipe/svg_raster/inputs/{name}"
    calls += [(rel, 20.0, {"pixels_per_mm": 10.0, "anti_alias": anti_alias, **options}) for anti_alias in (True, False)
              for options in ({}, {"_min_quality_px": 1}, {"crop_to_content": False, "_min_quality_px": 1})]
for name in common:
    calls.append((f"common/svg/{name}", 12.0, {"pixels_per_mm": 10.0, "anti_alias": False}))
for name in ("wide.svg", "tall.svg", "vb_only.svg"):
    calls += [(f"rasterpipe/svg_raster/inputs/{name}", 20.0, {**COVER, "_max_total_pixels": pixels, "_strict_target_budget": True})
              for pixels in (100, 20000)]

raster_cases = []
for rel, width, kwargs in calls:
    sr._SVG_RASTER_CACHE.clear()
    case: dict[str, Any] = {"file": rel, "target_width_mm": width, "kwargs": kwargs}
    try:
        case["result"] = ref(sr.rasterize_svg(str(FIXTURES / rel), width, **kwargs))
    except Exception as e:  # noqa: BLE001 - recorded
        case["error"] = {"type": type(e).__name__, "message": str(e).replace(str(FIXTURES), "<fixtures>")}
    raster_cases.append(case)

save_json(OUT / "cases.json", {"lengths": length_cases, "ratios": ratio_cases, "rasters": raster_cases})
save_npz(OUT / "arrays.npz", **arrays)
write_manifest(OUT, source="Upstream e31d78c8 results (resvg-py 0.5.0); inputs/ are synthetic",
               license="AGPL-3.0-only")
