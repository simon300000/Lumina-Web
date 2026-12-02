# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/color_analyzer.py.

    tools/oracle/run.sh python tools/oracle/gen_lut_color_analyzer.py           # tests/fixtures/lut_color/analyzer.json
    tools/oracle/run.sh python tools/oracle/gen_lut_color_analyzer.py --check   # the same below build/, to compare

The images are formulas, the shared samples in tests/fixtures/common and small files written here. For a
formula, only _load_image() is replaced. The comparison rules are in web/test/lut_color_analyzer.test.ts.
"""
from __future__ import annotations

import base64
import io
import logging
import math
import re
import sys
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json

deterministic()

from core.color_analyzer import ColorAnalysisResult, ColorAnalyzer, analyze_recommended_colors

logs: list[list[str]] = []


class Capture(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        logs.append([record.levelname, re.sub(r"\d+\.\d\ds", "#s", record.getMessage())])


logger = logging.getLogger("core.color_analyzer")
logger.setLevel(logging.INFO)
logger.handlers = [Capture()]
logger.propagate = False

steps: dict[str, Any] = {}


def record(name: str) -> None:
    original = getattr(ColorAnalyzer, name).__func__

    def wrapper(cls: type, *args: Any) -> Any:
        result = original(cls, *args)
        if isinstance(result, np.ndarray):
            steps[name] = {"shape": list(result.shape), "sha256": array_digest(result)}
        else:
            steps[name] = np.array(result).tolist() if isinstance(result, tuple) else float(result)
        return result

    setattr(ColorAnalyzer, name, classmethod(wrapper))


for step in ("_resize_for_analysis", "_calc_unique_colors", "_calc_hue_distribution", "_calc_color_concentration",
             "_calc_edge_complexity"):
    record(step)
load_image = ColorAnalyzer._load_image


def hashed(n: int, seed: int) -> np.ndarray:
    """uint32 values, as in gen_numerics_kdtree.py."""
    x = np.arange(seed, seed + n, dtype=np.uint32)
    x = (x ^ (x >> np.uint32(15))) * np.uint32(0x85EBCA6B)
    x = (x ^ (x >> np.uint32(15))) * np.uint32(0xC2B2AE35)
    return x ^ (x >> np.uint32(16))


def make_image(spec: dict[str, Any]) -> np.ndarray:
    kind, w, h = spec["kind"], spec["w"], spec["h"]
    y, x = np.mgrid[0:h, 0:w]
    if kind == "noise":
        return (hashed(w * h * 3, spec["seed"]) >> np.uint32(24)).astype(np.uint8).reshape(h, w, 3)
    if kind == "gradient":
        return np.stack([x * 255 // max(1, w - 1), y * 255 // max(1, h - 1), (x + y) % 256], axis=-1).astype(np.uint8)
    if kind == "blocks":
        palette = (hashed(spec["colors"] * 3, spec["seed"]) >> np.uint32(24)).astype(np.int64).reshape(-1, 3)
        image = palette[(x // spec["block"] + y // spec["block"] * 7) % spec["colors"]]
        noise = hashed(w * h * 3, spec["seed"] + 1000) % np.uint32(spec["noise"] + 1)
        return np.minimum(image + noise.reshape(h, w, 3), 255).astype(np.uint8)
    if kind == "runs":  # [count, r, g, b] in reading order
        rows = np.array(spec["runs"])
        return np.repeat(rows[:, 1:], rows[:, 0], axis=0).astype(np.uint8).reshape(h, w, 3)
    if kind == "unique":  # this many different colours, after which the last is repeated
        i = np.minimum(y * w + x, spec["colors"] - 1)
        return np.stack([i % 32 * 8, i // 32 % 32 * 8, i // 1024 * 8 + i % 8], axis=-1).astype(np.uint8)
    raise ValueError(kind)


def outcome(path: str, width: Any, verbose: bool = True) -> dict[str, Any]:
    steps.clear()
    logs.clear()
    try:
        result: Any = {"value": vars(ColorAnalyzer.analyze(path, width, verbose))}
        for name in result["value"]:
            assert type(result["value"][name]) is type(getattr(ColorAnalysisResult(1, 1, 1, 1), name)), name
    except Exception as exc:
        result = {"error": [type(exc).__name__, str(exc)]}
    return {**result, "steps": dict(steps), "logs": list(logs)}


def width_text(width: float) -> float | str:
    return width if math.isfinite(width) else str(width)


formulas: list[dict[str, Any]] = []
existing = str(FIXTURES / "common" / "images" / "gray8.png")


def formula(width: float, **spec: Any) -> None:
    image = make_image(spec)
    ColorAnalyzer._load_image = classmethod(lambda cls, path, verbose: (image, image.shape[1], image.shape[0]))
    formulas.append({"spec": spec, "width": width_text(width), **outcome(existing, width)})
    ColorAnalyzer._load_image = load_image


seed = 1
for w, h in ((300, 200), (301, 199), (640, 480), (900, 600), (1200, 333), (97, 61), (17, 400)):
    for width in (60.0, 25.5, 121.0):
        seed += 1000
        formula(width, kind="noise", w=w, h=h, seed=seed)
        formula(width, kind="gradient", w=w, h=h)
        for colors, block, noise in ((4, 40, 0), (9, 16, 2), (24, 9, 12), (200, 5, 40)):
            seed += 10000
            formula(width, kind="blocks", w=w, h=h, seed=seed, colors=colors, block=block, noise=noise)
formula(60.0, kind="noise", w=3000, h=20, seed=7)
formula(60.0, kind="noise", w=5000, h=5, seed=7)  # height 0
for width in (math.nan, math.inf, -math.inf, -1.0, 0.0, -0.0, 0.1, 0.2, 0.4, 1e-300, 1e30, 1e308, 120.0, 119.9, 375.0, 1000.0):
    formula(width, kind="noise", w=40, h=30, seed=99)
for count in (1, 99, 100, 101, 299, 300, 599, 600, 999, 1000, 1001, 2000):
    formula(10.0, kind="unique", w=50, h=40, colors=count)

# 1000 pixels, 50 x 20, not resized. Each row of the test is at or next to a limit.
WHITE = (255, 255, 255)
HUES = [(200, 40, 40), (200, 90, 40), (200, 200, 40), (120, 200, 40), (40, 200, 40), (40, 200, 120), (40, 200, 200),
        (40, 120, 200), (40, 40, 200), (120, 40, 200), (200, 40, 200), (200, 40, 120)]


def runs(parts: list[tuple[int, tuple[int, int, int]]]) -> None:
    rows = [[count, *color] for count, color in parts if count]
    rest = 1000 - sum(count for count, _ in parts)
    formula(10.0, kind="runs", w=50, h=20, runs=[*rows, *([[rest, *WHITE]] if rest else [])])


for count in (99, 100, 101, 299, 300, 301, 499, 500, 501):
    runs([(count // 4, HUES[0]), (count // 4, HUES[2]), (count // 4, HUES[4]), (count - count // 4 * 3, HUES[8])])
for hues in range(1, 13):
    runs([(1000 // hues, color) for color in HUES[:hues]])
for small in (19, 20, 21, 49, 50, 51):  # 5% of 400 and of 1000
    total = 400 if small < 30 else 1000
    runs([(small, HUES[0]), (small, HUES[2]), (small, HUES[6]), (total - 3 * small, HUES[8])])
for color in ((100, 88, 88), (100, 89, 89), (21, 10, 10), (20, 10, 10), (234, 100, 100), (235, 100, 100), (255, 0, 1)):
    runs([(600, color), (300, (0, 0, 200))])
for top in (349, 350, 351, 499, 500, 501, 649, 650, 651, 799, 800, 801, 899, 900, 901):
    each = top // 8
    parts = [(each, (i * 30, 10, 10)) for i in range(7)] + [(top - 7 * each, (7 * 30, 10, 10))]
    rest = 1000 - top
    other = max(1, rest // (each - 1) + 1)
    parts += [(rest // other + (i < rest % other), (4 * (i % 60), 200, 8 * (i // 60))) for i in range(other)]
    runs(parts)


def saved(image: Image.Image, kind: str, **options: Any) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, kind, **options)
    return buffer.getvalue()


small = Image.fromarray(make_image({"kind": "blocks", "w": 48, "h": 36, "seed": 5, "colors": 12, "block": 6, "noise": 8}))
exif = Image.Exif()
exif[0x0112] = 8
contents: dict[str, bytes] = {
    "palette.gif": saved(small.quantize(16), "GIF"),
    "two_frames.gif": saved(small.quantize(16), "GIF", save_all=True, append_images=[small.rotate(180).quantize(16)]),
    "rgb.tif": saved(small, "TIFF", compression="tiff_lzw"),
    "cmyk.tif": saved(small.convert("CMYK"), "TIFF"),
    "cmyk.jpg": saved(small.convert("CMYK"), "JPEG"),
    "exif8.jpg": saved(small, "JPEG", exif=exif.tobytes()),
    "lossy.webp": saved(small, "WEBP", quality=70),
    "gray_alpha.png": saved(small.convert("LA"), "PNG"),
    "one_bit.png": saved(small.convert("1"), "PNG"),
    "float.tif": saved(small.convert("L").convert("F"), "TIFF"),
    "text.svg": b'<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>',
    "text.png": b"not an image",
    "zeros.png": bytes(64),
    "cut.jpg": saved(small, "JPEG")[:400],
    "cut.gif": saved(small.quantize(16), "GIF")[:200],
    "header.png": saved(small, "PNG")[:20],
}
folder = DATA / "analyzer-files"
folder.mkdir(parents=True, exist_ok=True)
files: list[dict[str, Any]] = []
for name, data in contents.items():
    (folder / name).write_bytes(data)
    item = outcome(str(folder / name), 10.0)
    files.append({"name": name, "data": base64.b64encode(data).decode(), "width": 10.0, **item})
for path in sorted((FIXTURES / "common" / "images").iterdir()):
    for width in (60.0, 13.0):
        files.append({"name": path.name, "width": width, **outcome(str(path), width)})

ROUND = ColorAnalyzer
limits = [0.0, 0.03, 0.06, 0.1, 0.3, 0.35, 0.5, 0.65, 0.8, 0.9, 1.0]
ratios = sorted({v for limit in limits for v in (limit, math.nextafter(limit, -1), math.nextafter(limit, 2))})
BASES = (16, 24, 32, 48, 64, 96, 128, 192, 256)
factors = [0.1, 1.0, 38.0, 38.4, 38.5, 59.9, 60.0, 61.0, 100.0, 240.0, 374.9, 375.0, 375.1, 400.0, 2000.0]
factors += [float(v) for v in range(40, 376, 7)] + [v / 7 for v in range(270, 2620, 31)]
save_json((DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut_color" / "analyzer.json", {
    "formulas": formulas,
    "files": files,
    "missing": {
        "default": vars(ColorAnalyzer.analyze("")),
        "missing_file": vars(ColorAnalyzer.analyze(str(folder / "missing.png"))),
        "dict": analyze_recommended_colors(None),
    },
    "quiet": outcome(existing, 60.0, False),
    "scores": {
        "ratios": ratios,
        "hue": ["".join(f"{ROUND._score_hue(bins, ratio)} " for ratio in ratios).strip() for bins in range(13)],
        "concentration": [ROUND._score_concentration(v) for v in ratios],
        "edge": [ROUND._score_edge(v) for v in ratios],
        "unique": " ".join(str(ROUND._score_unique_colors(v)) for v in range(1101)),
        "colors": [list(ROUND._complexity_to_colors(v)) for v in range(101)],
        "align": " ".join(str(ROUND._align_to_common(v)) for v in range(701)),
    },
    "factors": [[v, ROUND._calc_width_factor(v)] for v in factors],
    # int(base * factor) >= k, where base * factor is mathematically k, for 5 neighbouring widths.
    "rounding": {str(base): "".join(
        str(int(int(base * ROUND._calc_width_factor(60.0 * (k / base) * (k / base) * (1 + j * 2.0**-52))) >= k))
        for k in range(base, base * 5 // 2 + 1) for j in range(-2, 3)) for base in BASES},
})
print(len(formulas), "formulas,", len(files), "files,", len(factors), "factors")
