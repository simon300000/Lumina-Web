# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results for web/src/wasm/opencv.ts.

Run with ``tools/oracle/run.sh python tools/oracle/gen_numerics_opencv.py``.
Writes tests/fixtures/numerics/opencv/{inputs.npz,outputs.npz,cases.json}.

Every case is one cv2 call with OpenCV's default settings. A case lists the arguments of the
TypeScript function; arrays are replaced by references:
  {"a": name}                         an array in inputs.npz
  {"tile": name, "h": h, "w": w}      a large image made from a stored one (see ``tiled``);
                                      with "samples": 1, one float32 sample per row
  {"cube": 1}                         every RGB color, as a 4096 x 4096 image
Results are {"a": name} (an array in outputs.npz), {"sha": digest, "shape": ...} or a plain value.
The calls are repeated with setNumThreads(0) and with setUseOptimized(False); cases.json and the
output of this script list the cases whose result changes. In this wheel, setNumThreads(1) makes
cv::parallel_for_ serial, but getNumThreads() still returns the number of cores; it does not limit
other threads of the process. Only 0 makes getNumThreads() return 1, which changes some one-channel
INTER_LINEAR results. Measured by probe_cv_threads.py.
"""
from __future__ import annotations

import hashlib
import io
import json
import os

import cv2
import numpy as np
from PIL import Image

from oracle_common import DATA, FIXTURES, save_npz

# The HDR codec only works through a temporary file; keep it in this run's scratch directory.
os.environ["OPENCV_TEMP_PATH"] = str(DATA)

OUT = FIXTURES / "numerics" / "opencv"
rng = np.random.default_rng(20261202)
inputs: dict[str, np.ndarray] = {}
outputs: dict[str, np.ndarray] = {}
cases: list[dict] = []
variants: dict[str, list[str]] = {"not_parallel": [], "not_optimized": []}
LARGE = 16_000  # bytes; larger exact results are stored as a hash


def put(name: str, array: np.ndarray) -> np.ndarray:
    inputs[name] = np.ascontiguousarray(array)
    return inputs[name]


def tiled(base: np.ndarray, h: int, w: int) -> np.ndarray:
    y, x = np.mgrid[0:h, 0:w]
    bh, bw = base.shape[:2]
    return np.ascontiguousarray(base[(y + x // bw * 13) % bh, (x + y // bh * 29) % bw])


class Ref:
    def __init__(self, key: dict, array: np.ndarray):
        self.key, self.array = key, array


def A(name: str) -> Ref:
    return Ref({"a": name}, inputs[name])


def T(name: str, h: int, w: int) -> Ref:
    return Ref({"tile": name, "h": h, "w": w}, tiled(inputs[name], h, w))


def samples(ref: Ref) -> Ref:
    """One float32 sample per pixel, as upstream passes images to kmeans."""
    return Ref({**ref.key, "samples": 1}, ref.array.reshape(-1, 3).astype(np.float32))


def flat(value) -> list:
    if isinstance(value, (tuple, list)):
        return [x for v in value for x in flat(v)]
    return [value]


def case(fn: str, args: list, call, *, level: str = "E", copies: bool = False) -> None:
    """call(*args) returns the result(s); ``copies`` gives it a copy of the first array."""
    real = [a.array if isinstance(a, Ref) else a for a in args]

    def run() -> list:
        values = [real[0].copy(), *real[1:]] if copies else real
        try:
            return flat(call(*values))
        except cv2.error as e:
            return ["cv2.error: " + str(e)]

    index = len(cases)
    results = run()
    for name, setup, undo in (
        ("not_parallel", lambda: cv2.setNumThreads(0), lambda: cv2.setNumThreads(-1)),
        ("not_optimized", lambda: cv2.setUseOptimized(False), lambda: cv2.setUseOptimized(True)),
    ):
        setup()
        assert name != "not_parallel" or cv2.getNumThreads() == 1
        other = run()
        undo()
        same = len(other) == len(results) and all(
            np.asarray(a).dtype == np.asarray(b).dtype and np.asarray(a).tobytes() == np.asarray(b).tobytes()
            for a, b in zip(results, other))
        if not same:
            variants[name].append(f"{index} {fn}")

    stored = []
    for i, r in enumerate(results):
        if not isinstance(r, np.ndarray):
            stored.append(r.item() if isinstance(r, np.generic) else r)
            continue
        r = np.ascontiguousarray(r)
        if level == "E" and r.nbytes > LARGE:
            stored.append({"sha": hashlib.sha256(r.tobytes()).hexdigest(), "shape": list(r.shape), "dtype": str(r.dtype)})
        else:
            key = f"{index}_{i}"
            outputs[key] = r
            stored.append({"a": key})
    cases.append({
        "fn": fn,
        "level": level,
        "args": [a.key if isinstance(a, Ref) else a for a in args],
        "results": stored,
    })


# ---- inputs ----

def picture(h: int, w: int) -> np.ndarray:
    """Gradients, flat shapes and a little noise, like a photo of a logo."""
    y, x = np.mgrid[0:h, 0:w].astype(np.float64)
    img = np.stack([x * 255 / w, y * 255 / h, (x + y) * 255 / (w + h)], axis=-1)
    img[(x - w * 0.3) ** 2 + (y - h * 0.4) ** 2 < (min(h, w) * 0.22) ** 2] = (220, 30, 40)
    img[int(h * 0.55):int(h * 0.9), int(w * 0.5):int(w * 0.85)] = (20, 90, 200)
    return np.clip(img + rng.normal(0, 4, img.shape), 0, 255).astype(np.uint8)


def noise(shape, dtype=np.uint8):
    if np.issubdtype(dtype, np.floating):
        return rng.random(shape).astype(dtype)
    info = np.iinfo(dtype)
    return rng.integers(info.min, info.max, shape, dtype=dtype, endpoint=True)


put("noise", noise((37, 53, 3)))
put("picture", picture(83, 101))
put("photo", picture(128, 160))
put("base", np.where(rng.random((128, 128, 1)) < 0.5, noise((128, 128, 3)), picture(128, 128)))
put("gray", noise((41, 67)))
put("gray_picture", picture(90, 77)[..., 1])
put("rgba", noise((33, 45, 4)))
put("pixel", noise((1, 1, 3)))
put("row", noise((1, 29, 3)))
put("column", noise((23, 1, 3)))
put("black", np.zeros((16, 21, 3), np.uint8))
put("white", np.full((16, 21, 3), 255, np.uint8))
put("gray_pixel", noise((1, 1)))
put("gray_row", noise((1, 31)))
put("gray_column", noise((27, 1)))
for n in (1, 3, 4):
    put(f"u16_{n}", noise((19, 23, n) if n > 1 else (19, 23), np.uint16))
    put(f"f32_{n}", noise((21, 18, n) if n > 1 else (21, 18), np.float32))
put("i32", rng.integers(-5, 300, (26, 31)).astype(np.int32))
put("i16", noise((26, 31), np.int16))
put("u32", noise((14, 17), np.uint32))
put("f32_colors", np.vstack([
    rng.random((400, 1, 3)),
    np.linspace(0, 1, 100)[:, None, None].repeat(3, 2),
    rng.integers(0, 256, (200, 1, 3)) / 255.0,
    [[[0, 0, 0]], [[1, 1, 1]], [[1, 0, 0]], [[0, 1, 0]], [[0, 0, 1]], [[-0.1, 0.5, 1.2]]],
]).astype(np.float32))
put("f32_lab", np.vstack([
    rng.random((400, 1, 3)) * [100, 160, 160] - [0, 80, 80],
    [[[0, 0, 0]], [[100, 0, 0]], [[50, 0, 0]], [[120, 10, -10]], [[8, 0, 0]], [[-3, 5, 5]]],
]).astype(np.float32))
put("f32_photo", (inputs["photo"][:61, :75] / 255.0).astype(np.float32))

put("mask_dense", (rng.random((61, 74)) < 0.55).astype(np.uint8))
put("mask_sparse", (rng.random((50, 43)) < 0.2).astype(np.uint8))
put("mask_checker", (np.indices((34, 35)).sum(axis=0) % 2).astype(np.uint8))
put("mask_nested", np.zeros((60, 70), np.uint8))
for k, value in enumerate((255, 0, 255, 0, 255)):
    inputs["mask_nested"][3 + 5 * k:57 - 5 * k, 4 + 6 * k:66 - 6 * k] = value
put("mask_blobs", cv2.threshold(cv2.GaussianBlur(noise((97, 113)), (0, 0), 2.5), 127, 255, cv2.THRESH_BINARY)[1])
put("mask_empty", np.zeros((9, 13), np.uint8))
put("mask_full", np.full((9, 13), 255, np.uint8))
put("mask_tile", (cv2.GaussianBlur(noise((128, 128)), (0, 0), 1.2) > 127).astype(np.uint8))
MASKS = ["mask_dense", "mask_sparse", "mask_checker", "mask_nested", "mask_blobs", "mask_empty",
         "mask_full", "gray_row", "gray_column", "gray_pixel"]

# ---- color ----

COLOR_NAMES = ["noise", "pixel", "row", "column", "black", "white"]
for code in (cv2.COLOR_RGB2BGR, cv2.COLOR_BGR2GRAY, cv2.COLOR_RGB2GRAY, cv2.COLOR_BGR2HSV,
             cv2.COLOR_RGB2HSV, cv2.COLOR_BGR2Lab, cv2.COLOR_RGB2Lab, cv2.COLOR_Lab2BGR, cv2.COLOR_LAB2RGB):
    for name in COLOR_NAMES:
        case("cvtColor", [A(name), code], cv2.cvtColor)
    case("cvtColor", [T("base", 1030, 777), code], cv2.cvtColor)
for code in (cv2.COLOR_RGBA2BGR, cv2.COLOR_RGBA2RGB):
    for name in ("rgba", "u16_4", "f32_4"):
        case("cvtColor", [A(name), code], cv2.cvtColor)
case("cvtColor", [A("u16_3"), cv2.COLOR_BGR2GRAY], cv2.cvtColor)
case("cvtColor", [A("u16_3"), cv2.COLOR_RGB2BGR], cv2.cvtColor)
case("cvtColor", [A("f32_3"), cv2.COLOR_BGR2GRAY], cv2.cvtColor, level="gray32f")
case("cvtColor", [A("f32_3"), cv2.COLOR_BGR2RGB], cv2.cvtColor)
for code in (cv2.COLOR_RGB2LAB, cv2.COLOR_BGR2Lab):
    case("cvtColor", [A("f32_colors"), code], cv2.cvtColor, level="lab32f")
    case("cvtColor", [A("f32_3"), code], cv2.cvtColor, level="lab32f")
for code in (cv2.COLOR_Lab2BGR, cv2.COLOR_LAB2RGB):
    case("cvtColor", [A("f32_lab"), code], cv2.cvtColor, level="rgb32f")
y, x = np.mgrid[0:4096, 0:4096]
index = (y << 12) | x
cube = np.stack([index >> 16, (index >> 8) & 255, index & 255], axis=-1).astype(np.uint8)
for code in (cv2.COLOR_RGB2LAB, cv2.COLOR_BGR2Lab, cv2.COLOR_LAB2RGB, cv2.COLOR_Lab2BGR,
             cv2.COLOR_RGB2HSV, cv2.COLOR_BGR2HSV, cv2.COLOR_RGB2GRAY, cv2.COLOR_BGR2GRAY):
    case("cvtColor", [Ref({"cube": 1}, cube), code], cv2.cvtColor)
del cube, index
case("cvtColor", [A("gray"), cv2.COLOR_RGB2BGR], cv2.cvtColor)  # cv2.error

# ---- resize ----


def resize(src, size, interpolation):
    return cv2.resize(src, size, interpolation=interpolation)


SIZES = {
    "noise": [(26, 18), (53, 37), (106, 74), (17, 90), (1, 1), (200, 11), (52, 36), (13, 9)],
    "picture": [(50, 41), (101, 10), (33, 27), (250, 199)],
    "gray": [(33, 20), (134, 82), (268, 164), (50, 97), (16, 10), (1, 5), (67, 41), (536, 328)],
    "rgba": [(22, 16), (15, 11), (90, 66), (9, 8)],
    "pixel": [(1, 1), (7, 5)],
    "row": [(14, 1), (40, 3)],
    "column": [(1, 11), (3, 50)],
    "gray_row": [(15, 1), (62, 2), (124, 4)],
    "gray_column": [(1, 13), (2, 54)],
}
for name, sizes in SIZES.items():
    for size in sizes:
        # Upstream only uses INTER_LINEAR for grayscale height maps.
        for inter in (cv2.INTER_NEAREST, cv2.INTER_AREA, *([cv2.INTER_LINEAR] if "gray" in name else [])):
            case("resize", [A(name), size, inter], resize)
# Every branch of the wheel's INTER_LINEAR: widths around 8, 16 and 32, all scale ranges, overlapping blocks.
for w in (3, 7, 8, 13, 15, 16, 17, 31, 32, 33, 47, 48, 49, 67, 96):
    put(f"gray_w{w}", noise((23, w)))
    for dw in (1, 5, 7, 8, 9, 12, 16, 17, 23, 24, 31, 32, 33, 40, 45, 48, 49, 64, 70, 97, 160):
        case("resize", [A(f"gray_w{w}"), (dw, 11 if dw % 2 else 37), cv2.INTER_LINEAR], resize)
for size in ((200, 171), (299, 256), (500, 429), (895, 767), (897, 770), (1500, 1286), (3000, 2571)):
    case("resize", [T("gray_picture", 768, 896), size, cv2.INTER_LINEAR], resize)
for size in ((512, 384), (1554, 2060), (2000, 999), (388, 515), (259, 343)):
    for inter in (cv2.INTER_NEAREST, cv2.INTER_AREA):
        case("resize", [T("base", 1030, 777), size, inter], resize)
for size in ((200, 150), (1200, 801), (1792, 1536), (448, 384)):
    case("resize", [T("gray_picture", 768, 896), size, cv2.INTER_LINEAR], resize)
for size in ((700, 515), (350, 257), (467, 343), (351, 257)):
    case("resize", [T("rgba", 1030, 1400), size, cv2.INTER_AREA], resize)
for name in ("i32", "i16", "u32", "u16_1", "f32_1", "u16_3", "f32_3"):
    for size in ((11, 9), (62, 40)):
        case("resize", [A(name), size, cv2.INTER_NEAREST], resize)
for name in ("u16_3", "u16_1"):
    for size in ((9, 8), (11, 9)):
        case("resize", [A(name), size, cv2.INTER_AREA], resize)
case("resize", [A("noise"), (0, 0), cv2.INTER_AREA], resize)  # cv2.error
case("resize", [A("noise"), (0, 5), cv2.INTER_AREA], resize)  # cv2.error

# ---- smoothing ----

for name in ("noise", "picture", "pixel", "row", "column", "black", "white"):
    for sigma in (1, 10, 35.5, 150):
        case("bilateralFilter", [A(name), 9, sigma, sigma], cv2.bilateralFilter)
case("bilateralFilter", [A("picture"), 5, 30, 30], cv2.bilateralFilter)
case("bilateralFilter", [T("base", 600, 777), 9, 10, 10], cv2.bilateralFilter)
for name in ("noise", "picture", "pixel", "row", "column", "black", "white"):
    for k in (1, 3, 5, 7, 9, 15, 33):
        case("medianBlur", [A(name), k], cv2.medianBlur)
for k in (3, 5, 7, 9, 15):
    case("medianBlur", [T("base", 600, 777), k], cv2.medianBlur)
case("medianBlur", [A("noise"), 4], cv2.medianBlur)  # cv2.error


def gaussian(src, ksize, sigma_x, sigma_y, border):
    return cv2.GaussianBlur(src, ksize, sigma_x, sigmaY=sigma_y, borderType=border)


for name in ("gray", "gray_picture", "gray_row", "gray_column", "gray_pixel"):
    for k in (3, 5):
        case("GaussianBlur", [A(name), (k, k), 0, 0, cv2.BORDER_DEFAULT], gaussian)
for name in ("noise", "picture", "pixel", "row", "column", "black", "white"):
    case("GaussianBlur", [A(name), (0, 0), 1.1, 1.1, cv2.BORDER_DEFAULT], gaussian)
case("GaussianBlur", [T("base", 600, 777), (0, 0), 1.1, 1.1, cv2.BORDER_DEFAULT], gaussian)
for k in (3, 5):
    case("GaussianBlur", [T("gray_picture", 768, 896), (k, k), 0, 0, cv2.BORDER_DEFAULT], gaussian)
for name in ("f32_photo", "f32_3"):
    for sigma in (0.3, 0.75, 1.0, 2.2, 6.5):
        case("GaussianBlur", [A(name), (0, 0), sigma, sigma, cv2.BORDER_REFLECT_101], gaussian, level="blur32f")

# Large float images are compared by hash, which is stricter than the N levels.
for sigma in (0.75, 2.2):
    case("GaussianBlur", [T("f32_photo", 700, 900), (0, 0), sigma, sigma, cv2.BORDER_REFLECT_101], gaussian)
for code in (cv2.COLOR_RGB2LAB, cv2.COLOR_BGR2Lab, cv2.COLOR_Lab2BGR):
    case("cvtColor", [T("f32_photo", 700, 900), code], cv2.cvtColor)

# ---- k-means ----


def kmeans(seed, data, k, _labels, criteria, attempts, flags):
    cv2.setRNGSeed(seed)
    compactness, labels, centers = cv2.kmeans(data, k, None, criteria, attempts, flags)
    return compactness, labels, centers


SMALL = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 100, 0.2)
LARGE_IMAGE = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 50, 0.5)
put("samples_photo", inputs["photo"].reshape(-1, 3).astype(np.float32)[::4])
put("samples_noise", noise((1500, 3)).astype(np.float32))
put("samples_flat", np.array([[255, 0, 0], [0, 255, 0], [10, 10, 10], [10, 10, 11]], np.float32)[
    rng.integers(0, 4, 300)])
put("samples_few", noise((5, 3)).astype(np.float32))
put("samples_one", noise((1, 3)).astype(np.float32))
put("samples_same", np.full((40, 3), 7, np.float32))
for name, ks in {"samples_photo": (1, 2, 8, 64), "samples_noise": (3, 16, 200), "samples_flat": (4, 6),
                 "samples_few": (5, 2, 6), "samples_one": (1, 2), "samples_same": (3,)}.items():
    for k in ks:
        case("kmeans", [42, A(name), k, None, SMALL, 10, cv2.KMEANS_PP_CENTERS], kmeans, level="kmeans")
case("kmeans", [42, A("samples_photo"), 24, None, LARGE_IMAGE, 5, cv2.KMEANS_PP_CENTERS], kmeans, level="kmeans")
case("kmeans", [7, A("samples_photo"), 24, None, LARGE_IMAGE, 5, cv2.KMEANS_PP_CENTERS], kmeans, level="kmeans")

case("kmeans", [42, samples(T("photo", 250, 240)), 32, None, LARGE_IMAGE, 5, cv2.KMEANS_PP_CENTERS],
     kmeans, level="kmeans")

# More than 2**18 samples: cv::sum adds the distances in pieces. Exact, labels and centers included.
case("kmeans", [42, samples(T("photo", 560, 500)), 6, None, LARGE_IMAGE, 5, cv2.KMEANS_PP_CENTERS], kmeans)

# ---- components and contours ----

for name in MASKS:
    for connectivity in (4, 8):
        case("connectedComponentsWithStats", [A(name), connectivity],
             lambda m, c: cv2.connectedComponentsWithStats(m, connectivity=c))
    case("connectedComponents", [A(name), 8], lambda m, c: cv2.connectedComponents(m, connectivity=c))
for connectivity in (4, 8):
    case("connectedComponentsWithStats", [T("mask_tile", 1500, 1400), connectivity],
         lambda m, c: cv2.connectedComponentsWithStats(m, connectivity=c))
    case("connectedComponents", [T("mask_tile", 1500, 1400), connectivity],
         lambda m, c: cv2.connectedComponents(m, connectivity=c))


def flood(image, _mask, seed, value, flags):
    area, _, _, rect = cv2.floodFill(image, None, seed, value, flags=flags)
    return image, area, rect


for name, seed in (("mask_dense", (30, 20)), ("mask_sparse", (0, 0)), ("mask_checker", (1, 0)),
                   ("mask_full", (12, 8)), ("gray_pixel", (0, 0)), ("mask_dense", (100, 3))):
    case("floodFill", [A(name), None, seed, 2, 4], flood, copies=True)
case("floodFill", [T("mask_tile", 800, 900), None, (450, 400), 2, 4], flood, copies=True)


def contours(image, mode, method):
    found, hierarchy = cv2.findContours(image, mode, method)
    lengths = np.array([len(c) for c in found], np.int32)
    points = np.concatenate(found) if found else np.zeros((0, 1, 2), np.int32)
    return points, lengths, hierarchy if hierarchy is not None else 0


for name in MASKS:
    for mode in (cv2.RETR_EXTERNAL, cv2.RETR_LIST, cv2.RETR_TREE):
        case("findContours", [A(name), mode, cv2.CHAIN_APPROX_SIMPLE], contours)
for mode in (cv2.RETR_EXTERNAL, cv2.RETR_LIST, cv2.RETR_TREE):
    case("findContours", [T("mask_tile", 700, 650), mode, cv2.CHAIN_APPROX_SIMPLE], contours)

# ---- morphology, threshold, edges ----

put("ones3", np.ones((3, 3), np.uint8))
put("ones5", np.ones((5, 5), np.uint8))
put("cross", np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], np.uint8))
for shape in (cv2.MORPH_RECT, cv2.MORPH_ELLIPSE):
    for size in (1, 3, 5, 7, 11, 13):
        case("getStructuringElement", [shape, (size, size)], cv2.getStructuringElement)
put("ellipse7", cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
for name in MASKS:
    for kernel, iterations in (("ones3", 1), ("ones3", 6), ("ones5", 2), ("ellipse7", 1), ("cross", 2)):
        case("dilate", [A(name), A(kernel), iterations], lambda m, k, n: cv2.dilate(m, k, iterations=n))
    for kernel in ("ones3", "ones5"):
        case("morphologyEx", [A(name), cv2.MORPH_CLOSE, A(kernel), 2],
             lambda m, op, k, n: cv2.morphologyEx(m, op, k, iterations=n))
for kernel, iterations in (("ones3", 4), ("ellipse7", 1)):
    case("dilate", [T("mask_tile", 800, 900), A(kernel), iterations], lambda m, k, n: cv2.dilate(m, k, iterations=n))
case("morphologyEx", [T("mask_tile", 800, 900), cv2.MORPH_CLOSE, A("ones5"), 2],
     lambda m, op, k, n: cv2.morphologyEx(m, op, k, iterations=n))
for name in ("gray", "gray_picture", "gray_row", "gray_pixel", "mask_empty", "mask_full"):
    case("threshold", [A(name), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU], cv2.threshold)
    for low, high in ((50, 150), (30, 100), (40, 120), (10, 30), (52, 104)):
        case("Canny", [A(name), low, high], cv2.Canny)
case("threshold", [T("gray_picture", 768, 896), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU], cv2.threshold)
for low, high in ((50, 150), (10, 30)):
    case("Canny", [T("gray_picture", 768, 896), low, high], cv2.Canny)

# ---- arrays ----


def border(src, top, bottom, left, right, kind, value):
    return cv2.copyMakeBorder(src, top, bottom, left, right, kind, value=value)


for name in ("mask_blobs", "gray_pixel", "gray_row"):
    for pad in (1, 4):
        case("copyMakeBorder", [A(name), pad, pad, pad, pad, cv2.BORDER_CONSTANT, 0], border)
case("copyMakeBorder", [A("noise"), 1, 2, 3, 4, cv2.BORDER_CONSTANT, (9, 8, 7)], border)
for name in ("noise", "row", "pixel", "gray", "rgba"):
    for code in (cv2.ROTATE_90_CLOCKWISE, cv2.ROTATE_90_COUNTERCLOCKWISE):
        case("rotate", [A(name), code], cv2.rotate)
for code in (cv2.ROTATE_90_CLOCKWISE, cv2.ROTATE_90_COUNTERCLOCKWISE):
    case("rotate", [T("base", 1030, 777), code], cv2.rotate)
for name in ("noise", "pixel", "rgba"):
    case("split", [A(name)], cv2.split)
    for c in range(inputs[name].shape[2]):
        put(f"{name}_{c}", inputs[name][..., c])
    case("merge", [[A(f"{name}_{c}").key for c in range(inputs[name].shape[2])]],
         lambda planes: cv2.merge([inputs[p["a"]] for p in planes]))
put("blurred", cv2.GaussianBlur(inputs["picture"], (0, 0), 1.1))
put("u16_blurred", cv2.GaussianBlur(inputs["u16_3"], (0, 0), 1.1))
put("noise2", noise((37, 53, 3)))
for a, b in (("picture", "blurred"), ("noise", "noise2"), ("u16_3", "u16_blurred")):
    case("addWeighted", [A(a), 1.0 + 0.32, A(b), -0.32, 0], cv2.addWeighted)
case("addWeighted", [T("base", 600, 777), 1.0 + 0.32, T("noise", 600, 777), -0.32, 0], cv2.addWeighted)
put("gray2", noise((41, 67)))
case("bitwise_or", [A("gray"), A("gray2")], cv2.bitwise_or)

# ---- drawing ----


def drawn(fn):
    def call(image, *args):
        fn(image, *args)
        return image
    return call


put("canvas", np.full((120, 150, 3), 40, np.uint8))
put("canvas4", np.zeros((90, 110, 4), np.uint8))
put("canvas1", np.zeros((100, 130), np.uint8))
POLYGONS = [
    [[[10, 10], [60, 15], [40, 70]]],
    [[[-20, -15], [80, 30], [200, 160], [5, 95]]],
    [[[20, 20], [100, 20], [100, 80], [20, 80]], [[40, 40], [80, 40], [80, 60], [40, 60]]],
    [[[10, 10], [90, 90], [90, 10], [10, 90]]],
    [[[5, 5], [5, 5], [5, 5]]],
    [[[7, 3], [70, 3], [7, 3]]],
    [[[-50, -50], [-10, -60], [-20, -5]]],
    [[[-30000, 40], [30000, 41], [30000, 60], [-30000, 50]]],
    [rng.integers(-30, 160, (25, 2)).tolist()],
]


def fill(image, polygons, color):
    cv2.fillPoly(image, [np.array(p, np.int32) for p in polygons], color)
    return image


for polygons in POLYGONS:
    pts = [np.array(p).ravel().tolist() for p in polygons]
    for name, color in (("canvas1", 255), ("canvas4", (10, 20, 30, 200)), ("canvas", (1, 2, 3))):
        case("fillPoly", [A(name), {"polygons": pts}, color],
             lambda image, _p, c, polygons=polygons: fill(image, polygons, c), copies=True)
for name in ("mask_nested", "mask_blobs", "mask_dense"):
    found = cv2.findContours(inputs[name], cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)[0]
    case("drawContours", [A("canvas"), {"polygons": [c.ravel().tolist() for c in found]}, -1, (0, 0, 0), 1],
         lambda image, _p, i, c, t, found=found: cv2.drawContours(image, found, i, c, t), copies=True)
for center, radius, thickness in (((60, 50), 15, -1), ((60, 50), 15, 2), ((2, 118), 15, -1), ((149, 0), 15, 2)):
    case("circle", [A("canvas"), center, radius, (60, 20, 220), thickness], drawn(cv2.circle), copies=True)
for center, radius in (((50, 40), 0), ((50, 40), 1), ((0, 99), 8), ((120, 60), 37)):
    case("circle", [A("canvas1"), center, radius, 1, -1], drawn(cv2.circle), copies=True)
for pt1, pt2, thickness in (((10, 10), (90, 60), 1), ((10, 10), (10, 10), 7), ((0, 99), (129, 0), 16),
                            ((5, 50), (120, 52), 3), ((60, 0), (61, 99), 40), ((10, 90), (100, 5), 2)):
    case("line", [A("canvas1"), pt1, pt2, 1, thickness, cv2.LINE_8], drawn(cv2.line), copies=True)
case("line", [A("canvas"), (3, 4), (140, 100), (0, 255, 0), 2], drawn(cv2.line), copies=True)
for pt1, pt2, color, thickness, kind in (
    ((10, 12), (70, 60), (0, 0, 0), 3, cv2.LINE_AA), ((10, 12), (70, 60), (0, 255, 255), 1, cv2.LINE_AA),
    ((0, 0), (149, 119), (0, 0, 0), 3, cv2.LINE_AA), ((20, 20), (40, 33), (9, 99, 199), -1, cv2.LINE_AA),
    ((5, 7), (30, 100), (0, 255, 0), 1, cv2.LINE_8),
):
    case("rectangle", [A("canvas"), pt1, pt2, color, thickness, kind], drawn(cv2.rectangle), copies=True)
for at, size in (((50, 50), 10), ((1, 119), 14), ((149, 60), 7)):
    case("drawMarker", [A("canvas"), at, (0, 255, 0), cv2.MARKER_CROSS, size, 1], drawn(cv2.drawMarker), copies=True)
for text, org, scale, color, thickness, kind in (
    ("1", (30, 40), 1.2, (0, 0, 255), 3, cv2.LINE_8), ("4", (120, 100), 1.2, (0, 0, 255), 3, cv2.LINE_8),
    ("White (TL)", (5, 60), 0.8, (0, 0, 0), 2, cv2.LINE_8), ("Yellow (BL)", (40, 118), 0.8, (0, 0, 0), 2, cv2.LINE_8),
    ("17", (12, 30), 0.45, (0, 0, 0), 3, cv2.LINE_AA), ("24", (12, 30), 0.45, (255, 255, 255), 1, cv2.LINE_AA),
    ("0123456789", (-5, 14), 0.45, (255, 255, 255), 1, cv2.LINE_AA),
):
    case("putText", [A("canvas"), text, org, cv2.FONT_HERSHEY_SIMPLEX, scale, color, thickness, kind],
         drawn(cv2.putText), copies=True)

# ---- geometry ----

QUADS = [
    [[12.5, 9.25], [140.75, 15.5], [130.0, 110.25], [8.0, 99.5]],
    [[0, 0], [159, 0], [159, 127], [0, 127]],
    [[-10.5, 4], [170, -8], [150, 150], [20, 120]],
    [[30, 100], [25, 20], [120, 30], [135, 115]],
]
TARGETS = [(160, 128), (216, 144), (97, 61)]


def quad(points) -> np.ndarray:
    return np.array(points, np.float32)


put("photo_u16", inputs["photo"][:64, :80].astype(np.uint16) * 257)
for i, points in enumerate(QUADS):
    w, h = TARGETS[i % 3]
    target = [[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]]
    put(f"quad_{i}", quad(points).ravel())
    put(f"target_{i}", quad(target).ravel())
    case("getPerspectiveTransform", [A(f"quad_{i}"), A(f"target_{i}")],
         lambda a, b: cv2.getPerspectiveTransform(a.reshape(4, 2), b.reshape(4, 2)), level="matrix")
    put(f"matrix_{i}", cv2.getPerspectiveTransform(quad(points), quad(target)).ravel())
    for name in ("photo", "photo_u16"):
        for mode in (cv2.BORDER_CONSTANT, cv2.BORDER_REPLICATE):
            case("warpPerspective", [A(name), A(f"matrix_{i}"), (w, h), cv2.INTER_LINEAR, mode],
                 lambda s, m, size, flags, mode: cv2.warpPerspective(
                     s, m.reshape(3, 3), size, flags=flags, borderMode=mode))
put("quad_large", quad([[100.5, 60], [1300, 90.5], [1250, 980], [40, 1000]]).ravel())
put("target_large", quad([[0, 0], [999, 0], [999, 999], [0, 999]]).ravel())
put("matrix_large", cv2.getPerspectiveTransform(
    inputs["quad_large"].reshape(4, 2), inputs["target_large"].reshape(4, 2)).ravel())
for mode in (cv2.BORDER_CONSTANT, cv2.BORDER_REPLICATE):
    case("warpPerspective", [T("base", 1030, 1400), A("matrix_large"), (1000, 1000), cv2.INTER_LINEAR, mode],
         lambda s, m, size, flags, mode: cv2.warpPerspective(s, m.reshape(3, 3), size, flags=flags, borderMode=mode))

shapes = [quad(q) for q in QUADS]
for name in ("mask_nested", "mask_blobs", "mask_dense"):
    found = cv2.findContours(inputs[name], cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[0]
    shapes += sorted(found, key=len, reverse=True)[:6]
shapes += [np.array([[[4, 5]]], np.int32), np.array([[[4, 5]], [[9, 1]]], np.int32),
           np.array([[[0, 0]], [[5, 0]], [[9, 0]]], np.int32)]
for i, shape in enumerate(shapes):
    put(f"shape_{i}", shape.ravel())

    def as_points(p):
        return p.reshape(-1, 1, 2)

    case("contourArea", [A(f"shape_{i}")], lambda p: cv2.contourArea(as_points(p)))
    for closed in (True, False):
        case("arcLength", [A(f"shape_{i}"), closed], lambda p, c: cv2.arcLength(as_points(p), c), level="length")
    for eps in (1.0, 0.035 * cv2.arcLength(as_points(shape), True)):
        case("approxPolyDP", [A(f"shape_{i}"), eps, True], lambda p, e, c: cv2.approxPolyDP(as_points(p), e, c))
    case("minAreaRect", [A(f"shape_{i}")], lambda p: cv2.minAreaRect(as_points(p)), level="box")
    case("boxPoints", [cv2.minAreaRect(as_points(shape))], cv2.boxPoints, level="box")

# ---- image files ----

def blob(name: str, data: bytes) -> str:
    put(name, np.frombuffer(data, np.uint8))
    return name


def pil(image: Image.Image, fmt: str, **options) -> bytes:
    stream = io.BytesIO()
    image.save(stream, fmt, **options)
    return stream.getvalue()


small = inputs["photo"][:40, :56]
alpha = np.dstack([small, np.linspace(0, 255, 40 * 56).reshape(40, 56).astype(np.uint8)])
rgb, rgba_image = Image.fromarray(small), Image.fromarray(alpha, "RGBA")
files = {
    "png_rgb": pil(rgb, "PNG"), "png_rgba": pil(rgba_image, "PNG"), "png_gray": pil(rgb.convert("L"), "PNG"),
    "png_palette": pil(rgb.quantize(16), "PNG"), "png_palette_alpha": pil(rgb.quantize(16), "PNG", transparency=3),
    "png_1bit": pil(rgb.convert("1"), "PNG"), "png_la": pil(rgba_image.convert("LA"), "PNG"),
    "jpeg_420": pil(rgb, "JPEG", quality=85), "jpeg_444": pil(rgb, "JPEG", quality=95, subsampling=0),
    "jpeg_422": pil(rgb, "JPEG", quality=80, subsampling=1),
    "jpeg_progressive": pil(rgb, "JPEG", quality=75, progressive=True),
    "jpeg_gray": pil(rgb.convert("L"), "JPEG"), "jpeg_cmyk": pil(rgb.convert("CMYK"), "JPEG"),
    "tiff_raw": pil(rgb, "TIFF"), "tiff_lzw": pil(rgb, "TIFF", compression="tiff_lzw"),
    "tiff_deflate": pil(rgba_image, "TIFF", compression="tiff_adobe_deflate"),
    "tiff_packbits": pil(rgb.convert("L"), "TIFF", compression="packbits"),
    "tiff_jpeg": pil(rgb, "TIFF", compression="jpeg"),
    "tiff_float": pil(Image.fromarray(inputs["f32_1"]), "TIFF"),
    "bmp": pil(rgb, "BMP"), "bmp_palette": pil(rgb.quantize(16), "BMP"), "bmp_rgba": pil(rgba_image, "BMP"),
    "webp": pil(rgb, "WEBP", quality=80), "webp_lossless": pil(rgba_image, "WEBP", lossless=True),
    "webp_alpha": pil(rgba_image, "WEBP", quality=70),
    "gif": pil(rgb.quantize(32), "GIF"), "ppm": pil(rgb, "PPM"), "jp2": pil(rgb, "JPEG2000"),
    "truncated_png": pil(rgb, "PNG")[:900], "truncated_jpeg": pil(rgb, "JPEG")[:700],
    "not_an_image": b"This is not an image file.",
}
for orientation in (3, 6, 8, 5):
    exif = Image.Exif()
    exif[0x0112] = orientation
    files[f"jpeg_exif_{orientation}"] = pil(rgb, "JPEG", exif=exif.tobytes())
    if orientation == 6:
        files["png_exif_6"] = pil(rgb, "PNG", exif=exif.tobytes())
        files["webp_exif_6"] = pil(rgb, "WEBP", exif=exif.tobytes())
        files["tiff_exif_6"] = pil(rgb, "TIFF", exif=exif)
for name, array in (("png16_gray", inputs["u16_1"]), ("png16_rgb", inputs["u16_3"]), ("png16_rgba", inputs["u16_4"])):
    files[name] = cv2.imencode(".png", array)[1].tobytes()
files["tiff16_rgb"] = cv2.imencode(".tiff", inputs["u16_3"])[1].tobytes()
files["hdr"] = cv2.imencode(".hdr", inputs["f32_3"])[1].tobytes()


def decode(data, flags):
    image = cv2.imdecode(data, flags)
    return image if image is not None else "None"


for name, data in files.items():
    blob(f"file_{name}", data)
    for flags in (cv2.IMREAD_COLOR, cv2.IMREAD_UNCHANGED):
        case("imdecode", [A(f"file_{name}"), flags], decode)
put("file_empty", np.zeros(0, np.uint8))
case("imdecode", [A("file_empty"), cv2.IMREAD_COLOR], decode)  # cv2.error

for name in ("photo", "gray_picture", "rgba", "u16_3", "pixel"):
    case("imencode", [".png", A(name), []], cv2.imencode)
for quality in (95, 85, 60):
    for name in ("photo", "gray_picture", "pixel"):
        case("imencode", [".jpg", A(name), [cv2.IMWRITE_JPEG_QUALITY, quality]], cv2.imencode)
case("imencode", [".png", T("base", 600, 777), []], cv2.imencode)
case("imencode", [".jpg", T("base", 600, 777), [cv2.IMWRITE_JPEG_QUALITY, 85]], cv2.imencode)

save_npz(OUT / "inputs.npz", **inputs)
save_npz(OUT / "outputs.npz", **outputs)
OUT.mkdir(parents=True, exist_ok=True)
body = ",\n".join(json.dumps(c, ensure_ascii=False, allow_nan=False) for c in cases)
(OUT / "cases.json").write_text(
    '{"opencv": %s,\n"threads": %d,\n"variants": %s,\n"cases": [\n%s\n]}\n'
    % (json.dumps(cv2.__version__), cv2.getNumThreads(), json.dumps(variants), body), encoding="utf-8")
print(len(cases), "cases;", "differences:", json.dumps(variants, indent=1))
for path in sorted(OUT.iterdir()):
    print(path.name, path.stat().st_size)
