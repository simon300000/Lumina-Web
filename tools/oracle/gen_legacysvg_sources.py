# SPDX-License-Identifier: AGPL-3.0-only
"""Records why complete flows of the legacy SVG parser differ: the results of math functions and GEOS buffers.

    tools/oracle/run.sh python tools/oracle/gen_legacysvg_sources.py build/legacysvg/run2.json

The argument is a report of web/test/core/legacy_svg.test.ts. This runs the failed cases of the report again, and
saves every result of sin, cos, tan, asin, acos, atan and atan2 (math and NumPy) and of each buffer in
tests/local-data/legacysvg (not in Git). web/test/core/legacy_svg_sources.test.ts runs the same cases in the port
with these results. This is only an analysis: it decides nothing, and its result is not a test result.
"""
from __future__ import annotations

import base64
import gzip
import json
import math
import sys
import types
import warnings
from pathlib import Path

import numpy as np
import shapely
from oracle_common import DATA, FIXTURES, LOCAL, ROOT, deterministic, save_npz
from svgelements import svgelements as S

from core import geos_buffer_fast as fast
from core import svg_arc_geometry
from core import vector_engine as ve
from core.native_svg_adapter import NativeSvgFallback
from geos_common import Pool

warnings.simplefilter("ignore")
deterministic()
report = json.loads((ROOT / sys.argv[1]).read_text())
failed = {f.split(" {")[0] for label in ("documents", "upstream inputs", "random") for f in report[label]["failures"]}
OUT = LOCAL / "legacysvg"
pool = Pool()
functions: dict[str, dict[float, float]] = {}
buffers: list = []


def recorded(name, function):
    def call(*args):
        out = function(*args)
        functions.setdefault(name, {})[" ".join(float(a).hex() for a in args)] = float(out).hex()
        return out
    return call


def recorded_numpy(name, function):
    def call(values, *args, **kwargs):
        out = function(values, *args, **kwargs)
        for x, y in zip(np.atleast_1d(values).tolist(), np.atleast_1d(out).tolist()):
            functions.setdefault(name, {})[float(x).hex()] = float(y).hex()
        return out
    return call


NAMES = ("sin", "cos", "tan", "asin", "acos", "atan", "atan2")
for function_name in NAMES:
    if hasattr(S, function_name):
        setattr(S, function_name, recorded(function_name, getattr(math, function_name)))
replaced = types.SimpleNamespace(**{**vars(math), **{name: recorded(name, getattr(math, name)) for name in NAMES}})
svg_arc_geometry.math = replaced
ve.math = replaced
for function_name in ("sin", "cos", "tan"):
    setattr(np, function_name, recorded_numpy("numpy" + function_name.title(), getattr(np, function_name)))

stock_buffer = shapely.buffer
CAPS = {"round": 1, "flat": 2, "square": 3}
JOINS = {"round": 1, "mitre": 2, "bevel": 3}


def buffer(geometry, distance, quad_segs=8, cap_style="round", join_style="round", mitre_limit=5.0, single_sided=False, **kwargs):
    out = stock_buffer(geometry, distance, quad_segs=quad_segs, cap_style=cap_style, join_style=join_style,
                       mitre_limit=mitre_limit, single_sided=single_sided, **kwargs)
    parameters = [float(distance), int(quad_segs), CAPS.get(cap_style, cap_style), JOINS.get(join_style, join_style), float(mitre_limit)]
    for source, result in zip(np.atleast_1d(np.asarray(geometry, dtype=object)), np.atleast_1d(np.asarray(out, dtype=object))):
        buffers.append([pool.add(source), parameters, pool.add(result)])
    return out


shapely.buffer = ve.shapely_buffer = fast.shapely_buffer = buffer
ve.native_svg_adapter.analyze_native_svg = lambda *_args, **_kwargs: NativeSvgFallback(reason_code="test", native_version="test")


def load(name):
    return json.loads(gzip.decompress((FIXTURES / "legacysvg" / f"{name}.json.gz").read_bytes()))


data = load("documents")
source = DATA / "source.svg"
done = []
for item in [*data["documents"], *data["upstream"], *load("random")]:
    if item["name"] not in failed:
        continue
    done.append(item["name"])
    for run in item["runs"]:
        options = run["options"]
        source.write_bytes(base64.b64decode(item["svg"]["b"]))
        ve._VECTOR_PARSE_CLIP_CACHE.clear()
        processor = ve.VectorProcessor.__new__(ve.VectorProcessor)
        processor._init_runtime_defaults()
        processor.sampling_precision = options.get("precision", 0.02)
        processor.expand_stroke_to_fill = options["expand"]
        for key, name in (("bands", "gradient_color_bands"), ("single", "_parse_single_subpath_fast_path"),
                          ("direct", "_parse_direct_top_level_paths_fast_path")):
            if key in options:
                setattr(processor, name, options[key])
        try:
            processor.analyze_svg(str(source), options["width"])
        except Exception:  # noqa: BLE001 - also after the cache entry, when color matching starts
            pass
OUT.mkdir(parents=True, exist_ok=True)
(OUT / "sources.json.gz").write_bytes(gzip.compress(json.dumps({"names": done, "functions": functions, "buffers": buffers}).encode(), mtime=0))
save_npz(OUT / "sources.npz", **pool.arrays("g"))
print(len(done), "documents", {k: len(v) for k, v in functions.items()}, len(buffers), "buffers")
