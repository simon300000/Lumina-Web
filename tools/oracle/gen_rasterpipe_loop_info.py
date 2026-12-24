# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the keychain loop on 2D previews: _calculate_loop_info in s05_preview_generation.py,
and draw_keychain_footprint and _draw_loop_on_canvas in p06_bed_rendering.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_loop_info.py

Runs upstream e31d78c8 with synthetic input. Writes tests/fixtures/rasterpipe/loop_info/: cases.json and
arrays.npz. {"array": key, "dtype": type} refers to an array; bool arrays are stored as 0 and 1.
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest
from PIL import Image

deterministic()

from core.geometry_utils import keychain_loop_footprint
from core.outline_geometry import dilate_raster_outline
from core.pipeline import p06_bed_rendering as p06
from core.pipeline import s05_preview_generation as s05

OUT = FIXTURES / "rasterpipe" / "loop_info"
arrays: dict[str, np.ndarray] = {}


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else a
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored))
    return {"array": key, "dtype": a.dtype.name}


def outcome(call) -> dict[str, Any]:
    try:
        return {"result": call()}
    except Exception as error:
        return {"error": {"type": type(error).__name__, "message": str(error)}}


def number(value: Any) -> Any:
    """Floats that JSON cannot hold."""
    return str(value) if isinstance(value, float) and not np.isfinite(value) else value


def infos() -> list[dict[str, Any]]:
    y, x = np.mgrid[0:60, 0:80]
    rng = np.random.default_rng(40)
    masks = {
        "rectangle": (y > 9) & (y < 50) & (x > 9) & (x < 70),
        "two bars": ((y > 10) & (y < 14)) | ((y > 40) & (y < 44)),  # the middle is equally far from both
        "columns": (x % 20 < 3) & (y > 5),
        "empty": x < 0,
    }
    materials = {
        "one": np.full((60, 80, 5), 3, dtype=np.int32),
        "only 0 and -1": np.where(rng.random((60, 80, 5)) < 0.5, 0, -1).astype(np.int32),
        "few": rng.integers(-1, 4, (60, 80, 5)).astype(np.int32),
        "equal counts": np.broadcast_to(np.array([2, 1, 4, 3, 0]), (60, 80, 5)).astype(np.int64),
        # More than 16 materials: NumPy's argsort is not stable here.
        "many": rng.permutation(60 * 80 * 5).reshape(60, 80, 5).astype(np.int64) % 24,
        "int8": rng.integers(-1, 8, (60, 80, 5)).astype(np.int8),
    }
    backing = (y > 4) & (y < 58) & (x > 3) & (x < 76)
    envelopes = {"backing": backing | masks["rectangle"], "padded": np.pad(backing, 6), "framed": dilate_raster_outline(masks["rectangle"], 9)[0]}
    cases: list[dict[str, Any]] = []

    def add(mask: str, material: str, **options: Any) -> None:
        loop_pos = options.pop("loop_pos", None)
        envelope = options.pop("envelope", None)
        framed = options.pop("framed", False)
        scale = options.pop("scale", 0.1)
        result = outcome(lambda: s05._calculate_loop_info(
            loop_pos, 4.0, 8.0, 2.5, masks[mask], materials[material], 80, 60, scale,
            envelope=envelopes[envelope] if envelope else None, framed=framed, **options))
        cases.append({
            "mask": mask, "material": material, "loop_pos": None if loop_pos is None else list(map(number, loop_pos)),
            "scale": scale, "envelope": envelope, "framed": framed, "options": {k: number(v) for k, v in options.items()}, **result})

    for mask in masks:
        for material in materials:
            add(mask, material)
            add(mask, material, loop_pos=(40, 27))
    for point in [(0, 0), (79.99, 59.99), (-5, -5), (500, 500), (15.9, 20.9), (-0.9, -0.9), (10, 0), (31, 59),
                  (float("nan"), 1.0), (1.0, float("inf"))]:
        for mask in ("rectangle", "two bars", "columns"):
            add(mask, "many", loop_pos=point, offset_x=0.25, offset_y=-1.5)
    for preset in ("top-left", "top-right", "left-center", "right-center", "bottom-center", "other"):
        add("rectangle", "many", position_preset=preset, angle_deg=30.0)
        add("rectangle", "few", position_preset=preset, offset_x=100.0, offset_y=-100.0, envelope="backing")
        add("rectangle", "many", position_preset=preset, angle_deg=30.0, envelope="framed", framed=True)
        add("rectangle", "few", position_preset=preset, offset_y=1.0, envelope="padded", scale=0.42)
    add("rectangle", "many", scale=0.42, envelope="backing")
    for point in [(0, 0), (79.99, 59.99), (-5, 200.5), (31.25, 9.75)]:
        add("rectangle", "many", loop_pos=point, offset_x=0.25, offset_y=-1.5, framed=True)
        add("empty", "many", loop_pos=point, framed=True)
    return cases, masks, materials, envelopes


def drawings() -> list[dict[str, Any]]:
    y, x = np.mgrid[0:90, 0:120]
    background = np.stack([x * 2, y * 2, (x + y) % 256, (x * 3) % 256], axis=2).astype(np.uint8)
    cases = []
    for name, size, angle, origin, scale, color in [
        ("opaque", (4.0, 8.0, 2.5), 0.0, (60, 70), 5.0, (220, 60, 60, 255)),
        ("translucent", (4.0, 8.0, 2.5), 33.0, (60.5, 60.25), 4.7, (220, 60, 60, 200)),
        ("clipped top left", (6.0, 10.0, 3.0), -70.0, (3, 8), 6.0, (1, 2, 3, 128)),
        ("clipped bottom right", (6.0, 10.0, 3.0), 200.0, (118.2, 86.4), 6.0, (9, 250, 30, 77)),
        ("outside", (4.0, 8.0, 2.5), 0.0, (500, -300), 5.0, (1, 2, 3, 255)),
        ("smaller than a pixel", (4.0, 8.0, 2.5), 10.0, (50.3, 40.6), 0.05, (255, 255, 255, 255)),
        ("invisible", (4.0, 8.0, 2.5), 0.0, (60, 70), 5.0, (220, 60, 60, 0)),
    ]:
        image = Image.fromarray(background.copy(), mode="RGBA")
        p06.draw_keychain_footprint(image, keychain_loop_footprint(*size, 0, 0, angle), origin, scale, color)
        cases.append({"fn": "footprint", "name": name, "size": size, "angle": angle, "origin": origin,
                      "scale": scale, "color": color, "background": ref(background), "result": ref(np.array(image))})
    for name, position, options in [
        ("defaults", (30, 20), {}),
        ("scaled", (200, 150), {"ppm": 4.0, "img_offset": (12.5, 9), "mm_per_px": 0.1}),
        ("at the origin", (0, 0), {"ppm": 5.0, "img_offset": (60, 80), "mm_per_px": 0.42}),
    ]:
        image = Image.fromarray(background.copy(), mode="RGBA")
        result = p06._draw_loop_on_canvas(image, position, 4.0, 8.0, 2.5, 45.0, {}, 15, **options)
        assert result is image
        cases.append({"fn": "canvas", "name": name, "position": position, "margin": 15, "options": options,
                      "background": ref(background), "result": ref(np.array(image))})
    return cases


def main() -> None:
    info, masks, materials, envelopes = infos()
    drawn = drawings()
    save_json(OUT / "cases.json", {
        "masks": {k: ref(v) for k, v in masks.items()}, "materials": {k: ref(v) for k, v in materials.items()},
        "envelopes": {k: ref(v) for k, v in envelopes.items()}, "infos": info, "drawings": drawn})
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="Upstream e31d78c8 results for synthetic input (formulas and a fixed seed)",
                   license="AGPL-3.0-only")
    print(len(info), "infos,", len(drawn), "drawings,", (OUT / "arrays.npz").stat().st_size, "bytes")
    print("errors:", sorted({f"{c['error']['type']}: {c['error']['message']}" for c in info if "error" in c}))
    print("colours:", sorted({c["result"]["color_id"] for c in info if c.get("result")}),
          "without a result:", sum("result" in c and c["result"] is None for c in info))


if __name__ == "__main__":
    main()
