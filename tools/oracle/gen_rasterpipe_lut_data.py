# SPDX-License-Identifier: AGPL-3.0-only
"""The LUT data of the raster cases in gen_raster.py, as LuminaImageProcessor loads it in S02.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_lut_data.py

Loading LUT files is another port (lutcore). This saves what upstream ec3df716 loaded, so that the rest of
the image processing can be compared with the saved steps in tests/fixtures/raster. The processor is
created with the same arguments as in S02, after S01, from the same parameters as gen_raster.py.
Writes tests/fixtures/rasterpipe/lut_data/: cases.json and arrays.npz.
"""
from __future__ import annotations

import os
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

import core.converter as converter
from config import SVG_PIXELS_PER_MM_DEFAULT
from core.image_processing import LuminaImageProcessor
from core.pipeline import s01_input_validation
from core.pipeline.processing_ops.lut_loader import clear_lut_runtime_cache
from gen_raster import CASES, GENERATE
from raster_capture import _context

OUT = FIXTURES / "rasterpipe" / "lut_data"
arrays: dict[str, np.ndarray] = {}


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    key = array_digest(a)[:16]
    arrays.setdefault(key, np.array(a))
    return {"array": key, "dtype": a.dtype.name}


def main() -> None:
    os.chdir(FIXTURES)
    cases = {}
    for name, spec in CASES.items():
        if spec["local"]:
            continue
        deterministic()
        clear_lut_runtime_cache()
        ctx = s01_input_validation.run(
            _context(converter.convert_image_to_3d, {**GENERATE, **spec["shared"], **spec["generate"]}))
        assert not ctx.get("error"), ctx.get("error")
        processor = LuminaImageProcessor(
            ctx["actual_lut_path"], ctx["color_mode"],
            hue_weight=ctx.get("hue_weight", 0.0), chroma_gate=ctx.get("chroma_gate", 15.0),
            color_layers=ctx.get("color_layers"), layer_height_mm=ctx.get("layer_height_mm"),
            model_enable=ctx.get("model_enable", False), model_only=ctx.get("model_only", False),
            model_threshold=ctx.get("model_threshold"), model_margin=ctx.get("model_margin"),
            use_lut_constrained=ctx.get("use_lut_constrained", False),
            auto_dynamic_range=ctx.get("auto_dynamic_range", False),
            svg_pixels_per_mm=ctx.get("svg_pixels_per_mm", SVG_PIXELS_PER_MM_DEFAULT),
        )
        cases[name] = {
            "lut_rgb": ref(processor.lut_rgb), "lut_lab": ref(processor.lut_lab),
            "ref_stacks": ref(processor.ref_stacks), "layer_count": processor.layer_count,
            "kdtree": processor.kdtree is not None and type(processor.kdtree).__name__,
            "predictive_runtime": processor.predictive_runtime is not None,
            "hue_matcher": processor.hue_matcher is not None,
            "hue_weight": processor.hue_weight, "chroma_gate": processor.chroma_gate,
            "source_kind": processor.source_kind, "native_reference_source": processor.native_reference_source,
            "predictive_modes": list(processor.predictive_modes), "supported_modes": processor.supported_modes,
            "requested_color_layers": processor.requested_color_layers,
            "requested_layer_height_mm": processor.requested_layer_height_mm,
            "predictive_warnings": list(processor.predictive_warnings),
            "predictive_threshold": processor.predictive_threshold,
            "predictive_margin": processor.predictive_margin,
            "use_lut_constrained": processor.use_lut_constrained,
            "auto_dynamic_range": processor.auto_dynamic_range,
            "svg_pixels_per_mm": processor.svg_pixels_per_mm,
            "last_match_info": processor.last_match_info,
            "process_image": {
                "image_path": ctx["image_path"], "target_width_mm": ctx["target_width_mm"],
                "modeling_mode": ctx["modeling_mode"].value, "quantize_colors": ctx.get("quantize_colors", 32),
                "blur_kernel": ctx.get("blur_kernel", 0), "smooth_sigma": ctx.get("smooth_sigma", 10),
                "enable_cleanup": ctx.get("enable_cleanup", True),
            },
        }
        print(name, len(processor.lut_rgb), processor.lut_rgb.dtype, processor.ref_stacks.dtype,
              processor.source_kind, "predictive" if processor.predictive_runtime is not None else "",
              "hue" if processor.hue_matcher is not None else "")
    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", cases)
    write_manifest(OUT, source="Upstream ec3df716 LUT data for the raster cases of gen_raster.py",
                   license="AGPL-3.0-only")
    print(len(cases), "cases,", (OUT / "arrays.npz").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
