# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/keychain_attachment.py and api/workers/keychain.py. validate_keychain_export is in
gen_rasterpipe_loop_mesh.py and gen_keychain_fit.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_attachment.py

Runs upstream e31d78c8 with synthetic masks and shapes. Writes tests/fixtures/rasterpipe/attachment/:
  cases.json  "footprints" of masks, results or errors of "raster" and "vector" placements, "keychain_body" with
              outlines, and "worker" results of worker_keychain_anchor
  arrays.npz  the masks (uint8, 0 or 1)
"""
from __future__ import annotations

from types import SimpleNamespace
from typing import Any, Callable

import numpy as np
import shapely
from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest
from shapely.geometry import MultiPolygon, Polygon, box

deterministic()

from api.workers.keychain import worker_keychain_anchor
from core import keychain_attachment as attachment
from core.vector_structure import resolve_structure_plan

OUT = FIXTURES / "rasterpipe" / "attachment"
PRESETS = ["top-left", "top-center", "top-right", "left-center", "right-center", "bottom-center", "unknown"]
PROFILES = [(4.0, 8.0, 2.5, 0.0), (4.0, 8.0, 2.5, 33.0), (3.0, 4.0, 1.5, 180.0), (10.0, 14.0, 6.0, -45.0)]


def masks() -> dict[str, np.ndarray]:
    y, x = np.mgrid[0:60, 0:80]
    rect = (y > 4) & (y < 55) & (x > 6) & (x < 73)
    radius = np.hypot(x - 40, y - 30)
    far_y, far_x = np.mgrid[0:300, 0:400]
    return {
        "full": np.ones((30, 40), bool),
        "rectangle": rect,
        "disk": radius < 25,
        "ring": (radius < 28) & (radius > 15),
        "bay": rect & ~((x > 25) & (x < 55) & (y < 35)),
        "small hole": rect & ~((x > 38) & (x < 43) & (y > 10) & (y < 14)),
        "one pixel": (y == 20) & (x == 30),
        "thin line": (y == 20) & (x > 5) & (x < 70),
        "diagonal": np.abs(x - y - 10) < 2,
        "two islands": ((x < 15) | (x > 64)) & (y > 10) & (y < 50),
        "stripes": (y // 4) % 2 == 0,
        # The middle of the top is far from both islands, so the search window has to grow.
        "far islands": ((far_x < 12) | (far_x > 387)) & (far_y > 140) & (far_y < 160),
        "empty": np.zeros((10, 12), bool),
    }


def outcome(call: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"result": call()}
    except Exception as error:
        return {"error": {"type": type(error).__name__, "message": str(error)}}


def main() -> None:
    footprints, raster, vector = [], [], []
    all_masks = masks()
    for name, mask in all_masks.items():
        if mask.any():
            shape = attachment._raster_footprint(mask, 3, 5)
            parts = list(shapely.get_parts(shape))
            footprints.append({
                "mask": name, "area": float(shape.area), "parts": len(parts),
                "holes": sum(len(p.interiors) for p in parts), "bounds": list(shape.bounds)})
        for p, profile in enumerate(PROFILES):
            for preset in PRESETS if p == 0 else ("top-center", "left-center"):
                scale = 0.1 if p < 3 else 0.42
                raster.append({
                    "mask": name, "scale": [scale, scale], "profile": profile, "preset": preset,
                    **outcome(lambda: attachment.solve_raster_loop(
                        mask, scale, scale, attachment.LoopProfile(*profile), preset))})
    raster.append({
        "mask": "bay", "scale": [0.5, 0.25], "profile": PROFILES[0], "preset": "top-right",
        **outcome(lambda: attachment.solve_raster_loop(
            all_masks["bay"], 0.5, 0.25, attachment.LoopProfile(*PROFILES[0]), "top-right"))})

    for name in ("rectangle", "ring", "bay", "two islands", "one pixel", "empty"):
        for p, (scale, width) in enumerate(((0.1, 2.0), (0.42, 1.05), (0.4, 0.1), (0.1, 0.25))):
            for preset in PRESETS[:4]:
                raster.append({
                    "mask": name, "scale": [scale, scale], "profile": PROFILES[p], "preset": preset, "outline_width": width,
                    **outcome(lambda: attachment.solve_raster_loop(
                        all_masks[name], scale, scale, attachment.LoopProfile(*PROFILES[p]), preset, outline_width=width))})

    square = [(0, 0), (30, 0), (30, 20), (0, 20)]
    shapes = {
        "square": Polygon(square),
        "hole": Polygon(square, [[(10, 12), (20, 12), (20, 18), (10, 18)]]),
        "notch": Polygon([(0, 0), (30, 0), (30, 20), (17, 20), (17, 8), (13, 8), (13, 20), (0, 20)]),
        "triangle": Polygon([(0, 0), (25, 3), (9, 17)]),
        "islands": MultiPolygon([box(0, 0, 5, 5), box(60, 10, 66, 18)]),
        "tiny": box(0, 0, 0.1, 0.1),
        "empty": Polygon(),
    }
    for name, body in shapes.items():
        for p, profile in enumerate(PROFILES):
            for preset in PRESETS if p == 0 else ("top-center", "left-center"):
                vector.append({
                    "body": name, "profile": profile, "preset": preset,
                    **outcome(lambda: attachment.solve_vector_loop(
                        body, attachment.LoopProfile(*profile), preset))})
    keychain_bodies = []
    for name in ("square", "hole", "notch", "triangle", "islands"):
        for widths in ((0.0, None), (1.5, None), (1.5, 0.0), (0.0, 1.0)):
            analysis = SimpleNamespace(silhouette=shapes[name], clipped_shapes=[], matched_shapes=[], scale_factor=1.0,
                                       svg_coordinate_domain=None, structure_plan=None)
            if widths != (0.0, None):
                analysis.structure_plan = resolve_structure_plan(analysis, *widths)
            body = attachment.vector_keychain_body(analysis)
            keychain_bodies.append({"body": name, "widths": widths, "bounds": list(body.bounds), "area": body.area})

    work = DATA / "attachment"
    work.mkdir(parents=True, exist_ok=True)
    worker = []
    paths = {}
    for name in ("rectangle", "disk", "two islands", "small hole", "far islands", "empty"):
        paths[name] = str(work / f"{name}.npy")
        np.save(paths[name], all_masks[name])
    for name in ("square", "triangle"):
        paths[name] = str(work / f"{name}.npy")
        np.save(paths[name], np.frombuffer(shapely.to_wkb(shapes[name]), dtype=np.uint8))
    for path, backing, unit, extra in (
        ("two islands", None, None, {}), ("two islands", "rectangle", None, {}),
        ("two islands", None, None, {"outline_width": 1.5}), ("two islands", "rectangle", None, {"outline_width": 2.0}),
        ("square", None, 0.5, {}), ("square", None, 0.5, {"outline_width": 2.0}),
        ("triangle", None, 1.0, {"outline_width": 1.0, "preview_mask_path": "disk", "use_raster_preview_center": True}),
        ("triangle", "rectangle", 1.0, {"preview_mask_path": "small hole", "use_raster_preview_center": True}),
        ("triangle", "far islands", 1.0, {"preview_mask_path": "disk", "use_raster_preview_center": True}),
        ("triangle", "two islands", 1.0, {"use_raster_preview_center": True}),
        ("triangle", None, 1.0, {"use_raster_preview_center": True}),
        ("triangle", None, 1.0, {"preview_mask_path": "empty", "use_raster_preview_center": True}),
        ("triangle", None, 1.0, {"preview_mask_path": "disk"}),
    ):
        call = {**extra, **({"preview_mask_path": paths[extra["preview_mask_path"]]} if "preview_mask_path" in extra else {})}
        worker.append({"path": path, "backing": backing, "unit": unit, "options": extra,
                       **outcome(lambda: worker_keychain_anchor(paths[path], backing and paths[backing], 0.2, unit,
                                                                attachment.LoopProfile(*PROFILES[1]), "top-right", **call))})
    bodies = {name: [[list(ring.coords) for ring in (p.exterior, *p.interiors)]
                     for p in shapely.get_parts(shape) if not p.is_empty] for name, shape in shapes.items()}

    save_npz(OUT / "arrays.npz", **{name.replace(" ", "_"): mask.astype(np.uint8) for name, mask in all_masks.items()})
    save_json(OUT / "cases.json", {"bodies": bodies, "footprints": footprints, "raster": raster, "vector": vector,
                                  "keychain_body": keychain_bodies, "worker": worker})
    write_manifest(OUT, source="Upstream e31d78c8 results for synthetic masks and shapes (formulas)",
                   license="AGPL-3.0-only")
    for group, entries in (("raster", raster), ("vector", vector)):
        errors = {f"{e['error']['type']}: {e['error']['message']}" for e in entries if "error" in e}
        print(group, len(entries), "cases,", sum("error" in e for e in entries), "errors", errors)
    print(len(footprints), "footprints,", len(keychain_bodies), "bodies,", [w.get("result", w.get("error")) for w in worker])


if __name__ == "__main__":
    main()
