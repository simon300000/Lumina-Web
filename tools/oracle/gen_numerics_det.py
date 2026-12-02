# SPDX-License-Identifier: AGPL-3.0-only
"""numpy.linalg.det of the 3x3 matrices that trimesh's flips_winding() gets from the product.

    tools/oracle/run.sh python tools/oracle/gen_numerics_det.py <geos cases.json> <geos limits cases.json>

The two arguments are read-only copies of files of branch geos (made with git show):
    2cddb2842e60a875abc86214293598d62b732b0d:tests/fixtures/vector_edges/cases.json
    5e225e03b6f8b2c05c6222ab02987f5460c18641:tests/fixtures/vector_limits/cases.json (inf_twice)
All 120 flips_winding cases and inf_twice are calculated again here and must give the same results.

Product cases call product functions (or, where noted, trimesh on a matrix copied from product code)
while a recorder replaces numpy.linalg.det. It keeps what trimesh really passes: type, dtype, shape,
strides, flags and bits, and what the unchanged function returns.

Writes tests/fixtures/numerics/det.json. Floats are written as their bits ("f64:" and 16 hex digits).
No TypeScript is involved. The results of the geos cases were known before this file was written, and
so was that the cofactor formula of geos's trimesh_ops.ts fails 44 of them and inf_twice.
"""
from __future__ import annotations

import hashlib
import json
import struct
import sys
from pathlib import Path
from typing import Any, Callable

import numpy as np
import trimesh
from core import calibration
from core.model_surface import assembly, footprint
from core.model_surface.assembly import OverlaySceneResult
from core.pipeline import s08_auxiliary_meshes, s11_glb_preview
from core.single_stage import kit
from core.vector_mesh_spill import transform_layered_mesh
from oracle_common import FIXTURES, deterministic, save_json
from trimesh import transformations

deterministic()
BLOBS = {
    "cases": ("2cddb2842e60a875abc86214293598d62b732b0d:tests/fixtures/vector_edges/cases.json",
              "8afabb8d7fd3d566657450b6b06afbaefc5dfb8454b8235cab05e6c4d5379e89"),
    "limits": ("5e225e03b6f8b2c05c6222ab02987f5460c18641:tests/fixtures/vector_limits/cases.json", None),
}


def f64(value: Any) -> str:
    return "f64:" + struct.pack(">d", float(value)).hex()


def from_f64(text: str) -> float:
    return struct.unpack(">d", bytes.fromhex(text[4:]))[0]


def cofactor(m: np.ndarray) -> float:
    """The formula of flipsWinding() in geos's trimesh_ops.ts (5e225e03)."""
    (a, b, c), (d, e, f), (g, h, i) = m.tolist()
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)


def result(m: np.ndarray, det: float, flips: bool) -> dict[str, Any]:
    return {"matrix": [f64(v) for v in m.reshape(-1)], "det": f64(det), "flips": flips,
            # For information: whether the current web formula gives another answer
            "cofactor_differs": bool((cofactor(m) < 0.0) != flips)}


# ---------------------------------------------------------------- product cases

real_det = np.linalg.det
calls: list[dict[str, Any]] = []


def recorded_det(a: Any) -> Any:
    det = real_det(a)
    calls.append({"input": a.copy(), "seen": {
        "type": type(a).__name__, "dtype": a.dtype.str, "shape": list(a.shape), "strides": list(a.strides),
        "c_contiguous": bool(a.flags.c_contiguous), "f_contiguous": bool(a.flags.f_contiguous),
        "owns_data": bool(a.flags.owndata), "result_type": type(det).__name__}, "det": float(det)})
    return det


product: list[dict[str, Any]] = []


def run(name: str, source: str, call: Callable[[], Any], note: str = "") -> None:
    calls.clear()
    np.linalg.det = recorded_det
    entry: dict[str, Any] = {"name": name, "source": source, "note": note}
    try:
        with np.errstate(all="ignore"):
            call()
    except Exception as exc:  # noqa: BLE001
        entry["error"] = [type(exc).__name__, str(exc)]
    finally:
        np.linalg.det = real_det
    entry["calls"] = [{**result(c["input"], c["det"], bool(c["det"] < 0.0)), "seen": c["seen"]} for c in calls]
    product.append(entry)


def box(*extents: float) -> trimesh.Trimesh:
    return trimesh.Trimesh(*(getattr(trimesh.creation.box(extents=extents), n) for n in ("vertices", "faces")), process=False)


def scene(mesh: trimesh.Trimesh) -> trimesh.Scene:
    made = trimesh.Scene()
    made.add_geometry(mesh, geom_name="part", node_name="part")
    return made


def overlay() -> OverlaySceneResult:
    return OverlaySceneResult(scene(box(10, 20, 5)), ["part"], {"part": (1, 2, 3)})


mask = np.zeros((12, 12), dtype=bool)
mask[4:8, 4:8] = True
S08 = "s08_auxiliary_meshes._generate_outline_mesh"
run("scale_default", S08, lambda: s08_auxiliary_meshes._generate_outline_mesh(mask, 0.1, 0.2, 0.2, 12),
    "diag(pixel, pixel, layer height) = (0.1, 0.1, default)")
run("scale_smallest_width", S08, lambda: s08_auxiliary_meshes._generate_outline_mesh(mask, 0.5 / 5000, 0.0002, 0.2, 12),
    "target_width_mm 0.5 (the smallest value of the API) over 5000 pixels. Whether 5000 pixels are possible at this "
    "width was not checked.")
run("scale_layer_height_1e-300", "s11_glb_preview._build_backing_plate_mesh",
    lambda: s11_glb_preview._build_backing_plate_mesh(mask, 12, 0.1, np.array([1, 2, 3, 255], np.uint8), layer_height_mm=1e-300),
    "api/schemas/converter.py only requires layer_height_mm > 0 and <= 1. No whole request was run with this value.")
run("scale_layer_height_5e-324", "s11_glb_preview._build_backing_plate_mesh",
    lambda: s11_glb_preview._build_backing_plate_mesh(mask, 12, 0.1, np.array([1, 2, 3, 255], np.uint8), layer_height_mm=5e-324),
    "As above, with the smallest positive number. exp() underflows to 0.")
volume = np.zeros((2, 4, 4), dtype=np.int16)
volume[:, 1:3, 1:3] = 1
run("calibration_scale", "calibration._generate_voxel_mesh (apply_scale)", lambda: calibration._generate_voxel_mesh(volume, 1, 4, 4))
run("mirror_float", "single_stage.kit._apply_face_down_x_mirror",
    lambda: kit._apply_face_down_x_mirror(scene(box(10, 20, 5)), 67.0), "diag(-1, 1, 1), float64")
run("mirror_integer", "recipe_swatch.py:461-466, copied",
    lambda: box(10, 20, 5).apply_transform(np.array([[-1, 0, 0, 67], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])),
    "The product's matrix is int64 if the board width is an int")
run("mirror_spill", "vector_mesh_spill.transform_layered_mesh",
    lambda: transform_layered_mesh(box(10, 20, 5), np.diag([-1.0, 1.0, 1.0, 1.0])))
run("mirror_y", "vector_branch.py:797-799, copied", lambda: box(10, 20, 5).apply_transform(np.diag([1.0, -1.0, 1.0, 1.0])))
run("face_down_pattern", "model_surface/pipeline.py:305-316, copied", lambda: box(10, 20, 5).apply_transform(np.asarray(
    [[-1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 20.0], [0.0, 0.0, -1.0, 5.0], [0.0, 0.0, 0.0, 1.0]], dtype=np.float64)),
    "diag(-1, 1, -1)")
for degrees in ((90.0, 0.0, 0.0), (0.0, 0.0, 180.0), (30.0, 45.0, 60.0), (float("nan"), 0.0, 0.0), (float("inf"), 0.0, 0.0)):
    run("euler_" + "_".join(f"{v:g}" for v in degrees), "model_surface.assembly.apply_model_transform_to_overlay_scene",
        lambda d=degrees: assembly.apply_model_transform_to_overlay_scene(
            overlay(), {"rotation_deg": dict(zip("xyz", d, strict=True))}),
        "" if np.isfinite(degrees[0]) else "The API reads these values with float() and does not reject this one "
        "(api/routers/converter/model_surface.py:428-439). No whole request was run with it.")
run("half_turn_y", "model_surface.assembly.orient_overlay_scene_for_print (rotation_matrix(pi, y))",
    lambda: assembly.orient_overlay_scene_for_print(overlay(), "down"))


def surface(size: tuple[float, float, float], rotation: tuple[float, float, float] | None) -> None:
    model = box(*size)
    if rotation:
        model.apply_transform(transformations.euler_matrix(*np.deg2rad(rotation), axes="sxyz"))
    calls.clear()  # only the surface transform is recorded, not the setup above
    top = box(*size)
    faces = tuple(int(i) for i in np.flatnonzero(top.face_normals[:, 2] > 0.5))
    selected = footprint.build_surface_footprint(model, faces)
    pattern = box(100, 50, 1)
    pattern.apply_transform(assembly._pattern_to_surface_transform(scene(pattern.copy()), selected, 0.4))


SURFACE = "footprint.build_surface_footprint -> assembly._pattern_to_surface_transform"
run("surface_flat", SURFACE, lambda: surface((80, 30, 5), None), "[u*sx, v*sy, n], pattern 100 x 50 mm")
run("surface_tilted", SURFACE, lambda: surface((80, 30, 5), (30, 45, 60)), "As above, on a rotated model")
run("surface_small", SURFACE, lambda: surface((5e-5, 5e-5, 1.0), (30, 45, 60)),
    "Top face 5e-5 x 5e-5 mm: each triangle must have an area above 1e-9 mm2 (footprint.py:46). A larger "
    "pattern would give a smaller determinant, and no smallest value was proven. Only these two "
    "functions ran; limits of later steps (artwork, pocket) were not checked.")
run("surface_too_small", SURFACE, lambda: surface((4e-5, 4e-5, 1.0), (30, 45, 60)),
    "Below that area: build_surface_footprint() reports an error")

# ------------------------------------------------------------------- geos cases

files = {}
for key, argument in zip(BLOBS, sys.argv[1:], strict=True):
    content = Path(argument).read_bytes()
    files[key] = json.loads(content)
    digest = hashlib.sha256(content).hexdigest()
    assert BLOBS[key][1] in (None, digest)
    BLOBS[key] = (BLOBS[key][0], digest)

geos = []
for case in files["cases"]["groups"]["flips_winding"]["cases"]:
    m = np.array([from_f64(v) for v in case["matrix"]]).reshape(3, 3)
    matrix = np.eye(4)
    matrix[:3, :3] = m
    with np.errstate(all="ignore"):
        det, flips = float(np.linalg.det(matrix[:3, :3])), transformations.flips_winding(matrix)
    assert (f64(det), flips) == (case["det"], case["flips"])
    geos.append({**result(m, det, flips), "has_rotation": case["has_rotation"]})
assert len(geos) == 120

(inf_twice,) = [c for c in files["limits"]["identity"]["cases"] if c["name"] == "inf_twice"]
matrix = np.array([from_f64(v) for v in inf_twice["matrix"]]).reshape(4, 4)
with np.errstate(all="ignore"):
    det, flips = float(np.linalg.det(matrix[:3, :3])), transformations.flips_winding(matrix)
assert flips == inf_twice["flipped"]

save_json(FIXTURES / "numerics" / "det.json", {
    "versions": {"numpy": np.__version__, "trimesh": trimesh.__version__},
    "numpy_build": {k: np.show_config(mode="dicts")["Build Dependencies"][k]["name"] for k in ("blas", "lapack")},
    "product": product,
    "geos_120": {"file": BLOBS["cases"][0], "sha256": BLOBS["cases"][1], "cases": geos},
    "inf_twice": {"file": BLOBS["limits"][0], "sha256": BLOBS["limits"][1], **result(matrix[:3, :3], det, flips)},
})
print("geos", len(geos), "cofactor differs", sum(c["cofactor_differs"] for c in geos),
      "| inf_twice", det, flips, "cofactor differs", (cofactor(matrix[:3, :3]) < 0.0) != flips)
for p in product:
    print(p["name"], p.get("error"), [(from_f64(c["det"]), c["flips"], c["cofactor_differs"]) for c in p["calls"]],
          [c["seen"] for c in p["calls"]][:1])
