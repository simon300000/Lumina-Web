# SPDX-License-Identifier: AGPL-3.0-only
"""References for Pillow's Image.quantize() (median cut, and to a palette without dithering).

    tools/oracle/run.sh python tools/oracle/gen_pillow_quantize.py

Writes tests/fixtures/numerics/pillow_quantize.npz: <case>_rgb, and for each number of colours <case>_<colors>_codes,
_palette and _mapped (the image of the case, mapped to _half, the palette of its first half).
Writes pillow_quantize.json beside it: digests for a large image that the test makes again.
"""
from __future__ import annotations

import numpy as np
from oracle_common import FIXTURES, array_digest, save_json, save_npz
from PIL import Image

rng = np.random.default_rng(13)
yy, xx = np.mgrid[:90, :120]
smooth = np.stack([xx * 2, yy * 2.5, (xx + yy) * 1.2], axis=2).astype(np.uint8)
images = {
    "gradient": smooth,
    "noise": rng.integers(0, 256, (80, 100, 3), dtype=np.uint8),
    "photo": np.clip(np.stack([128 + 100 * np.sin(xx / 17 + c) * np.cos(yy / (11 + c)) for c in range(3)], axis=2)
                     + rng.normal(0, 9, (90, 120, 3)), 0, 255).astype(np.uint8),
    # Many equal counts and values, which show the order of the hash table and the merge sort.
    "ties": rng.permutation(np.repeat(np.stack(np.meshgrid(*[np.arange(0, 256, 51)] * 3), axis=-1).reshape(-1, 3), 4, axis=0)
                            ).reshape(24, 36, 3).astype(np.uint8),
    "gray": np.repeat((xx[..., None] * 2).astype(np.uint8), 3, axis=2),
    "two": np.where((xx + yy)[..., None] % 7 < 3, np.uint8([200, 30, 40]), np.uint8([10, 90, 250])),
    "one": np.full((5, 7, 3), 77, np.uint8),
    # More than 65536 different colours, so that low bits are dropped.
    "many": np.stack([np.arange(70000) % 256, np.arange(70000) // 256, np.arange(70000) * 7 % 256], axis=1)
            .reshape(200, 350, 3).astype(np.uint8),
}
arrays = {}
for name, rgb in images.items():
    rgb = np.ascontiguousarray(rgb)
    arrays[f"{name}_rgb"] = rgb
    for colors in (2, 5, 24, 48, 64, 256):
        image = Image.fromarray(rgb)
        quantized = image.quantize(colors=colors)
        half = Image.fromarray(rgb[: (len(rgb) + 1) // 2]).quantize(colors=colors)
        key = f"{name}_{colors}"
        arrays[f"{key}_codes"] = np.asarray(quantized)
        arrays[f"{key}_palette"] = np.array(quantized.getpalette(), np.uint8)
        arrays[f"{key}_mapped"] = np.asarray(image.quantize(palette=half, dither=Image.Dither.NONE))
        arrays[f"{key}_half"] = np.array(half.getpalette(), np.uint8)
save_npz(FIXTURES / "numerics" / "pillow_quantize.npz", **arrays)

# 420000 different colours: three low bits are dropped.
colors = (np.arange(420_000, dtype=np.uint64) * 2654435761 % 2**32 >> 8).astype(np.uint32)
rgb = np.stack([colors >> 16, colors >> 8 & 255, colors & 255], axis=1).astype(np.uint8).reshape(600, 700, 3)
large = {}
for colors in (24, 64):
    quantized = Image.fromarray(rgb).quantize(colors=colors)
    large[colors] = {"codes": array_digest(np.asarray(quantized)), "palette": quantized.getpalette()}
save_json(FIXTURES / "numerics" / "pillow_quantize.json", {"rgb": array_digest(rgb), "colors": large})
