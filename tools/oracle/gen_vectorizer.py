"""Desktop results of neroued_vectorizer 0.2.0 for tests/fixtures/vectorizer.

Every reference runs in a new process, like the macOS desktop worker (one task per child), so
k-means starts from OpenCV's initial RNG state. Variants show how far the desktop
program is from itself: Windows and Linux keep a worker for 20 tasks, so k-means can start from a
later RNG state. ``variants`` has a later run of the same image in one process, if it differs.

Options:
  --repeat  instead run every image with the default parameters, 5 times each with the default, 1, 2,
            8 and 18 OpenCV threads, and show whether the results stay the same (nothing is written).
            This only compares results. gen_vectorizer_large.py --measure shows which threads worked.
"""
from __future__ import annotations

import gzip
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

OUT_NAME = "vectorizer"


def wheel_opencv():
    """The OpenCV core library that the wheel uses, for cv::setNumThreads. Only for measurements.

    Checks with dyld that exactly one libopencv_core is loaded, that _core loaded it before ctypes did,
    and that the function ctypes finds is inside that image.
    """
    import ctypes
    import os
    import neroued_vectorizer as nv

    libc = ctypes.CDLL(None)
    libc._dyld_get_image_name.restype = ctypes.c_char_p
    libc._dyld_get_image_header.restype = ctypes.c_void_p

    def loaded() -> list[tuple[str, int]]:
        images = ((libc._dyld_get_image_name(i), libc._dyld_get_image_header(i))
                  for i in range(libc._dyld_image_count()))
        return [(os.path.realpath(name.decode()), base) for name, base in images
                if name and b"libopencv_core" in name]

    path = os.path.realpath(Path(nv.__file__).parent / ".dylibs" / "libopencv_core.4.13.0.dylib")
    before = loaded()
    core = ctypes.CDLL(path)
    assert len(before) == 1 and before[0][0] == path and loaded() == before, (before, loaded())

    class DlInfo(ctypes.Structure):
        _fields_ = [("name", ctypes.c_char_p), ("base", ctypes.c_void_p),
                    ("symbol", ctypes.c_char_p), ("address", ctypes.c_void_p)]

    info = DlInfo()
    function = ctypes.cast(core._ZN2cv13setNumThreadsEi, ctypes.c_void_p)
    assert libc.dladdr(function, ctypes.byref(info)) and info.base == before[0][1]
    return core


def set_threads(threads: int | None) -> int:
    """Sets the thread count of the wheel's OpenCV and returns the count it reports.

    The wheel does not read OPENCV_FOR_THREADS_NUM: OpenCV only uses it after setNumThreads(-1). The
    reported count is only a setting. gen_vectorizer_large.py measures what the threads really do.
    """
    core = wheel_opencv()
    if threads is not None:
        core._ZN2cv13setNumThreadsEi(threads)
    actual = core._ZN2cv13getNumThreadsEv()
    assert threads is None or actual == threads, (threads, actual)
    return actual


def worker() -> None:
    """Child process: read a job from stdin, write the results of the requested runs."""
    import numpy as np
    import neroued_vectorizer as nv

    job = json.loads(sys.stdin.read())
    set_threads(job["threads"])
    image = np.load(job["image"]) if job["image"].endswith(".npy") else job["image"]
    config = nv.VectorizerConfig()
    for key, value in job["params"].items():
        assert hasattr(config, key), key
        setattr(config, key, value)
    results = {}
    for run in range(1, max(job["runs"]) + 1):
        r = nv.vectorize(image, config)
        if run in job["runs"]:
            results[str(run)] = {
                "svg": r.svg_content, "width": r.width, "height": r.height,
                "num_shapes": r.num_shapes, "num_colors": r.resolved_num_colors,
                "palette": ["#%02x%02x%02x" % tuple(c.to_rgb255()) for c in r.palette],
            }
    # The wheel logs to stdout.
    Path(job["out"]).write_text(json.dumps(results), encoding="utf-8")


def run(image: str, params: dict, runs=(1,), threads: int | None = None) -> dict:
    out = Path(image).parent / f"result-{os.getpid()}.json"
    out.unlink(missing_ok=True)
    subprocess.run(
        [sys.executable, __file__, "--worker"], check=True, capture_output=True, text=True,
        input=json.dumps({"image": image, "params": params, "runs": list(runs), "out": str(out),
                          "threads": threads}),
    )
    return json.loads(out.read_text(encoding="utf-8"))


if __name__ == "__main__" and "--worker" in sys.argv:
    worker()
    raise SystemExit

import cv2
import numpy as np

from oracle_common import DATA, FIXTURES, save_json, save_npz, write_manifest

AA = cv2.LINE_AA


def logo(w: int = 240, h: int = 180) -> np.ndarray:
    img = np.full((h, w, 3), (245, 240, 235), np.uint8)
    s = min(w, h) / 180
    p = lambda x, y: (int(round(x * w / 240)), int(round(y * h / 180)))
    cv2.circle(img, p(70, 80), int(48 * s), (40, 60, 210), -1, AA)
    cv2.circle(img, p(70, 80), int(22 * s), (245, 240, 235), -1, AA)
    cv2.rectangle(img, p(120, 25), p(215, 85), (190, 120, 30), -1)
    cv2.fillPoly(img, [np.array([p(130, 160), p(180, 95), p(228, 165)])], (70, 170, 60), AA)
    cv2.ellipse(img, p(60, 150), p(45, 14), 10, 0, 360, (30, 190, 235), -1, AA)
    cv2.line(img, p(10, 12), p(225, 100), (30, 30, 30), max(1, int(2 * s)), AA)
    return img


def gradient(w: int = 240, h: int = 180) -> np.ndarray:
    y, x = np.mgrid[0:h, 0:w].astype(np.float64)
    img = np.stack([120 + 100 * np.sin(x / 70), 60 + 150 * y / h, 200 - 120 * x / w], -1)
    img += 25 * np.sin(x / 23 + y / 31)[..., None]
    img += np.random.default_rng(1).normal(0, 4, img.shape)
    return np.clip(np.rint(img), 0, 255).astype(np.uint8)


def line_art(w: int = 300, h: int = 220) -> np.ndarray:
    img = np.full((h, w, 3), 255, np.uint8)
    for i, t in enumerate((1, 1, 2, 3, 5)):
        cv2.line(img, (10, 15 + 22 * i), (w - 12, 30 + 24 * i), (0, 0, 0), t, AA)
    cv2.putText(img, "Lumina", (20, 190), cv2.FONT_HERSHEY_COMPLEX, 1.6, (0, 0, 0), 2, AA)
    cv2.circle(img, (245, 165), 38, (0, 0, 0), 6, AA)
    cv2.circle(img, (245, 165), 14, (0, 0, 0), -1, AA)
    return img


def alpha_shape(w: int = 256, h: int = 200) -> np.ndarray:
    bgr = logo(w, h)
    y, x = np.mgrid[0:h, 0:w]
    d = np.hypot((x - w / 2) / (w * 0.47), (y - h / 2) / (h * 0.45))
    alpha = np.clip((1 - d) * 400, 0, 255).astype(np.uint8)
    alpha[20:40, 60:80], alpha[20:40, 80:100], alpha[20:40, 100:120], alpha[20:40, 120:140] = 0, 1, 127, 255
    alpha[90:110, 110:140] = 0
    return np.dstack([bgr, alpha])


def voronoi(w: int = 300, h: int = 220, n: int = 45, seed: int = 3) -> np.ndarray:
    rng = np.random.default_rng(seed)
    pts = rng.uniform(0, 1, (n, 2)) * (w, h)
    colors = rng.integers(20, 236, (24, 3)).astype(np.uint8)
    y, x = np.mgrid[0:h, 0:w]
    index = np.argmin((x[..., None] - pts[:, 0]) ** 2 + (y[..., None] - pts[:, 1]) ** 2, -1)
    return cv2.GaussianBlur(colors[index % 24], (3, 3), 0.7)


def noise(w: int = 36, h: int = 33, cell: int = 4) -> np.ndarray:
    small = np.random.default_rng(5).integers(0, 256, (h, w, 3)).astype(np.uint8)
    return small.repeat(cell, 0).repeat(cell, 1)


def speckles(w: int = 200, h: int = 150) -> np.ndarray:
    """Flat areas with small spots, so the region, hole and coverage limits matter."""
    rng = np.random.default_rng(11)
    img = logo(w, h)
    for _ in range(90):
        center = (int(rng.integers(0, w)), int(rng.integers(0, h)))
        color = tuple(int(v) for v in rng.integers(0, 256, 3))
        cv2.circle(img, center, int(rng.integers(0, 4)), color, -1)
    return img


def images() -> dict[str, np.ndarray]:
    icon = cv2.resize(alpha_shape(), (72, 64), interpolation=cv2.INTER_AREA)
    transparent = np.zeros((60, 80, 4), np.uint8)
    transparent[..., 2] = 200
    tiny = np.array([[[10, 20, 230]]], np.uint8)
    strip = np.full((3, 200, 3), (200, 60, 20), np.uint8)
    strip[:, 90:] = (20, 200, 60)
    return {
        "logo": logo(),
        "gradient": gradient(),
        "line_art": line_art(),
        "alpha": alpha_shape(),
        "voronoi": voronoi(),
        "noise": noise(),
        "speckles": speckles(),
        "icon": icon,
        "gray": cv2.cvtColor(gradient(220, 160), cv2.COLOR_BGR2GRAY),
        "solid": np.full((90, 160, 3), (60, 140, 220), np.uint8),
        "solid_black": np.zeros((150, 150, 3), np.uint8),
        "transparent": transparent,
        "one_pixel": tiny,
        "strip": strip,
        "large": voronoi(2300, 1500, 24, 7),  # 3.45 MP: above the default working size
    }


# Every VectorizeParams field at both limits (upstream/api/schemas/vectorizer.py).
LIMITS = {
    "num_colors": (2, 256), "smoothness": (0.0, 1.0), "detail_level": (0.0, 1.0),
    "svg_enable_stroke": (False,), "svg_stroke_width": (0.0, 20.0),
    "thin_line_max_radius": (0.5, 10.0), "enable_coverage_fix": (False,),
    "min_coverage_ratio": (0.0, 1.0), "smoothing_spatial": (0.0, 50.0),
    "smoothing_color": (0.0, 80.0), "max_working_pixels": (100000, 100000000),
    "slic_region_size": (5, 100), "edge_sensitivity": (0.0, 1.0), "refine_passes": (0, 20),
    "enable_antialias_detect": (True,), "aa_tolerance": (1.0, 50.0),
    "curve_fit_error": (0.1, 5.0), "contour_simplify": (0.0, 2.0),
    "merge_segment_tolerance": (0.0, 0.5), "min_region_area": (0, 1000000),
    "max_merge_color_dist": (0.0, 2000.0), "min_contour_area": (0.0, 1000000.0),
    "min_hole_area": (0.0, 100000.0),
}


# These do nothing on the clean image above.
SPECKLE_FIELDS = {
    "enable_coverage_fix", "min_coverage_ratio", "min_region_area", "max_merge_color_dist",
    "contour_simplify", "min_hole_area", "min_contour_area",
}


def cases() -> list[dict]:
    out = [{"name": name, "image": name, "params": {}} for name in images()]
    for key, values in LIMITS.items():
        for value in values:
            params = {key: value}
            if key == "aa_tolerance":
                params["enable_antialias_detect"] = True
            if key == "max_working_pixels" and value == 100000:
                out.append({"name": f"large-{key}={value}", "image": "large", "params": params})
                continue
            out.append({"name": f"alpha-{key}={value}", "image": "alpha", "params": params})
            if key in SPECKLE_FIELDS:
                out.append({"name": f"speckles-{key}={value}", "image": "speckles", "params": {
                    "num_colors": 8, "smoothing_spatial": 0.0, "min_region_area": 4,
                    "max_merge_color_dist": 2000.0, **params}})
            if key in ("contour_simplify", "min_hole_area", "min_contour_area"):
                out.append({"name": f"line_art-{key}={value}", "image": "line_art",
                            "params": {"num_colors": 2, **params}})
    for colors in (1, 3, 8):
        out.append({"name": f"voronoi-num_colors={colors}", "image": "voronoi",
                    "params": {"num_colors": colors}})
    out += [
        {"name": "line_art-2-colors", "image": "line_art", "params": {"num_colors": 2}},
        {"name": "icon-3-colors", "image": "icon", "params": {"num_colors": 3}},
        # Fewer superpixels than colors: k-means on every pixel.
        {"name": "logo-pixel-kmeans", "image": "logo",
         "params": {"num_colors": 24, "slic_region_size": 100, "smoothing_spatial": 0.0}},
        {"name": "large-full-size", "image": "large", "params": {"max_working_pixels": 100000000}},
    ]
    return out


def main() -> None:
    out = FIXTURES / OUT_NAME
    source = images()
    with tempfile.TemporaryDirectory(dir=DATA) as tmp:
        paths = {}
        for name, array in source.items():
            paths[name] = str(Path(tmp) / f"{name}.npy")
            np.save(paths[name], array)

        if "--repeat" in sys.argv:
            for name, path in paths.items():
                expected = run(path, {})["1"]
                same = {
                    threads: all(run(path, {}, threads=threads)["1"] == expected for _ in range(5))
                    for threads in (None, 1, 2, 8, 18)
                }
                print(name, same, flush=True)
            return

        result = []
        for case in cases():
            # The 5th run shows the spread. The large image is slow, so it uses the 2nd.
            later = 2 if case["image"] == "large" else 5
            runs = run(paths[case["image"]], case["params"], (1, later))
            # Identical variants are left out.
            result.append({**case, "expected": runs["1"],
                           "variants": [runs[str(later)]] if runs[str(later)] != runs["1"] else []})
            print(case["name"], runs["1"]["num_shapes"], runs["1"]["num_colors"], flush=True)
    default = next(c for c in result if c["name"] == "logo")["expected"]["svg"]
    out.mkdir(parents=True, exist_ok=True)
    save_npz(out / "images.npz", **source)
    # Many limits give the same file, so each SVG is stored once: svg is an index into svgs.
    svgs: dict[str, int] = {}
    for case in result:
        for output in (case["expected"], *case["variants"]):
            output["svg"] = svgs.setdefault(output["svg"], len(svgs))
    text = json.dumps({"svgs": list(svgs), "cases": result}, ensure_ascii=False, separators=(",", ":"))
    (out / "cases.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
    # Input for the legacy SVG parser task: the file exactly as the desktop worker returns it.
    (out / "default-output.svg").write_text(
        default.replace("<svg", '<svg data-lumina-origin="image-vectorizer"', 1), encoding="utf-8")
    write_manifest(out, source="generated by this script", license="AGPL-3.0-only")
    print(sum(p.stat().st_size for p in out.iterdir()), "bytes")


if __name__ == "__main__":
    main()
