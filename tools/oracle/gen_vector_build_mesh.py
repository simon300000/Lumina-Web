# SPDX-License-Identifier: AGPL-3.0-only
"""References for web/src/core/vector_engine/mesh.ts (VectorProcessor.build_mesh, default path).

Settings are the API defaults of /generate for an SVG: 4-Color (RYBW) with rybw4.npy,
Double-sided, target width 60 mm, backing 1.2 mm, backing slot 0 merged into its
material, no coating, outline, relief or magnets. Each case stores the build_mesh input
(the analysis from analyze_svg), every lumina-svg-core call made inside build_mesh, and
each material mesh as digests and invariants. The results of
resolve_structure_plan (vector_structure, ported by legacysvg) are recorded as well. Mesh vertices are compared as float32,
the type the 3MF writer uses.

Acceptance for mesh.ts, fixed before the first comparison (tolerances.json mesh_vertices_mm:
float32 values written to 3MF from the same float64 input are E):
- The analysis is read from the fixture and the lumina-svg-core calls are replayed: every
  call's arguments are exactly the same. resolve_structure_plan is replayed from its
  recorded result (same outline width).
- Per material, in scene order: name, mesh name, face colour, vertex count, face count,
  watertight and winding flags are E; the sorted float32 vertices and the index-free
  sorted float32 triangles (each starting at its smallest corner, winding kept) are E;
  bounds are E as float64.
- Volume and area are summed in another order: relative 1e-12.
- The scene's layered coordinate domain metadata and any error (type and message) are E.
- vertices, faces and vertices_f32 (in index order) are recorded for diagnosis only."""
from __future__ import annotations

import dataclasses
import sys

import lumina_svg_core
import numpy as np
import shapely
import trimesh
from oracle_common import (
    FIXTURES, ROOT, UPSTREAM, array_digest, deterministic, save_json, save_npz, use_python_vector_mesher, write_manifest,
)

from core.layered_coordinate_domain import LAYERED_COORDINATE_DOMAIN_KEY
from core.svg_coordinate_domain import PRINT_GRID_KEY, SvgCoordinateDomain
import core.vector_engine
from core.vector_engine import VectorProcessor
from geos_common import Pool

OUT = FIXTURES / "vector_build_mesh"
LUT = ROOT / "tests/fixtures/common/luts/rybw4.npy"
COLOR_MODE = "4-Color (RYBW)"
STRUCTURE = "Double-sided"
WIDTH_MM = 60.0
THICKNESS_MM = 1.2

SVGS = {
    "basic_shapes": ROOT / "tests/fixtures/common/svg/basic_shapes.svg",
    "holes": ROOT / "tests/fixtures/common/svg/holes.svg",
    "occlusion": ROOT / "tests/fixtures/common/svg/occlusion.svg",
    "touching": ROOT / "tests/fixtures/common/svg/touching.svg",
    "simple_rect": UPSTREAM / "tests/fixtures/svg_vector/simple_rect.svg",
    "gradient": ROOT / "tests/fixtures/common/svg/gradient.svg",
}
ONLY = sys.argv[1:]

calls: list[dict] = []
recording = False


def plain(regions):
    return [[[np.asarray(s, dtype=np.float64).reshape(-1).tolist(), [np.asarray(h, dtype=np.float64).reshape(-1).tolist() for h in hs]]
             for s, hs in region] for region in regions]


def recorded(name, function):
    def call(regions, *args):
        if not recording:
            return function(regions, *args)
        entry = {
            "name": name, "units": float(args[0]) if args else None,
            "input": [[np.asarray(ring, dtype=np.float64).reshape(-1).tolist() for ring in region] for region in regions],
        }
        calls.append(entry)
        try:
            result = function(regions, *args)
        except Exception as error:
            entry["error"] = [type(error).__name__, str(error)]
            raise
        entry["output"] = plain(result)
        return result
    return call


# vector_structure is ported separately (legacysvg); its results inside build_mesh are recorded,
# so that mesh.ts can be compared on its own.
structures: list[dict] = []
_resolve_structure_plan = core.vector_engine.resolve_structure_plan


def recorded_structure(analysis, outline_width_mm=0.0, inner_outline_width_mm=None):
    plan = _resolve_structure_plan(analysis, outline_width_mm, inner_outline_width_mm)
    structures.append({"outline_width_mm": float(outline_width_mm), "inner_outline_width_mm": inner_outline_width_mm,
                       "plan": plan})
    return plan


core.vector_engine.resolve_structure_plan = recorded_structure
use_python_vector_mesher()

# svg_coordinate_domain imports these names inside its functions.
lumina_svg_core.project_regions_to_grid = recorded("project", lumina_svg_core.project_regions_to_grid)
lumina_svg_core.canonicalize_grid_regions = recorded("canonicalize", lumina_svg_core.canonicalize_grid_regions)


def sorted_triangles(vertices: np.ndarray, faces: np.ndarray) -> np.ndarray:
    """Index-free triangle list: each triangle starts at its smallest corner (winding kept),
    rows sorted lexicographically. Shape (faces, 9), float32."""
    corners = vertices[faces]  # (n, 3, 3)
    keys = [np.lexsort(corner[:, ::-1].T)[0] for corner in corners]
    rotated = np.stack([np.roll(corner, -int(k), axis=0) for corner, k in zip(corners, keys)]) if len(faces) else corners
    rows = rotated.reshape(len(faces), 9)
    return rows[np.lexsort(rows.T[::-1])] if len(faces) else rows


def describe(name: str, mesh) -> dict:
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces)
    assert faces.min() >= 0 and faces.max() < 2**32
    f32 = vertices.astype(np.float32) + np.float32(0)
    return {
        "name": name,
        "mesh_name": mesh.metadata.get("name"),
        "vertex_count": len(vertices), "face_count": len(faces),
        "vertices": array_digest(vertices + 0.0), "faces": array_digest(faces.astype(np.uint32)),
        "vertices_f32": array_digest(f32),
        "sorted_vertices_f32": array_digest(np.unique(f32, axis=0)),
        "sorted_triangles_f32": array_digest(sorted_triangles(f32, faces)),
        "bounds": vertices.min(axis=0).tolist() + vertices.max(axis=0).tolist() if len(vertices) else None,
        "watertight": bool(mesh.is_watertight), "winding": bool(mesh.is_winding_consistent),
        "volume": float(mesh.volume), "area": float(mesh.area),
        "face_color": np.asarray(mesh.visual.face_colors[0]).tolist() if len(faces) else None,
        "metadata": mesh.metadata.get("vector_layer_geometry"),
        "print_role": mesh.metadata.get("lumina_print_role"),
    }


def record_shape(pool: Pool, item: dict) -> dict:
    out = {"geometry": pool.add(item.get("geometry")), "recipe": [int(v) for v in item["recipe"]]}
    if "print_geometry" in item:
        out["print_geometry"] = pool.add(item["print_geometry"])
    if PRINT_GRID_KEY in item:
        out[PRINT_GRID_KEY] = float(item[PRINT_GRID_KEY])
    return out


def record_analysis(pool: Pool, analysis) -> dict:
    domain = analysis.svg_coordinate_domain
    plan = analysis.structure_plan
    return {
        "matched_shapes": [record_shape(pool, item) for item in analysis.matched_shapes],
        "clipped_shapes": [pool.add(item.get("geometry")) for item in analysis.clipped_shapes or []],
        "silhouette": pool.add(analysis.silhouette) if isinstance(analysis.silhouette, shapely.Geometry) else None,
        "scale_factor": float(analysis.scale_factor),
        "bbox": [float(v) for v in analysis.bbox],
        "slot_names": list(analysis.slot_names),
        "num_channels": int(analysis.num_channels),
        "num_layers": int(analysis.num_layers),
        "preview_colors": {str(k): [int(c) for c in v] for k, v in analysis.preview_colors.items()},
        "svg_coordinate_domain": dataclasses.asdict(domain) if isinstance(domain, SvgCoordinateDomain) else None,
        "structure_plan": None if plan is None else {
            "body": pool.add(plan.body), "envelope": pool.add(plan.envelope), "outline": pool.add(plan.outline),
            "outline_width_mm": plan.outline_width_mm, "mm_per_unit": plan.mm_per_unit,
            "precision_grid": plan.precision_grid,
        },
    }


def run_case(name: str, path) -> dict:
    global recording
    pool = Pool()
    processor = VectorProcessor(str(LUT), COLOR_MODE)
    # _run_vector_branch defaults (vector_branch.py:1747-1765, 2085-2121).
    processor.enable_fridge_magnet = False
    processor.fridge_magnets = []
    processor.enable_coating = False
    processor.coating_height_mm = 0.0
    processor.coating_material = None
    processor.enable_outline = False
    processor.outline_width_mm = 2.0
    processor.auto_dynamic_range = False
    processor._merge_backing_into_material = True
    analysis = processor.analyze_svg(svg_path=str(path), target_width_mm=WIDTH_MM, color_replacements=None)
    case = {"name": name, "svg": ("upstream/" + path.relative_to(UPSTREAM).as_posix()) if path.is_relative_to(UPSTREAM)
            else path.relative_to(ROOT).as_posix(),
            "analysis": record_analysis(pool, analysis)}
    calls.clear()
    structures.clear()
    recording = True
    try:
        scene = processor.build_mesh(
            analysis=analysis, thickness_mm=THICKNESS_MM, structure_mode=STRUCTURE,
            backing_color_id=0,
            enable_relief=None, height_mode=None, color_height_map=None, heightmap_path=None,
            heightmap_max_height=None,
        )
        case["materials"] = [describe(key, mesh) for key, mesh in scene.geometry.items()]
        case["scene_domain"] = scene.metadata.get(LAYERED_COORDINATE_DOMAIN_KEY)
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        case["error"] = [type(error).__name__, str(error)]
    finally:
        recording = False
    case["calls"] = list(calls)
    case["structure_plans"] = [{
        "outline_width_mm": item["outline_width_mm"], "inner_outline_width_mm": item["inner_outline_width_mm"],
        "body": pool.add(item["plan"].body), "envelope": pool.add(item["plan"].envelope),
        "outline": pool.add(item["plan"].outline), "mm_per_unit": float(item["plan"].mm_per_unit),
        "precision_grid": float(item["plan"].precision_grid),
    } for item in structures]
    save_npz(OUT / f"{name}.npz", **pool.arrays("pool"))
    return case


def main() -> None:
    deterministic()
    cases = [run_case(name, path) for name, path in SVGS.items() if not ONLY or name in ONLY]
    for case in cases:
        print(case["name"], case.get("error"), [(m["name"], m["vertex_count"], m["face_count"], round(m["volume"], 6))
                                                for m in case.get("materials", [])],
              "domain:", case["analysis"]["svg_coordinate_domain"] is not None, "calls:", len(case["calls"]))
    if not ONLY:
        save_json(OUT / "cases.json", {"cases": cases})
        write_manifest(OUT, source="generated by tools/oracle/gen_vector_build_mesh.py from SVGs in tests/fixtures/common/svg "
                       "and upstream/tests/fixtures/svg_vector, with tests/fixtures/common/luts/rybw4.npy",
                       license="AGPL-3.0-only",
                       extra={"shapely": shapely.__version__, "trimesh": trimesh.__version__,
                              "lumina_svg_core": getattr(lumina_svg_core, "__version__", None)})


if __name__ == "__main__":  # material meshes are built in spawned processes
    main()
