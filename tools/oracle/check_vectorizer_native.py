"""Compares the native build of our sources (build.sh native) with the wheel, in the sandbox.

Both use this computer's compiler defaults (for example fused multiply-adds), but our build has no TBB,
KleidiCV, Carotene or OpenBLAS. Cases that differ here differ because of the OpenCV build, not because of
WebAssembly. The library runs in a separate process from the wheel: both contain OpenCV.

Usage: run.sh python check_vectorizer_native.py [core] [large group or case]...
"""
from __future__ import annotations

import gzip
import hashlib
import json
import subprocess
import sys

from oracle_common import DATA, FIXTURES, LOCAL, ROOT

# The parameters in the order of ReadConfig in native/wasm/vectorizer/binding.cpp
DEFAULTS = dict(
    num_colors=0, smoothness=0.5, detail_level=-1, svg_enable_stroke=True, svg_stroke_width=0.5,
    thin_line_max_radius=2.5, enable_coverage_fix=True, min_coverage_ratio=0.998, smoothing_spatial=15,
    smoothing_color=25, max_working_pixels=3000000, slic_region_size=20, edge_sensitivity=0.8,
    refine_passes=6, enable_antialias_detect=False, aa_tolerance=10, curve_fit_error=0.8,
    contour_simplify=0.45, merge_segment_tolerance=0.05, min_region_area=50, max_merge_color_dist=200,
    min_contour_area=10, min_hole_area=4)


def worker() -> None:
    import ctypes
    import numpy as np

    lib = ctypes.CDLL(str(ROOT / "build/native/vectorizer/libvectorizer.dylib"))
    pointer = ctypes.c_void_p
    lib.nv_error.restype = ctypes.c_char_p
    lib.nv_create.argtypes = [ctypes.c_int] * 4 + [pointer]
    lib.nv_put_rows.argtypes = [pointer, pointer, ctypes.c_int, ctypes.c_int]
    lib.nv_run.argtypes = [pointer, pointer]
    lib.nv_svg.argtypes = lib.nv_svg_size.argtypes = [pointer]
    lib.nv_svg.restype, lib.nv_svg_size.restype = pointer, ctypes.c_size_t

    job = json.loads(sys.stdin.read())
    data = np.load(job["file"])
    image = np.ascontiguousarray(data[job["key"]] if job["key"] else data)
    assert image.dtype == np.uint8
    height, width = image.shape[:2]
    handle = pointer()
    channels = 1 if image.ndim == 2 else image.shape[2]
    assert lib.nv_create(width, height, channels, 0, ctypes.byref(handle)) == 0, lib.nv_error()
    assert lib.nv_put_rows(handle, image.ctypes.data, 0, height) == 0, lib.nv_error()
    params = np.array([float({**DEFAULTS, **job["params"]}[k]) for k in DEFAULTS])
    assert lib.nv_run(handle, params.ctypes.data) == 0, lib.nv_error()
    svg = ctypes.string_at(lib.nv_svg(handle), lib.nv_svg_size(handle))
    (DATA / "native.txt").write_text(hashlib.sha256(svg).hexdigest())


if __name__ == "__main__" and "--worker" in sys.argv:
    worker()
    raise SystemExit


def main() -> None:
    wanted = sys.argv[1:] or ["core"]
    jobs = []
    if "core" in wanted:
        data = json.loads(gzip.decompress((FIXTURES / "vectorizer/cases.json.gz").read_bytes()))
        for case in data["cases"]:
            svg = data["svgs"][case["expected"]["svg"]]
            jobs.append((case["name"], str(FIXTURES / "vectorizer/images.npz"), case["image"], case["params"],
                         hashlib.sha256(svg.encode()).hexdigest()))
    for case in json.loads((FIXTURES / "vectorizer-large/cases.json").read_text()):
        if case["group"] in wanted or case["name"] in wanted:
            jobs.append((case["name"], str(LOCAL / "vectorizer-large" / f"{case['image']}.npy"), None,
                         case["params"], case["svg_sha256"]))
    different = []
    for name, file, key, params, expected in jobs:
        subprocess.run([sys.executable, __file__, "--worker"], check=True, text=True,
                       input=json.dumps({"file": file, "key": key, "params": params}))
        if (DATA / "native.txt").read_text() != expected:
            different.append(name)
    print(f"RESULT identical to the wheel: {len(jobs) - len(different)} of {len(jobs)}; different: {different}")


if __name__ == "__main__":
    main()
