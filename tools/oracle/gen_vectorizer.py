# SPDX-License-Identifier: AGPL-3.0-only
"""Desktop results of neroued_vectorizer 0.3.0 for web/src/wasm/vectorizer.ts: tests/fixtures/vectorizer/.

    tools/oracle/run.sh python tools/oracle/gen_vectorizer.py

``cases`` are arrays with VectorizerConfig fields. APP is what upstream's build_vectorizer_config() makes of the
default request. ``files`` are the encoded files of gen_vectorizer_files.py, passed to the library as bytes:
they show how it handles color profiles and orientation. Files that need upstream's Pillow handoff are in that
script, not here. ``threads_change_output`` lists the cases where one thread gives another SVG than the default.

default-output.svg is not written here. It is an output of version 0.2.0 that tests of the SVG parsers use.
"""
from __future__ import annotations

import gzip
import json

import cv2
import neroued_vectorizer as nv
import numpy as np

from oracle_common import FIXTURES, deterministic, save_npz, write_manifest

deterministic()
OUT = FIXTURES / "vectorizer"
APP = {"method": "abutting", "seam_strategy": "none", "detect_gradients": False}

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
        "large": voronoi(2300, 1500, 24, 7),  # above the working size limit (1280)
    }


OPTIONS = [
    {"palette": "limited", "max_colors": 2}, {"palette": "limited", "max_colors": 6},
    {"palette": "limited", "max_colors": 256}, {"palette": "full_tone", "color_detail": 30.0},
    {"path_fidelity": 0.0}, {"path_fidelity": 100.0}, {"corners": 0.0}, {"corners": 100.0},
    {"noise_min_area": 0}, {"noise_min_area": 400}, {"max_working_dim": 100}, {"max_working_dim": -1},
    {"method": "overlapping"}, {"seam_strategy": "clipped_seam_strokes"}, {"seam_strategy": "micro_overlap"},
    {"detect_gradients": True}, {"detect_shapes": True}, {"snap_curves_to_lines": True}, {"create_strokes": True},
    {"create_strokes": True, "create_fills": False}, {"create_strokes": True, "max_stroke_width": 3.0},
    {"preserve_alpha": False}, {"ignore_background": True}, {"auto_grouping": False}, {"analytic_polish": False},
    {"refine_face_colors": False}, {"max_anchors": 50},
    *({"mode": mode} for mode in (
        "flat_graphic", "illustration", "photo", "grayscale", "black_and_white", "line_art")),
    {"mode": "black_and_white", "threshold": 40},
]
# Rejected by the library
INVALID = [{"max_colors": 1}, {"color_detail": 101.0}, {"create_fills": False}, {"max_anchors": 0}]


def run(source: np.ndarray | bytes, params: dict) -> dict:
    try:
        r = nv.vectorize(source, nv.VectorizerConfig(**params))
    except Exception as exc:  # noqa: BLE001 - recorded as the expected result
        return {"error": type(exc).__name__, "message": str(exc)}
    stats = r.to_dict()
    for name in ("elapsed_ms", "svg_bytes", "quality"):
        del stats[name]
    stats["palette_hex"] = stats.pop("palette")
    return {"svg": r.svg, **stats}


def main() -> None:
    source = images()
    cases = [{"name": f"{name} {label}", "image": name, "params": params}
             for name in source for label, params in (("app", APP), ("native", {}))]
    for name in ("alpha", "gradient"):
        cases += [{"name": f"{name} {json.dumps(o)}", "image": name, "params": APP | o} for o in OPTIONS]
    cases += [{"name": f"invalid {json.dumps(o)}", "image": "icon", "params": o} for o in INVALID]
    threads = []
    for case in cases:
        # OpenCV's channel order; arrays passed to vectorize() are RGB(A) by default.
        image = source[case["image"]]
        order = {4: cv2.COLOR_BGRA2RGBA, 3: cv2.COLOR_BGR2RGB}.get(image.shape[2] if image.ndim == 3 else 1)
        rgb = image if order is None else cv2.cvtColor(image, order)
        case["expected"] = run(rgb, case["params"])
        if run(rgb, case["params"] | {"max_threads": 1}) != case["expected"]:
            threads.append(case["name"])
        print(case["name"], case["expected"].get("num_shapes", case["expected"].get("error")), flush=True)
    files = [{"file": path.name, "expected": run(path.read_bytes(), APP)}
             for path in sorted((FIXTURES / "vectorizer-files" / "files").iterdir())]
    OUT.mkdir(parents=True, exist_ok=True)
    text = json.dumps({"threads_change_output": threads, "cases": cases, "files": files}, separators=(",", ":"))
    (OUT / "cases.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
    save_npz(OUT / "images.npz", **source)
    write_manifest(OUT, source="generated by this script; default-output.svg by its earlier version (0.2.0)",
                   license="AGPL-3.0-only")
    print("threads change the output of:", threads)


main()
