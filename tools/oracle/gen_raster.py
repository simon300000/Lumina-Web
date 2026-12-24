# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the raster pipeline: tests/fixtures/raster/<case>.{json,npz}.

Needs gen_common.py output. Cases marked local store their arrays in tests/local-data/raster/
and only their digests in Git. Use --only NAME to regenerate a case, --check to verify that
the current environment reproduces the committed digests without writing anything.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

from oracle_common import FIXTURES, LOCAL, save_json, save_npz, write_manifest

from config import ModelingMode
from raster_capture import capture_generate, capture_preview

OUT = FIXTURES / "raster"
HIFI, PIXEL = ModelingMode.HIGH_FIDELITY, ModelingMode.PIXEL
# Defaults of the API request models (api/schemas/converter.py).
GENERATE = dict(
    spacer_thick=1.2, structure_mode="双面", add_loop=False, loop_width=4.0, loop_length=8.0,
    loop_hole=2.5, loop_pos=None, quantize_colors=48,
)


def case(image: str, lut: str, color_mode: str, mode: ModelingMode, width: float, *,
         local: bool = False, shared: dict | None = None, **generate) -> dict:
    # Relative paths keep the recordings independent of the checkout location. Upstream still
    # matches colour mode names (RYBW, BW, ...) against the absolute path of legacy files, so
    # do not put such names in the checkout path.
    return dict(
        shared=dict(image_path=image, lut_path=f"common/luts/{lut}", target_width_mm=width,
                    color_mode=color_mode, modeling_mode=mode, quantize_colors=48, **(shared or {})),
        generate=generate, local=local,
    )


IMG, SVG = "common/images/", "common/svg/"
RYBW, CMYW = "4-Color (RYBW)", "4-Color (CMYW)"
CASES = {
    "hifi_rybw4_photo": case(IMG + "photo.png", "rybw4.npy", RYBW, HIFI, 12.0),
    "hifi_cmyw4_alpha_single": case(
        IMG + "alpha.png", "cmyw4.npy", CMYW, HIFI, 9.6, structure_mode="单面"),
    "hifi_cmyw6_photo": case(
        IMG + "photo.png", "cmyw6.npy", "6-Color (CMYWGK 1296)", HIFI, 8.0, separate_backing=True),
    "hifi_rybw6_dynamic_range": case(
        IMG + "photo.png", "rybw6.npy", "6-Color (RYBWGK 1296)", HIFI, 8.0,
        shared=dict(auto_dynamic_range=True)),
    "hifi_ext5_alpha": case(IMG + "alpha.png", "ext5.npy", "5-Color Extended", HIFI, 6.4),
    "hifi_max8_hue": case(
        IMG + "photo.png", "max8.npy", "8-Color Max", HIFI, 8.0, shared=dict(hue_weight=0.4)),
    "hifi_merged_constrained": case(
        IMG + "photo.png", "merged.npz", "Merged", HIFI, 8.0, shared=dict(use_lut_constrained=True)),
    "hifi_keyed_no_cleanup": case(
        IMG + "photo.png", "rybw4_keyed.json", RYBW, HIFI, 6.0, shared=dict(enable_cleanup=False)),
    "hifi_model_package": case(IMG + "photo.png", "model_package.msgpack", RYBW, HIFI, 6.0),
    "hifi_svg_shapes": case(SVG + "basic_shapes.svg", "rybw4.npy", RYBW, HIFI, 12.0),
    "hifi_bw_outline_loop": case(
        IMG + "alpha.png", "bw.npy", "BW (Black & White)", HIFI, 6.4,
        enable_outline=True, outline_width=1.0, add_loop=True),
    "hifi_fully_transparent": case(IMG + "fully_transparent.png", "rybw4.npy", RYBW, HIFI, 2.0),
    "pixel_rybw4": case(IMG + "pixel_art.png", "rybw4.npy", RYBW, PIXEL, 13.6),
    "pixel_cmyw4_remap": case(IMG + "pixel_art.png", "cmyw4_remap.npy", CMYW, PIXEL, 6.8),
    "pixel_bw_single": case(
        IMG + "alpha.png", "bw.npy", "BW (Black & White)", PIXEL, 20.4, structure_mode="单面"),
    "pixel_max8_coating": case(
        IMG + "pixel_art_palette.png", "max8.npy", "8-Color Max", PIXEL, 13.6,
        structure_mode="单面", enable_coating=True),
    "pixel_ext5_one_pixel": case(IMG + "one_pixel.png", "ext5.npy", "5-Color Extended", PIXEL, 2.0),
    "pixel_rybw6_photo": case(
        IMG + "photo.png", "rybw6.npy", "6-Color (RYBWGK 1296)", PIXEL, 16.8, separate_backing=True),
    # 1024x768 = 786,432 pixels: uses the sampled K-Means path (> 500,000 pixels).
    "hifi_large": case(
        "../local-data/common/photo_large.png", "rybw4.npy", RYBW, HIFI, 102.4, local=True),
}


def run_case(spec: dict) -> tuple[dict, dict]:
    generate, arrays, _ = capture_generate(**{**GENERATE, **spec["shared"], **spec["generate"]})
    preview, preview_arrays, _ = capture_preview(**spec["shared"])
    return {"generate": generate, "preview": preview}, {**arrays, **preview_arrays}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", action="append")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    os.chdir(FIXTURES)
    failed = []
    for name in args.only or CASES:
        index, arrays = run_case(CASES[name])
        if args.check:
            current = json.loads(json.dumps(index))
            same = current == json.loads((OUT / f"{name}.json").read_text(encoding="utf-8"))
            print(f"{name}: {'same' if same else 'DIFFERENT'}", flush=True)
            if not same:
                failed.append(name)
            continue
        save_json(OUT / f"{name}.json", index)
        target = (LOCAL if CASES[name]["local"] else FIXTURES) / "raster" / f"{name}.npz"
        save_npz(target, **arrays)
        errors = {k: v["error"] for k, v in index.items()}
        print(f"{name}: {len(arrays)} arrays, {target.stat().st_size / 1024:.0f} KiB, errors={errors}", flush=True)
    if not args.check:
        write_manifest(OUT, source="Upstream ec3df716 outputs (hifi_bw_outline_loop: e31d78c8) for the synthetic samples in ../common",
                       license="AGPL-3.0-only")
    if failed:
        sys.exit(f"not reproducible: {failed}")


if __name__ == "__main__":
    main()
