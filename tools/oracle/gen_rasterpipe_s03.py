# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for run() of core/pipeline/s03_color_replacement.py with edits: global color_replacements,
replacement_regions, the matched_rgb_path, height_identity_rgb_path and material_matrix_path overrides, and an
authoritative final material matrix (with and without an authority mask).

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_s03.py

Runs upstream e31d78c8 with synthetic input and the processor of tests/fixtures/common/luts/rybw4.npy. Writes
tests/fixtures/rasterpipe/s03/: cases.json and arrays.npz. {"array": key, "dtype": type} refers to an array;
bool arrays are stored as 0 and 1. "files" are the .npy files that the paths of the ctx name ("missing" is a
path to a file that does not exist).
"""
from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core.image_processing import LuminaImageProcessor
from core.pipeline import s03_color_replacement as s03

OUT = FIXTURES / "rasterpipe" / "s03"
LUT = "common/luts/rybw4.npy"
COLOR_MODE = "4-Color (RYBW)"
arrays: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []
scratch = Path(tempfile.mkdtemp())


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else a
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored))
    return {"array": key, "dtype": a.dtype.name}


def hexes(rgb: np.ndarray) -> str:
    return "#%02x%02x%02x" % tuple(int(v) for v in rgb)


processor = LuminaImageProcessor(str(FIXTURES / LUT), COLOR_MODE)
rng = np.random.default_rng(1092)
H, W = 12, 16
lut_index = rng.integers(0, len(processor.lut_rgb), (H, W))
lut_index[:, :4] = 3  # a colour that covers several pixels
lut_index[:3, 4:] = 7
matched = np.asarray(processor.lut_rgb[lut_index], dtype=np.uint8)
material = np.asarray(processor.ref_stacks[lut_index])
solid = rng.random((H, W)) < 0.85
material[~solid] = -1
palette = np.array([[10, 20, 30], [200, 100, 50], [0, 255, 0], [9, 9, 9]], dtype=np.uint8)
quantized = palette[(np.arange(H)[:, None] // 4 + np.arange(W)[None, :] // 6) % 4]
c3, c7 = hexes(processor.lut_rgb[3]), hexes(processor.lut_rgb[7])
y, x = np.mgrid[0:H, 0:W]


def add(name: str, edits: dict[str, Any], files: dict[str, np.ndarray | None] | None = None, *,
        with_processor: bool = True, material_input: np.ndarray | None = None) -> None:
    """Runs s03.run on a fresh ctx. Arrays in edits are saved as refs; masks inside replacement_regions too."""
    material_in = np.array(material if material_input is None else material_input, copy=True)
    ctx: dict[str, Any] = {
        "matched_rgb": matched.copy(), "material_matrix": material_in, "mask_solid": solid.copy(),
        "quantized_image": quantized.copy(), "processor": processor if with_processor else None,
        "lut_metadata": None, "color_layers": 5, "layer_height_mm": 0.08,
    }
    saved_files: dict[str, Any] = {}
    for key, value in (files or {}).items():
        if value is None:
            ctx[key] = str(scratch / f"{len(cases)}_{key}_missing.npy")
            saved_files[key] = "missing"
        else:
            path = scratch / f"{len(cases)}_{key}.npy"
            np.save(path, value)
            ctx[key] = str(path)
            saved_files[key] = ref(value)
    ctx.update(edits)

    def saved(value: Any) -> Any:
        if isinstance(value, np.ndarray):
            return ref(value)
        if isinstance(value, dict):
            return {k: saved(v) for k, v in value.items()}
        if isinstance(value, list):
            return [saved(v) for v in value]
        return value

    case: dict[str, Any] = {
        "name": name, "with_processor": with_processor, "material": ref(material_in),
        "edits": saved(edits), "files": saved_files,
    }
    try:
        out = s03.run(ctx)
        case["result"] = {
            "matched_rgb": ref(out["matched_rgb"]),
            "material_matrix": ref(out["material_matrix"]),
            "height_identity_rgb": ref(out["height_identity_rgb"]),
            "material_is_input": out["material_matrix"] is material_in,
            "input_material_after": ref(material_in),
        }
        if "cloisonne_recipe_mask" in out:
            case["result"]["cloisonne_recipe_mask"] = ref(out["cloisonne_recipe_mask"])
    except Exception as error:
        case["error"] = {"type": type(error).__name__, "message": str(error).replace(str(scratch), "<scratch>")}
    cases.append(case)


def main() -> None:
    left, top = x < 7, y < 5
    add("no edits", {})
    add("color_replacements dict", {"color_replacements": {
        c3: c7, " " + c7.upper() + " ": "#FF0000", "zz": "#123456", "#010203": "#ffffff", "": "#000000",
    }})
    add("color_replacements list", {"color_replacements": [
        {"matched": c3, "replacement": "#808080"}, {"quantized_hex": c7, "replacement_color": "#00ff00"},
        {"selected_color": "#000000"}, "not a dict",
    ]})
    add("color_replacements without a processor", {"color_replacements": {c3: "#ff0000"}}, with_processor=False)
    add("replacement_regions", {"replacement_regions": [
        {"matched": c3, "quantized": hexes(palette[0]), "replacement": "#ff00ff"},
        {"matched": "#fefefe", "quantized_hex": hexes(palette[2]), "replacement": "#00ffff"},
        {"matched": "#fefefe", "replacement": "#123456"},
        {"mask": left & top, "replacement": "#204060"},
    ]})
    add("replacement_regions with masks only", {"replacement_regions": [
        {"mask": left, "replacement": "#ff8000"}, {"mask": top, "replacement": c7}, {"mask": None, "replacement": "#000000"},
        {"mask": left, "replacement": ""},
    ]})
    add("replacement_regions dict", {"replacement_regions": {c3: "#00ff00"}})
    add("replacement_regions without a processor", {"replacement_regions": [{"mask": left, "replacement": "#ff8000"}]},
        with_processor=False)
    add("both kinds of replacement", {
        "color_replacements": {c7: "#ff0000"},
        "replacement_regions": [{"matched": c3, "replacement": "#0000ff"}, {"mask": top, "replacement": "#00ff00"}],
    })

    override = matched.copy()
    override[left & top] = [255, 0, 0]
    override[y == 8] = [0, 0, 255]
    add("matched_rgb_path", {}, {"matched_rgb_path": override})
    add("matched_rgb_path without a processor", {}, {"matched_rgb_path": override}, with_processor=False)
    add("matched_rgb_path of another size", {}, {"matched_rgb_path": override[:-1]})
    add("matched_rgb_path of int16", {}, {"matched_rgb_path": override.astype(np.int16) + 256})
    add("matched_rgb_path missing", {}, {"matched_rgb_path": None})
    add("matched_rgb_path and color_replacements", {"color_replacements": {"#ff0000": "#00ff00"}},
        {"matched_rgb_path": override})

    identity = matched[::-1].copy()
    add("height_identity_rgb_path", {}, {"height_identity_rgb_path": identity})
    add("height_identity_rgb_path of another size", {}, {"height_identity_rgb_path": identity[:, :-2]})
    add("height_identity_rgb_path and matched_rgb_path", {"color_replacements": {c3: "#00ff00"}},
        {"matched_rgb_path": override, "height_identity_rgb_path": identity.astype(np.int32)})

    other = (material[::-1] % 4).astype(np.int32)
    add("material_matrix_path", {}, {"material_matrix_path": other})
    add("material_matrix_path of another shape", {}, {"material_matrix_path": other[:, :, :4]})
    add("material_matrix_path missing", {}, {"material_matrix_path": None})
    add("material_matrix_path and color_replacements", {"color_replacements": {c3: "#ff0000"}},
        {"material_matrix_path": other})

    auth = {"final_material_matrix_is_authoritative": True}
    add("authoritative", {**auth, "color_replacements": {c3: "#ff0000"}}, {"material_matrix_path": other})
    big = np.repeat(np.repeat(other, 2, axis=0), 2, axis=1)[:H * 2 - 1, :W * 2 - 3]
    mask = (np.add.outer(np.arange(big.shape[0]), np.arange(big.shape[1])) % 5) < 2
    add("authoritative with a mask", {**auth, "color_replacements": {c3: "#ff0000"}},
        {"material_matrix_path": big, "final_material_matrix_authority_mask_path": mask})
    add("authoritative with a mask of the same size", auth,
        {"material_matrix_path": other, "final_material_matrix_authority_mask_path": mask[:H, :W]})
    add("authoritative of another shape", auth, {"material_matrix_path": other[:-1]})
    add("authoritative of floats", auth, {"material_matrix_path": other.astype(np.float32)})
    add("authoritative with other layers", auth, {"material_matrix_path": other[:, :, :3]})
    add("authoritative with a 3D mask", auth,
        {"material_matrix_path": other, "final_material_matrix_authority_mask_path": np.ones((H, W, 1), bool)})
    add("authoritative with a mask of another size", auth,
        {"material_matrix_path": other, "final_material_matrix_authority_mask_path": mask[:H, :W - 1]})
    add("authoritative 2D", auth, {"material_matrix_path": other[:, :, 0]})

    cloisonne = {**auth, "enable_cloisonne": True}
    add("authoritative, cloisonne", cloisonne, {"material_matrix_path": other})
    add("authoritative with a mask, cloisonne", {**cloisonne, "cloisonne_recipe_mask": solid & (x >= 7)}, {
        "material_matrix_path": other, "final_material_matrix_authority_mask_path": mask[:H, :W]})
    add("material of 4 layers", {"color_replacements": {c3: "#ff0000"}}, material_input=material[:, :, :4])
    add("material of int32", {"color_replacements": {c3: "#ff0000"}, "replacement_regions": [
        {"mask": top, "replacement": "#00ff00"}]}, material_input=material.astype(np.int32))

    inputs = {"matched": ref(matched), "solid": ref(solid), "quantized": ref(quantized)}
    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"lut": LUT, "color_mode": COLOR_MODE, **inputs, "cases": cases})
    write_manifest(OUT, source="Upstream e31d78c8 results for synthetic input (fixed seeds) and common/luts/rybw4.npy",
                   license="AGPL-3.0-only")
    print(len(cases), "cases,", len(arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")
    for c in cases:
        if "error" in c:
            print(c["name"], c["error"])


if __name__ == "__main__":
    main()
