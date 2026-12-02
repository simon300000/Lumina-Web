# SPDX-License-Identifier: AGPL-3.0-only
"""Runs the installed lumina-svg-core wheel on cases.json.gz files and saves the full results.

    python svg_core_reference.py OUT_DIR [NAME=]CASES.json.gz ...

Needs only NumPy and the wheel, so the same script runs in the arm64 and x86_64 environments.
Writes OUT_DIR/NAME (default <platform>.json.gz). Every array is stored in full and in order.
"""
import base64
import gzip
import json
import math
import os
import platform
import resource
import signal
import sys
import time
from pathlib import Path

import lumina_svg_core as core
import numpy as np
from lumina_svg_core import _lumina_svg_compensation as compensation

COLLECTION = (
    "coordinates", "ring_offsets", "polygon_offsets", "geometry_offsets", "hole_parent", "rgba",
    "rgba_f64", "draw_indices", "source_indices", "source_kinds", "contributor_offsets",
    "contributor_draw_indices", "contributor_source_indices", "contributor_source_kinds",
    "contributor_weights")
FRAGMENTS = ("reason_ids", "rgba", "rgba_f64", "draw_indices", "source_indices", "source_kinds",
             "subpath_indices")
SCALARS = ("status", "reason_code", "schema_version", "image_vectorizer_origin", "scale_factor",
           "grid_to_source_unit", "max_flattening_error_mm", "max_quantization_error_mm",
           "input_paint_count")


def clean(value):
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    return value


def flat(array):
    return [clean(v) for v in np.asarray(array).ravel().tolist()]


def analyze(case):
    svg = case["svg"].encode() if "svg" in case else base64.b64decode(case["svg_b64"])
    r = core.analyze_svg_svg(svg, float(case["width"]), float(case["tolerance"]), case["strokes"])
    out = {name: clean(getattr(r, name)) for name in SCALARS}
    out["bbox"], out["viewport_bounds"] = flat(r.bbox), flat(r.viewport_bounds)
    for name in ("raw", "visible", "silhouette"):
        c = getattr(r, name)
        out[name] = {k: flat(getattr(c, k)) for k in COLLECTION}
        out[name]["counts"] = [c.geometry_count, c.component_count, c.hole_count]
    f = r.unprintable_fragments
    out["fragments"] = {k: flat(getattr(f, k)) for k in FRAGMENTS}
    out["fragments"]["count"] = f.count
    out["fragments"]["reason_codes"] = list(f.reason_codes)
    return out


def points(ring):
    return np.array([float(v) for v in ring], dtype=np.float64).reshape(-1, 2)


def polygons(parts):
    return [[flat(shell), *map(flat, holes)] for shell, holes in parts]


def region(case):
    value = [[points(ring) for ring in rings] for rings in case["regions"]]
    if case["op"] == "project":
        return [polygons(p) for p in core.project_regions_to_grid(value, float(case["units"]))]
    return [polygons(p) for p in core.canonicalize_grid_regions(value)]


def find(case):
    found, coverage = compensation.find_holes_mm(
        [points(r) for r in case["rings"]], float(case["area"]), float(case["width"]))
    return [polygons(found), polygons(coverage)]


def run(function, case):
    started = time.perf_counter()
    try:
        return {"result": function(case)}
    except Exception as error:
        return {"error": type(error).__name__, "message": str(error)}
    finally:
        seconds = time.perf_counter() - started
        if seconds > 1:  # includes the conversion to lists
            print(f"{seconds:8.2f} s {case['id']}", file=sys.stderr, flush=True)


def isolated(function, case):
    """Runs a case that may crash. "crash" holds the signal; 14 means no result after 10 minutes."""
    read, write = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(read)
        signal.alarm(600)
        with os.fdopen(write, "wb") as stream:
            stream.write(json.dumps(run(function, case)).encode())
        os._exit(0)
    os.close(write)
    with os.fdopen(read, "rb") as stream:
        data = stream.read()
    _, status = os.waitpid(pid, 0)
    return json.loads(data) if status == 0 else {"crash": os.WTERMSIG(status)}


def main():
    info = np.finfo(np.longdouble)
    meta = {
        "platform": platform.platform(), "machine": platform.machine(),
        "python": platform.python_version(), "numpy": np.__version__, "svg_core": core.__version__,
        "source_revision": core.__source_revision__, "source_dirty": core.__source_dirty__,
        "long_double_mantissa_bits": int(info.nmant) + 1,
    }
    out_dir = Path(sys.argv[1])
    for arg in sys.argv[2:]:
        name, _, path = arg.rpartition("=")
        cases = json.loads(gzip.decompress(Path(path).read_bytes()))
        out = {"meta": meta}
        for kind, function in (("analyze", analyze), ("regions", region), ("holes", find)):
            out[kind] = {
                c["id"]: (isolated if c.get("isolate") else run)(function, c) for c in cases[kind]}
        assert all(len(out[k]) == len(cases[k]) for k in ("analyze", "regions", "holes"))
        raw = json.dumps(out, separators=(",", ":"), allow_nan=False).encode()
        target = out_dir / (name or f"{sys.platform}-{platform.machine()}.json.gz")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(gzip.compress(raw, 9, mtime=0))
        print(target, len(raw), target.stat().st_size, "max RSS", resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)


main()
