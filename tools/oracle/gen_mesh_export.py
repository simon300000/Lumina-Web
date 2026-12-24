# SPDX-License-Identifier: AGPL-3.0-only
"""Generates tests/fixtures/mesh_export/ from the small export helpers.

Covers core/backing_infill.py, core/export_materials.py, core/export_plates.py,
core/mesh_export_parts.py, core/mesh_writer_domain.py and copy_mesh_array.
"""
from __future__ import annotations

import copy
import random
import zipfile
from itertools import product
from pathlib import Path, PurePosixPath
from types import SimpleNamespace

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest

import numpy as np
import trimesh

from core import backing_infill, export_materials
from core.export_plates import export_separate_backing_projects
from core.mesh_export_parts import (
    MeshExportPartRange, copy_mesh_export_part_ranges, get_mesh_export_part_ranges,
    mesh_export_parts_are_conditional, set_concatenated_mesh_export_part_ranges,
    set_mesh_export_part_ranges,
)
from core.mesh_writer_domain import prepare_indexed_shells_for_float32_export
from core.vector_mesh_spill import copy_mesh_array

OUT = FIXTURES / "mesh_export"


def outcome(function, *args, **kwargs) -> dict:
    try:
        return {"value": function(*args, **kwargs)}
    except ValueError as error:
        return {"error": str(error)}


# --- backing_infill -------------------------------------------------------------------------

def backing_cases() -> dict:
    densities = [5, 100, 20, 20.0, 4, 101, 0, -5, 5.5, "20", " 2_0 ", "20.0", "2e1", "x", "", "nan", "inf",
                 "-inf", True, False, None, [], {}]
    heights = [0.0, 0.08, 1.2, 2.9999999995, 3.0, 3.000000002, 3.1, 5.9, 6.0, 6.1, 10.0, -0.1]
    faces = ["down", "up", "double", " Down ", "DOUBLE", "side", "it's", 'a"b', ""]
    return {
        "normalize": [
            {"input": value, "expected": outcome(
                backing_infill.normalize_backing_infill_density_percent, value)}
            for value in densities
        ],
        "resolve": [
            {"density": density, "base": base, "face": face, "depth": depth, "expected": outcome(
                backing_infill.resolve_effective_backing_infill_density_percent, density,
                base_height_mm=base, face=face, solid_depth_mm=depth)}
            for density, base, face, depth in [
                *product([20], heights, faces, [None]),
                *product([4, 35], [1.0, 2.0, 8.0], ["down", "double"], [None, 1.0, 0.0, -1.0]),
            ]
        ],
        "ranges": [
            {"base": base, "color": color, "face": face, "depth": depth, "expected": outcome(
                backing_infill.get_viewing_surface_solid_z_ranges,
                base_height_mm=base, color_height_mm=color, face=face, solid_depth_mm=depth)}
            for base, color, face, depth in [
                *product(heights, [0.0, 0.4, -0.1], faces, [None]),
                *product([1.0, 2.0, 8.0], [0.24], ["up", "double"], [0.7, 1.0, 0.0]),
            ]
        ],
    }


# --- export_materials -----------------------------------------------------------------------

def material_cases() -> dict:
    coating = []
    for types in [["PLA", "PLA"], ["PLA Basic", "PLA+"], ["petg", "PETG HF"], ["PETG", "PETG", "PLA"],
                  ["ABS", "ABS"], [" abs ", "ABS"], [None, None], [], ["XPLA"], ["PLA2"], ["PLA-CF", "PLA"],
                  ["", "PLA"], ["PLA/PETG", "PLA"]]:
        for prefix in ["材料", "PETG", "pla white", "PLAX"]:
            names = [f"{prefix} {index}" for index in range(len(types))]
            material = export_materials.resolve_coating_material(
                None, slot_names=names, preview_colors={}, material_types=dict(zip(names, types)))
            coating.append({"names": names, "types": types, "expected": [
                material.name, material.material_type, material.rgb]})
    preview = [
        ("Red", 0, [["Red", [1, 2, 3]], [0, [4, 5, 6]]]),
        ("Red", 0, [[0, [4, 5, 6, 255]]]),
        ("Red", 0, [["0", [4.9, -5.9, 6.0]]]),
        ("Red", 0, [["0", [9, 9, 9]], [0, [4, 5, 6]]]),
        ("0", 3, [[0, [4, 5, 6]], [3, [7, 8, 9]]]),
        ("Slot 2 (Red)", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("Slot 2 (Red)", 0, [[0, [1, 1, 1]], ["1", [2, 2, 2]]]),
        ("Slot 2 (Red)", 5, [[0, [1, 1, 1]]]),
        ("Slot 2白", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("Slot 2a", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("Slot 2_", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("Slot 2", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("Slot\t12-x", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]], [11, [3, 3, 3]]]),
        ("Slot ２", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("slot 2", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("My Slot 2", 0, [[0, [1, 1, 1]], [1, [2, 2, 2]]]),
        ("Red", 0, []),
        ("Red", 0, [["Red", [1, 2]]]),
        ("Red", 0, [["Red", "#fff"]]),
        ("Red", 0, [["Red", None]]),
        ("Red", 0, [["Red", 5]]),
        ("Red", 0, [["Red", {"r": 1}]]),
    ]
    return {"coating": coating, "preview": [
        {"name": name, "index": index, "colors": colors, "authoritative": authoritative,
         "expected": outcome(
             export_materials.resolve_preview_color_for_slot, name, index,
             {key: value for key, value in colors}, palette_index_is_authoritative=authoritative)}
        for (name, index, colors), authoritative in product(preview, [False, True])
    ]}


# --- mesh_export_parts ----------------------------------------------------------------------

def sized_mesh(size):
    return SimpleNamespace(vertices=range(size[0]), faces=range(size[1]))


def contract(mesh) -> dict:
    return {"ranges": [[part.vertex_start, part.vertex_stop, part.face_start, part.face_stop]
                       for part in get_mesh_export_part_ranges(mesh)],
            "conditional": mesh_export_parts_are_conditional(mesh)}


def part_cases() -> dict:
    single = []
    for size, ranges in [
        ((8, 12), [[0, 8, 0, 12]]), ((16, 24), [[0, 8, 0, 12], [8, 16, 12, 24]]),
        ((8, 12), []), ((8, 12), [[0, 7, 0, 12]]), ((8, 12), [[0, 8, 0, 11]]), ((8, 12), [[1, 8, 0, 12]]),
        ((8, 12), [[0, 8, 1, 12]]), ((8, 12), [[0, 0, 0, 12]]), ((8, 12), [[0, 8, 0, 0]]),
        ((8, 12), [[0, 9, 0, 12]]), ((8, 12), [[0, 8, 0, 13]]), ((8, 12), [[0, 8, 0]]),
        ((16, 24), [[0, 8, 0, 12], [9, 16, 12, 24]]), ((8, 12), [[0.5, 8.9, 0, 12]]),
    ]:
        for conditional in [False, True]:
            def run():
                mesh = sized_mesh(size)
                set_mesh_export_part_ranges(mesh, ranges, only_when_combined_unsafe=conditional)
                target = sized_mesh(size)
                copy_mesh_export_part_ranges(mesh, target)
                assert contract(target) == contract(mesh)
                return contract(mesh)
            single.append({"size": size, "ranges": ranges, "conditional": conditional, "expected": outcome(run)})

    combined = []
    box = {"size": [8, 12], "ranges": None, "conditional": False}
    one = {**box, "ranges": [[0, 8, 0, 12]], "conditional": True}
    two = {"size": [16, 24], "ranges": [[0, 8, 0, 12], [8, 16, 12, 24]], "conditional": True}
    for total, sources in [
        ([24, 36], [one, two]), ([24, 36], [two, {**one, "conditional": False}]), ([16, 24], [one, box]),
        ([8, 12], [box]), ([0, 0], []), ([8, 12], [{**box, "size": [0, 12]}]),
        ([8, 12], [{**box, "size": [8, 0]}]), ([9, 12], [box]), ([8, 13], [one]),
    ]:
        def run():
            meshes = []
            for source in sources:
                mesh = sized_mesh(source["size"])
                if source["ranges"]:
                    set_mesh_export_part_ranges(
                        mesh, source["ranges"], only_when_combined_unsafe=source["conditional"])
                meshes.append(mesh)
            target = sized_mesh(total)
            set_concatenated_mesh_export_part_ranges(target, meshes)
            return contract(target)
        combined.append({"total": total, "sources": sources, "expected": outcome(run)})
    return {"single": single, "combined": combined}


# --- export_plates --------------------------------------------------------------------------

def plate_cases() -> list[dict]:
    part_scenes = [
        [["Color", {"bambu_material_name": "White"}],
         ["Backing", {"bambu_material_name": "White", "lumina_print_role": "backing"}]],
        [["b", {}], ["Z", {"bambu_material_name": ""}], ["a", {"bambu_material_name": None}],
         ["白", {"nested": {"list": [1, {"x": 2}]}}], ["\U0001f600", {}], ["￮", {}],
         ["back 2", {"lumina_print_role": "backing", "bambu_material_name": "Base"}],
         ["back 1", {"lumina_print_role": "backing"}]],
        [["Color", {}]],
        [["Backing", {"lumina_print_role": "backing"}]],
        [["Color", {"lumina_print_role": "model"}], ["Backing", {"lumina_print_role": "other"}]],
    ]
    cases = []
    for number, (parts, palette) in enumerate(
        product(part_scenes, [["White"], ["Base", "Z", "unused", "back 1"]])
    ):
        scene = trimesh.Scene()
        for index, (name, metadata) in enumerate(parts):
            mesh = trimesh.creation.box()
            mesh.apply_translation((0.25 * index, 0.0, 0.7 + 0.3 * index))
            mesh.metadata = copy.deepcopy(metadata)
            set_mesh_export_part_ranges(mesh, [MeshExportPartRange(0, 8, 0, 12)])
            assert scene.add_geometry(mesh, geom_name=name) == name
        calls = []

        def exporter(*, scene, output_path, **options):
            Path(output_path).write_bytes(Path(output_path).name.encode())
            calls.append({
                "output_name": Path(output_path).name, **options,
                "metadata": [mesh.metadata for mesh in scene.geometry.values()],
                "bounds": scene.bounds.ravel().tolist(),
                "part_ranges": [len(get_mesh_export_part_ranges(mesh)) for mesh in scene.geometry.values()],
            })
            return output_path

        directory = DATA / "tmp" / f"plates-{number}"
        directory.mkdir(parents=True, exist_ok=True)

        def run():
            target = Path(export_separate_backing_projects(
                scene, str(directory / "my.scene.3mf"), project_slot_names=palette, exporter=exporter,
                base_height_mm=1.2, color_height_mm=0.8))
            with zipfile.ZipFile(target) as archive:
                return {"target": target.name, "calls": calls, "entries": [
                    [info.filename, info.compress_type == zipfile.ZIP_DEFLATED, archive.read(info).decode()]
                    for info in archive.infolist()]}

        cases.append({"parts": parts, "palette": palette, "expected": outcome(run)})
    return cases


def suffix_cases() -> list[list[str]]:
    return [[path, str(PurePosixPath(path).with_suffix(".zip"))] for path in [
        "scene.3mf", "scene", "a/b.c/scene", "/out/my.scene.3mf", ".hidden", "trailing.", "a//b/./c.3mf",
        "../up.3mf", "/x.tar.gz", "白.3mf", "dir/",
    ]]


# --- copy_mesh_array ------------------------------------------------------------------------

def array_cases() -> list[dict]:
    rng = np.random.default_rng(7)
    floats = np.concatenate([
        rng.normal(size=60) * 10.0 ** rng.integers(-50, 38, size=60),
        [0.1, -0.0, 1.0 + 2.0**-24, 1.0 + 3 * 2.0**-24, 1e-46, 16777217.0],
    ]).reshape(-1, 3)
    faces = rng.integers(40, 2**31, size=(20, 3))
    return [
        {"dtype": "float32", "offset": 0, "source": floats, "expected": copy_mesh_array(floats, np.dtype(np.float32))},
        *({"dtype": "uint32", "offset": offset, "source": faces,
           "expected": copy_mesh_array(faces, np.dtype(np.uint32), offset=offset)} for offset in [0, 40]),
    ]


# --- mesh_writer_domain ---------------------------------------------------------------------

CUBE = trimesh.creation.box(bounds=[[0, 0, 0], [1, 1, 1]])


def cells(positions) -> tuple[np.ndarray, np.ndarray]:
    positions = np.asarray(positions, dtype=np.float64)
    vertices = (positions[:, None, :] + CUBE.vertices[None]).reshape(-1, 3)
    faces = (np.arange(len(positions))[:, None, None] * 8 + CUBE.faces[None]).reshape(-1, 3)
    return vertices, faces


def cell_ranges(count: int) -> list[list[int]]:
    return [[i * 8, (i + 1) * 8, i * 12, (i + 1) * 12] for i in range(count)]


def writer_cases() -> list[tuple[str, np.ndarray, np.ndarray, list[list[int]]]]:
    rng = random.Random(11)
    cases = []

    def add(name, vertices, faces, ranges=None):
        ranges = [[0, len(vertices), 0, len(faces)]] if ranges is None else ranges
        cases.append((name, vertices, faces, ranges))

    edge = [[0, 0, 0], [1, 1, 0]]
    point = [[0, 0, 0], [1, 1, 1]]
    add("no-contact", *cells([[0, 0, 0], [3, 0, 0]]), cell_ranges(2))
    add("edge-contact", *cells(edge), cell_ranges(2))
    add("point-contact", *cells(point), cell_ranges(2))
    add("face-contact", *cells([[0, 0, 0], [1, 0, 0]]), cell_ranges(2))
    v, f = cells(edge)
    add("native-dtypes", v.astype(np.float32), f.astype(np.uint32), cell_ranges(2))
    add("native-dtypes-no-contact", *(a.astype(t) for a, t in zip(
        cells([[0, 0, 0], [3, 0, 0]]), [np.float32, np.uint32])), cell_ranges(2))
    v, f = cells([[-1, -1, 0], [0, 0, 0]])
    v[8:][v[8:] == 0] = -0.0
    add("negative-zero", v, f, cell_ranges(2))
    for index in range(24):
        grid = [p for p in product(range(4), range(4), range(3)) if sum(p) % 2 == 0]
        positions = rng.sample(grid, rng.randint(2, 12))
        scale = [rng.choice([0.42, 0.1, 1.0]), rng.choice([0.42, 0.2]), rng.choice([0.08, 0.2])]
        v, f = cells(positions)
        v = v * scale + [rng.uniform(-100, 100) for _ in range(3)]
        if index % 3:
            axis = [0, 0, 1] if index % 3 == 1 else [rng.gauss(0, 1) for _ in range(3)]
            v = trimesh.transform_points(v, trimesh.transformations.rotation_matrix(rng.uniform(0, 6), axis))
        add(f"random-{index}", v, f, cell_ranges(len(positions)))
    # More than one face chunk.
    many = [p for p in product(range(24), range(24), range(21)) if sum(p) % 2 == 0]
    add("large", *cells(many))
    for scale in [1000.0, 1030.0, 3000.0, 5000.0, 20000.0]:
        v, f = cells(edge)
        add(f"far-{scale:g}", v + scale, f, cell_ranges(2))

    v, f = cells(edge)
    add("bad-range-vertex", v, f, [[0, 8, 0, 24]])
    add("bad-range-low-vertex", v, f, [[8, 16, 0, 12]])
    add("bad-range-negative", v, f, [[-1, 16, 0, 24]])
    add("bad-range-faces", v, f, [[0, 16, 0, 25]])
    add("bad-range-empty", v, f, [[0, 16, 3, 3]])
    add("no-ranges", v, f, [])
    add("no-vertices", v[:0], f)
    add("no-faces", v, f[:0])
    overflow = v.copy()
    overflow[0, 0] = 1e39
    add("float32-overflow", overflow, f)
    skewed = v.copy()
    skewed[8:, 0] += skewed[8:, 1] * 0.5 - 0.5
    add("no-common-frame", skewed, f)
    sheet = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0]] * 2, dtype=np.float64)
    add("coincident-sheets", sheet, np.array([[0, 1, 2], [3, 5, 4]]))
    add("no-inward-direction", sheet, np.array([[0, 1, 2], [0, 2, 1], [3, 4, 5], [3, 5, 4]]))
    add("unreferenced-duplicate", sheet, np.array([[0, 1, 2]]))
    thin = np.array([[10, 0, 0], [10 + 1e-9, 0, 0], [0, 1, 0]] * 2)
    add("degenerate-float32", thin, np.array([[0, 1, 2], [3, 5, 4]]))
    tetra = trimesh.creation.icosahedron()
    add("fourth-axis", np.vstack([tetra.vertices, tetra.vertices]), np.vstack([tetra.faces, tetra.faces + 12]))
    # Two separate errors: the degenerate check covers the chunk before the frame check.
    add("error-order", np.vstack([skewed, thin]), np.vstack([f, [[16, 17, 18], [19, 21, 20]]]))
    return cases


def write_writer_cases() -> None:
    arrays, index = {}, []
    for name, vertices, faces, ranges in writer_cases():
        mesh = SimpleNamespace(vertices=vertices, faces=faces)
        case = {"name": name, "ranges": ranges}
        arrays[f"{name}.vertices"], arrays[f"{name}.faces"] = vertices, faces
        with np.errstate(over="ignore"):
            result = outcome(prepare_indexed_shells_for_float32_export, mesh,
                             [MeshExportPartRange(*part) for part in ranges])
        if "error" in result:
            case["error"] = result["error"]
        else:
            prepared, prepared_faces = result["value"]
            assert np.array_equal(prepared_faces, faces)
            case["same_vertices"] = np.shares_memory(prepared, vertices)
            case["moved"] = int(np.any(prepared != vertices.astype(np.float32), axis=1).sum())
            arrays[f"{name}.expected"] = prepared
        print(name, {key: value for key, value in case.items() if key not in ("name", "ranges")})
        index.append(case)
    save_npz(OUT / "writer_domain.npz", **arrays)
    save_json(OUT / "writer_domain.json", index)


deterministic()
save_json(OUT / "backing_infill.json", backing_cases())
save_json(OUT / "export_materials.json", material_cases())
save_json(OUT / "mesh_export_parts.json", part_cases())
save_json(OUT / "export_plates.json", {"cases": plate_cases(), "suffixes": suffix_cases()})
save_json(OUT / "copy_mesh_array.json", array_cases())
write_writer_cases()
write_manifest(OUT, source="Synthetic inputs; expected values from Lumina-Layers e31d78c8",
               license="AGPL-3.0-only")
