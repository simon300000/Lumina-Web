# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for config.BedManager, p06_bed_rendering.compute_bed_model_rect and _create_bed_mesh, and
s11_glb_preview.generate_empty_bed_glb (the /bed-sizes and /bed-preview routes).

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_bed.py

Runs upstream ec3df716. generate_empty_bed_glb writes to a temporary OUTPUT_DIR (only the file name is
recorded). Writes tests/fixtures/rasterpipe/bed/:
  cases.json  BedManager results, bed rectangles, bed meshes (vertex count, faces, the PNG texture size)
              and the GLB of each empty bed (bytes in arrays.npz, with SHA-256)
  arrays.npz  vertices (float64), faces (int64), uv (float64), texture pixels (uint8), GLB bytes
"""
from __future__ import annotations

import hashlib
import os
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

import trimesh

from config import PRINTER_PROFILES, BedManager
from core.pipeline import p06_bed_rendering as p06
from core.pipeline import s11_glb_preview as glb

OUT = FIXTURES / "rasterpipe" / "bed"
arrays: dict[str, np.ndarray] = {}


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.ascontiguousarray(a)
    key = array_digest(a)[:16]
    arrays.setdefault(key, np.array(a))
    return {"array": key, "dtype": a.dtype.str, "shape": list(a.shape)}


labels = [b[0] for b in BedManager.BEDS] + [p.display_name for p in PRINTER_PROFILES.values()] + ["unknown", ""]
bed_manager = {
    "default_bed": BedManager.DEFAULT_BED,
    "choices": [list(c) for c in BedManager.get_choices()],
    "all_bed_options": [list(o) for o in BedManager.get_all_bed_options()],
    "bed_size": [[label, list(BedManager.get_bed_size(label))] for label in labels],
    "compute_scale": [[w, h, BedManager.compute_scale(w, h)] for w, h in
                      [(180, 180), (256, 256), (400, 400), (350, 320), (320, 350), (250.5, 210), (1, 1)]],
}

rect_inputs = [
    (100, 200, None, None), (100, 200, 60.0, None), (333, 17, 12.5, "180×180 mm"), (1, 1, 0.0, "400×400 mm"),
    (480, 640, 255.9, "300×300 mm"), (50, 50, -3.0, "unknown"), (7, 9, 1000.0, "220×220 mm"),
] + [(120, 90, 80.0, p.display_name) for p in list(PRINTER_PROFILES.values())[:3]]
rects = [{"args": list(a), "result": p06.compute_bed_model_rect(*a)} for a in rect_inputs]


def mesh_record(mesh: trimesh.Trimesh) -> dict[str, Any]:
    image = np.asarray(mesh.visual.material.image)
    return {
        "vertices": ref(np.asarray(mesh.vertices)),
        "faces": ref(np.asarray(mesh.faces)),
        "uv": ref(np.asarray(mesh.visual.uv)),
        "texture": ref(image),
        "texture_mode": mesh.visual.material.image.mode,
    }


meshes = []
for w, h, dark in [(180, 180, True), (256, 256, False), (350, 320, True), (220, 250, False), (1, 1, True)]:
    mesh = p06._create_bed_mesh(w, h, is_dark=dark)
    meshes.append({"args": [w, h, dark], "mesh": None if mesh is None else mesh_record(mesh)})

glbs = []
with tempfile.TemporaryDirectory() as tmp:
    glb.OUTPUT_DIR = tmp
    for args in [(None, None, False), (180, 180, False), (256, 256, True), (350, 320, False), (400, 400, False)]:
        path = glb.generate_empty_bed_glb(*args)
        data = Path(path).read_bytes()
        glbs.append({
            "args": list(args), "file_name": os.path.basename(path),
            "glb": ref(np.frombuffer(data, dtype=np.uint8)), "sha256": hashlib.sha256(data).hexdigest(),
        })

save_json(OUT / "cases.json", {
    "trimesh": trimesh.__version__, "bed_manager": bed_manager, "rects": rects, "meshes": meshes, "glbs": glbs,
})
save_npz(OUT / "arrays.npz", **arrays)
write_manifest(OUT, source="Upstream ec3df716 results (BedManager, bed rectangles, bed meshes, empty bed GLBs)",
               license="AGPL-3.0-only")
