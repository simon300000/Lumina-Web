# SPDX-License-Identifier: AGPL-3.0-only
"""Desktop results of lumina_svg_core.record_paint_commands_svg: tests/fixtures/svg_core/recorder.json.gz.

    tools/oracle/run.sh python tools/oracle/gen_svg_recorder.py

The inputs are the SVG files of tests/fixtures/svg_core/cases.json.gz, each one once. The keys are those of
RecorderResult and PaintCommand in web/src/wasm/svg_core.ts. Files are also recorded by path, which must give
the same result.
"""
import base64
import gzip
import json
import math

import lumina_svg_core as core

from oracle_common import DATA, FIXTURES, deterministic

deterministic()
OUT = FIXTURES / "svg_core"
SCALARS = (
    "has_partial_alpha", "paint_opacity", "non_scaling_stroke", "group_opacity", "source_index",
    "relative_path_operation_count", "transform_operation_count", "path_input_precision_error",
    "path_input_precision_error_x", "path_input_precision_error_y", "path_lowering_precision_error",
    "path_coordinates_exact", "transform_coordinates_exact", "source_fill_area_upper_bound",
    "source_has_lowered_curve", "stroke_direction_input_ambiguous",
    "isolated_stroke_direction_input_ambiguous", "transform_linear_precision_error",
    "transform_translation_precision_error", "source_kind",
)


def camel(name):
    first, *rest = name.split("_")
    return first + "".join(word.capitalize() for word in rest)


def clean(value):
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    return [clean(v) for v in value] if isinstance(value, (list, tuple, bytes)) else value


def command(c):
    s = c.stroke
    return {
        "kind": c.kind, "matrix": clean(c.matrix), "rgba": list(c.rgba), "fillRule": c.fill_rule,
        "pathVerbs": list(c.path_verbs), "pathPoints": clean([v for p in c.path_points for v in p]),
        "stroke": {"width": clean(s.width), "miterLimit": clean(s.miter_limit), "dashOffset": clean(s.dash_offset),
                   "lineCap": s.line_cap, "lineJoin": s.line_join, "dashArray": clean(s.dash_array)},
        "sourceSubpathAreaPotential": [int(v) for v in c.source_subpath_area_potential],
        **{camel(name): clean(getattr(c, name)) for name in SCALARS},
    }


def record(r):
    return {
        "status": r.status, "reasonCode": r.reason_code, "schemaVersion": r.schema_version,
        "bounds": clean(r.bounds), "viewport": clean(r.viewport),
        "imageVectorizerOrigin": r.image_vectorizer_origin, "hasNonScalingStroke": r.has_non_scaling_stroke,
        "commands": [command(c) for c in r.commands],
    }


cases = json.loads(gzip.decompress((OUT / "cases.json.gz").read_bytes()))["analyze"]
results = {}
for case in cases:
    if case.get("isolate"):
        continue
    svg = case["svg"].encode() if "svg" in case else base64.b64decode(case["svg_b64"])
    key = base64.b64encode(svg).decode()
    if key in results:
        continue
    results[key] = {"id": case["id"], "expected": record(core.record_paint_commands_svg(svg))}
    path = DATA / "recorder.svg"
    path.write_bytes(svg)
    assert record(core.record_paint_commands(str(path))) == results[key]["expected"], case["id"]
body = json.dumps({"svg_core": core.__version__, "cases": list(results.values())}, separators=(",", ":"), allow_nan=False)
(OUT / "recorder.json.gz").write_bytes(gzip.compress(body.encode(), 9, mtime=0))
print(len(results), "files,", sum(len(r["expected"]["commands"]) for r in results.values()), "commands,", len(body), "characters")
