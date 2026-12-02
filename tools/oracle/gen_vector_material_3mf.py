# SPDX-License-Identifier: AGPL-3.0-only
"""Reference 3MF files of the vector branch with a material archive (fixed layer count): one structured replacement
record and one region edit (block E of the vector port).

    ORACLE_DATA=vector-material-3mf tools/oracle/run.sh python tools/oracle/gen_vector_material_3mf.py

Writes tests/fixtures/vector_material_3mf/{cases.json,arrays.npz,manifest.json}. Generated once.

Materials: PLA White, PLA Red, Brand/PLA Blue of tests/fixtures/material_solver/materials (MATERIALS_DIR of
material_lut_provider and material_lut_synthesis points there, as in gen_vector_matchers.py); the solver cache of
tests/fixtures/vector_matchers/cache_root/_solver_cache is copied into run.sh's runtime cache directory first.
Parameters: basic_shapes.svg, 60 mm, vector, quantize_colors 48, spacer 1.2, Double-sided, material_source
"material_archive", material_layer_count 5, material_layer_height_mm 0.08, material_grid_resolution 64.

Cases:
  3mf_material_replacement: generate_final_model with replacement_regions = one record (red fill -> blue).
  3mf_material_region_recolor: the preview cache of generate_preview_cached with the same parameters; the
    rectangle's pixels get the circle's matched_rgb and material_matrix stack (a region edit to another palette
    entry); generate_final_model with these arrays as .npy files at matched_rgb_path, mask_solid_path,
    material_matrix_path and height_identity_rgb_path and reuse_preview_analysis="required", as /generate passes
    them for use_cached_matched_rgb at the preview size.
Recorded: the error, or the status and the 3MF summary of gen_vector_branch.py. The edited arrays go to arrays.npz.
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

import numpy as np

from gen_vector_branch import summarise_3mf
from gen_vector_matched_rgb_overrides import region_at
from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, save_npz, write_manifest

deterministic()

from config import ModelingMode  # noqa: E402
from core import material_cache as mc  # noqa: E402
from core import material_lut_provider as provider  # noqa: E402
from core import material_lut_synthesis as synthesis  # noqa: E402
from core.converter import generate_final_model, generate_preview_cached  # noqa: E402

MATERIALS = FIXTURES / "material_solver" / "materials"
SOLVER_CACHE = FIXTURES / "vector_matchers" / "cache_root" / "_solver_cache"
SVG = FIXTURES / "common" / "svg" / "basic_shapes.svg"
OUT = FIXTURES / "vector_material_3mf"
NAMES = ["PLA White", "PLA Red", "Brand/PLA Blue"]
CACHE_KEYS = ["matched_rgb", "mask_solid", "material_matrix", "height_identity_rgb"]
MATERIAL = {"material_source": "material_archive", "selected_materials": NAMES, "material_layer_count": 5,
            "material_layer_height_mm": 0.08, "material_grid_resolution": 64}
RECORDS = [{"quantized_hex": "#d22630", "matched_hex": "#000000", "replacement_hex": "#124ebe"}]

arrays_out: dict[str, np.ndarray] = {}


def generate(name: str, **kwargs) -> dict:
    deterministic()
    record = {"name": name}
    try:
        result = generate_final_model(
            str(SVG), "", 60.0, 1.2, "Double-sided", "4-Color (RYBW)", False, 4.0, 8.0, 2.5, None,
            modeling_mode=ModelingMode.VECTOR, quantize_colors=48, **MATERIAL, **kwargs,
        )
        threemf, _glb, _preview, status, _recipe = result
        record["status"] = status
        record["threemf"] = None if threemf is None else {"file": Path(threemf).suffix, **summarise_3mf(threemf)}
    except Exception as exc:  # an error is also a result
        record["error"] = [type(exc).__name__, str(exc)]
    return record


def region_recolor() -> dict:
    deterministic()
    _image, cache, status = generate_preview_cached(
        str(SVG), "", 60.0, "4-Color (RYBW)", modeling_mode=ModelingMode.VECTOR, quantize_colors=48, **MATERIAL,
    )
    assert cache is not None, f"no preview cache: {status}"
    arrays = {key: np.array(cache[key]) for key in CACHE_KEYS}
    selection = region_at(arrays, "basic_shapes", 12, 9)
    r, c = int(10 * 600 / 60), int(36 * 600 / 60)  # a pixel of the circle
    arrays["matched_rgb"][selection] = arrays["matched_rgb"][r, c]
    arrays["material_matrix"][selection] = arrays["material_matrix"][r, c]
    work = DATA / "work"
    work.mkdir(parents=True, exist_ok=True)
    paths = {}
    for key in CACHE_KEYS:
        arrays_out[f"3mf_material_region_recolor/{key}"] = arrays[key]
        path = work / f"region_{key}.npy"
        np.save(path, arrays[key], allow_pickle=False)
        paths[f"{key}_path"] = str(path)
    record = generate("3mf_material_region_recolor", reuse_preview_analysis="required", **paths)
    record["inputs"] = {key: f"3mf_material_region_recolor/{key}" for key in CACHE_KEYS}
    record["preview_status"] = status
    return record


def main() -> None:
    synthesis.MATERIALS_DIR = str(MATERIALS)
    provider.MATERIALS_DIR = str(MATERIALS)
    cache_dir = mc.default_cache_directory()
    if not str(cache_dir).startswith(str(DATA)):
        raise RuntimeError("the solver cache directory is not in the oracle data directory")
    if cache_dir.exists():
        shutil.rmtree(cache_dir)
    shutil.copytree(SOLVER_CACHE, cache_dir)
    OUT.mkdir(parents=True, exist_ok=False)
    cases = [
        {**generate("3mf_material_replacement", replacement_regions=RECORDS), "replacement_regions": RECORDS},
        region_recolor(),
    ]
    for case in cases:
        print(case["name"], case.get("status"), case.get("error"), flush=True)
    save_json(OUT / "cases.json", {
        "inputs": {"svg": str(SVG.relative_to(ROOT)), "target_width_mm": 60.0, "quantize_colors": 48,
                   "spacer_thick": 1.2, "structure_mode": "Double-sided", **MATERIAL},
        "cases": cases,
    })
    save_npz(OUT / "arrays.npz", **arrays_out)
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    write_manifest(OUT, source="SVG of tests/fixtures/common and material archives of tests/fixtures/material_solver "
                   "(synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
