# SPDX-License-Identifier: AGPL-3.0-only
"""Collects the SVG documents that upstream's own tests pass to VectorProcessor._parse_svg.

    tools/oracle/run.sh python tools/oracle/collect_legacysvg_inputs.py

This runs the tests below (so it also checks their assertions) and writes every different input to
tests/fixtures/legacysvg/inputs/upstream_tests.json.gz. Tests that mention text elements are not run.
"""
from __future__ import annotations

import base64
import gzip
import inspect
import json
import os
import sys

import pytest
from oracle_common import FIXTURES

import core.vector_engine as ve

TESTS = [
    "test_svg_viewport_dimensions_unit", "test_svg_short_arc_geometry_unit", "test_vector_engine_fixes_unit",
    "test_vector_engine_unit", "test_vector_engine_part2_5_unit", "test_vector_input_validation_unit",
    "test_vector_native_svg_selection_unit", "test_native_svg_fallback_properties",
    "test_model_surface_artwork_unit", "test_native_svg_differential_unit",
    "test_vector_analyze_hotspots_profile_unit",
]
TEXT = ("<text", "<tspan", "<svg:text")

inputs: dict[tuple, str] = {}
current = ""
original = ve.VectorProcessor._parse_svg


def recorded(self, svg_path, target_width_mm):
    try:
        with open(svg_path, "rb") as handle:
            data = handle.read()
    except OSError:
        data = None
    if data is not None:
        if any(tag.encode() in data for tag in TEXT):
            os._exit(3)
        key = (data, float(target_width_mm), getattr(self, "_parse_expand_stroke_to_fill", True),
               getattr(self, "_parse_single_subpath_fast_path", True),
               getattr(self, "_parse_direct_top_level_paths_fast_path", True),
               getattr(self, "gradient_color_bands", None), self.sampling_precision)
        inputs.setdefault(key, current)
    return original(self, svg_path, target_width_mm)


ve.VectorProcessor._parse_svg = recorded


class Plugin:
    skipped: list[str] = []

    def pytest_collection_modifyitems(self, items):
        kept = []
        for item in items:
            text = inspect.getsource(item.function) + item.nodeid
            if hasattr(item, "callspec"):
                text += repr(item.callspec.params)
            (self.skipped if any(tag in text for tag in TEXT) else kept).append(
                item.nodeid if any(tag in text for tag in TEXT) else item)
        items[:] = kept

    def pytest_runtest_setup(self, item):
        global current
        current = item.nodeid.split("/")[-1]


plugin = Plugin()
code = pytest.main(["-q", "--no-header", "-p", "no:cacheprovider", "--tb=short",
                    f"--basetemp={os.environ['TMPDIR']}/pytest", *[f"tests/{name}.py" for name in TESTS]], plugins=[plugin])
print("not run because of text elements:", plugin.skipped)
if code:
    sys.exit(int(code))
records = [
    {"test": test, "svg": base64.b64encode(key[0]).decode(), "width": key[1], "expand": key[2], "single": key[3],
     "direct": key[4], "bands": key[5], "precision": key[6]}
    for key, test in inputs.items()
]
out = FIXTURES / "legacysvg" / "inputs" / "upstream_tests.json.gz"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_bytes(gzip.compress(json.dumps(records, indent=1).encode(), mtime=0))
print(len(records), "inputs")
