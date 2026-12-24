# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for VectorProcessor.analyze_svg (core/vector_engine.py), block A of the vector port.

    tools/oracle/run.sh python tools/oracle/gen_vector_analysis.py

Writes tests/fixtures/vector_analysis/{cases.json,manifest.json}. Generated once (agent-brief-priority.md).

Inputs: a few SVG files that are already in the repository, the synthetic 4-colour RYBW LUT
tests/fixtures/common/luts/rybw4.npy, and the API defaults of /preview and /generate: colour mode
"4-Color (RYBW)", target width 60 mm, material_source "lut", hue_weight 0, no hole compensation, no
colour replacements. The processor is built as core/pipeline/vector_branch.py:_build_vector_processor
builds it for a LUT.

Each case records every field of the VectorAnalysis except the times in stage_timings, the parse warnings,
and which parser made the geometry (native svg-core, or the legacy parser after a fallback). Values are
encoded by enc(): geometries as {"wkb": hex} (shapely.to_wkb, hex, with SRID), dicts as {"dict": [[key,
value], ...]} so that int and str keys and their order are kept, tuples as {"tuple": [...]}, NaN and
infinities as strings. No path is written: the SVG is named relative to the repository.
"""
from __future__ import annotations

import dataclasses
import math
import os
from pathlib import Path

import numpy as np

setattr(np, "asscalar", lambda a: a.item())  # the same patch upstream applies

import shapely  # noqa: E402
from shapely.geometry.base import BaseGeometry  # noqa: E402

from oracle_common import FIXTURES, ROOT, UPSTREAM, deterministic, save_json, write_manifest  # noqa: E402

from core.vector_engine import VectorProcessor  # noqa: E402

OUT = FIXTURES / "vector_analysis"
LUT = FIXTURES / "common" / "luts" / "rybw4.npy"
COLOR_MODE = "4-Color (RYBW)"
TARGET_WIDTH_MM = 60.0
# The agreed examples, then candidates for the legacy parser (whichever svg-core does not support).
CASES = [
    ("common/basic_shapes", FIXTURES / "common" / "svg" / "basic_shapes.svg"),
    ("common/holes", FIXTURES / "common" / "svg" / "holes.svg"),
    ("common/occlusion", FIXTURES / "common" / "svg" / "occlusion.svg"),
    ("common/touching", FIXTURES / "common" / "svg" / "touching.svg"),
    ("upstream/simple_rect", UPSTREAM / "tests" / "fixtures" / "svg_vector" / "simple_rect.svg"),
    ("common/gradient", FIXTURES / "common" / "svg" / "gradient.svg"),
    ("common/mask_pattern", FIXTURES / "common" / "svg" / "mask_pattern.svg"),
    ("common/strokes", FIXTURES / "common" / "svg" / "strokes.svg"),
]
TIMING_SUFFIXES = ("_s", "_ms", "_seconds", "_bytes")


# Results that upstream keeps for the next export of the same preview. The Web does not have them.
CACHE_FIELDS = ("structure_cache", "structure_cache_source")


def analysis_fields(analysis):
    return [field for field in dataclasses.fields(analysis) if field.name not in CACHE_FIELDS]


def enc(value):
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, (int, np.integer)):
        return int(value)
    if isinstance(value, (float, np.floating)):
        value = float(value)
        if math.isnan(value):
            return "nan"
        if math.isinf(value):
            return "inf" if value > 0 else "-inf"
        return value
    if isinstance(value, BaseGeometry):
        return {"wkb": shapely.to_wkb(value, hex=True, include_srid=True), "precision": float(shapely.get_precision(value))}
    if isinstance(value, np.ndarray):
        return {"ndarray": value.dtype.str, "shape": list(value.shape), "data": [enc(v) for v in value.ravel().tolist()]}
    if isinstance(value, tuple):
        return {"tuple": [enc(v) for v in value]}
    if isinstance(value, list):
        return [enc(v) for v in value]
    if isinstance(value, dict):
        return {"dict": [[enc(k), enc(v)] for k, v in value.items()]}
    if dataclasses.is_dataclass(value):
        return {"dataclass": type(value).__name__,
                "fields": [[f.name, enc(getattr(value, f.name))] for f in dataclasses.fields(value)]}
    return {"object": type(value).__name__}


# Values of the runtime, not of the SVG. The path of the native extension is local, so it is replaced.
RUNTIME_KEYS = ("native_extension_path",)


def non_timing(stage_timings: dict) -> dict:
    return {k: (f"<{k}>" if k in RUNTIME_KEYS else v) for k, v in stage_timings.items()
            if not str(k).endswith(TIMING_SUFFIXES)}


def run_case(name: str, path: Path) -> dict:
    deterministic()
    processor = VectorProcessor(str(LUT), COLOR_MODE)
    processor.layer_height_mm = 0.08  # _resolve_vector_layer_height_mm without a request value
    analysis = processor.analyze_svg(svg_path=str(path), target_width_mm=TARGET_WIDTH_MM, color_replacements=None)
    fields = {}
    for field in analysis_fields(analysis):
        value = getattr(analysis, field.name)
        if field.name == "stage_timings":
            value = non_timing(value)
        fields[field.name] = enc(value)
    return {
        "name": name,
        "parse_warnings": list(getattr(processor, "parse_warnings", [])),
        "color_mode_after": processor.color_mode,
        "analysis": fields,
    }


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = []
    for name, path in CASES:
        try:
            cases.append(run_case(name, path))
        except Exception as exc:  # recorded: an error is also a result
            cases.append({"name": name, "error": [type(exc).__name__, str(exc)]})
        print(name, {k: v for k, v in cases[-1].get("analysis", {}).get("stage_timings", {}).items()}, cases[-1].get("error"), flush=True)
    data = {
        "inputs": {"lut": str(LUT.relative_to(ROOT)), "color_mode": COLOR_MODE, "target_width_mm": TARGET_WIDTH_MM,
                   "layer_height_mm": 0.08},
        "cases": cases,
    }
    save_json(OUT / "cases.json", data)
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG files of tests/fixtures/common/svg and upstream tests/fixtures/svg_vector; "
                   "LUT tests/fixtures/common/luts/rybw4.npy (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
