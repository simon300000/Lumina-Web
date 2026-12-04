# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the manifold3d fallback of _mesh_from_analytic_extrusion (core/pipeline/vector_glb_preview.py
:2199-2283 and _mesh_from_extrusion_v2 :2134-2196 with s11_glb_preview._build_color_extruded_mesh_v2): a valid
polygon that earcut cannot extrude into a watertight prism (a hole that touches the shell or another hole at a
point) is rasterized at 10 px/mm and extruded with rasterio + manifold3d.

    ORACLE_DATA=vector-glb-manifold-fallback tools/oracle/run.sh python tools/oracle/gen_vector_glb_manifold_fallback.py

Writes tests/fixtures/vector_glb_manifold_fallback/{cases.json,manifest.json}. Generated once. This environment has
rasterio and manifold3d 3.5.5, as the other vector GLB references (gen_vector_glb_preview.py) do.

Each case: _mesh_from_analytic_extrusion(VectorPreviewExtrusion(footprint, z_min, z_max)) of a WKT footprint.
Recorded: the number of _mesh_from_extrusion_v2 calls, the mesh vertices (float64) and faces, is_watertight, volume
and bounds, or the error as [type, message].
"""
from __future__ import annotations

import os

import numpy as np
import shapely

from gen_vector_analysis import enc
from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

import core.pipeline.vector_glb_preview as vgp  # noqa: E402

OUT = FIXTURES / "vector_glb_manifold_fallback"
CASES = [
    ("hole_touching_shell", "POLYGON((0 0,10 0,10 10,0 10,0 0),(0 5,5 2,5 8,0 5))", 0.4, 1.6),
    ("holes_touching", "POLYGON((0 0,10 0,10 10,0 10,0 0),(2 2,5 5,2 8,2 2),(5 5,8 2,8 8,5 5))", 0.0, 2.4),
    ("mixed", "MULTIPOLYGON(((20 0,25 0,25 5,20 5,20 0)),((0 0,10 0,10 10,0 10,0 0),(0 5,5 2,5 8,0 5)))", 1.0, 1.08),
    ("small", "POLYGON((0 0,0.3 0,0.3 0.3,0 0.3,0 0),(0 0.15,0.15 0.05,0.15 0.25,0 0.15))", 0.0, 0.32),
    ("plain_square", "POLYGON((0 0,4 0,4 3,0 3,0 0))", 0.2, 0.6),
]

calls = {"v2": 0}
_original_v2 = vgp._mesh_from_extrusion_v2


def counting_v2(*args, **kwargs):
    calls["v2"] += 1
    return _original_v2(*args, **kwargs)


def case(name: str, wkt: str, z_min: float, z_max: float) -> dict:
    deterministic()
    calls["v2"] = 0
    record = {"name": name, "wkt": wkt, "z_min": z_min, "z_max": z_max}
    try:
        mesh = vgp._mesh_from_analytic_extrusion(
            vgp.VectorPreviewExtrusion(footprint=shapely.from_wkt(wkt), z_min=z_min, z_max=z_max))
        record["v2_calls"] = calls["v2"]
        record["vertices"] = enc(np.asarray(mesh.vertices, dtype=np.float64))
        record["faces"] = enc(np.asarray(mesh.faces, dtype=np.int64))
        record["is_watertight"] = bool(mesh.is_watertight)
        record["volume"] = float(mesh.volume)
        record["bounds"] = enc(np.asarray(mesh.bounds, dtype=np.float64))
    except Exception as exc:  # an error is also a result
        record["v2_calls"] = calls["v2"]
        record["error"] = [type(exc).__name__, str(exc)]
    print(name, record["v2_calls"], record.get("error"), len(record.get("faces", {}).get("data", [])), flush=True)
    return record


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=False)
    vgp._mesh_from_extrusion_v2 = counting_v2
    cases = [case(*spec) for spec in CASES]
    save_json(OUT / "cases.json", {"cases": cases})
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="synthetic footprints written in tools/oracle/gen_vector_glb_manifold_fallback.py",
                   license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
