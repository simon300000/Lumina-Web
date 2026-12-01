# SPDX-License-Identifier: AGPL-3.0-only
"""Generates the shared synthetic samples in tests/fixtures/common/ (LUTs, images, SVGs).

Everything is computed from constants below: no third-party image, LUT or SVG data is used.
The one image that is too large for Git goes to tests/local-data/common/.
"""
from __future__ import annotations

import io
import json
import os
import shutil

from oracle_common import (
    DATA, FIXTURES, LOCAL, array_digest, deterministic, save_json, save_npz, sha256_file, write_manifest,
)

import msgpack
import numpy as np
from PIL import Image

deterministic()

from config import ColorSystem, LUTMetadata, PaletteEntry
from core.pipeline.processing_ops.lut_loader import load_lut
from utils.lut_manager import LUTManager

OUT = FIXTURES / "common"
LUTS, IMAGES, SVGS = OUT / "luts", OUT / "images", OUT / "svg"

# --------------------------------------------------------------------------------------------
# LUTs: the colour of a stack is a simple layer-by-layer opacity blend over a white base.

OPACITY = {"White": 0.28, "Black": 0.72}
DEFAULT_OPACITY = 0.46


def slots(mode: str) -> tuple[list[str], np.ndarray]:
    conf = ColorSystem.get(mode)
    return conf["slots"], np.array([conf["preview"][i][:3] for i in range(len(conf["slots"]))], float)


def stack_colors(stacks: np.ndarray, rgb: np.ndarray, names: list[str]) -> np.ndarray:
    """stacks is Top2Bottom (index 0 = viewing surface); -1 is air."""
    alpha = np.array([next((v for k, v in OPACITY.items() if k in n), DEFAULT_OPACITY) for n in names])
    color = np.full((len(stacks), 3), 250.0)
    for layer in range(stacks.shape[1] - 1, -1, -1):
        ids = stacks[:, layer]
        solid = ids >= 0
        a = alpha[ids[solid], None]
        color[solid] = color[solid] * (1.0 - a) + rgb[ids[solid]] * a
    return np.rint(color).astype(np.uint8)


def legacy_stacks(mode: str, shape: tuple[int, ...]) -> np.ndarray:
    """Asks upstream for the recipe order it assigns to a legacy .npy of this size."""
    probe = DATA / "tmp" / "probe.npy"
    np.save(probe, np.full((*shape, 3), 255, np.uint8))
    return np.asarray(load_lut(str(probe), mode)["ref_stacks"])


LEGACY = {
    "bw": ("BW (Black & White)", (6, 6)),
    "rybw4": ("4-Color (RYBW)", (32, 32)),
    "cmyw4": ("4-Color (CMYW)", (32, 32)),
    "cmyw6": ("6-Color (CMYWGK 1296)", (36, 36)),
    "rybw6": ("6-Color (RYBWGK 1296)", (36, 36)),
    "ext5": ("5-Color Extended", (2468,)),
    "max8": ("8-Color Max", (74, 37)),
}


def metadata(mode: str, names: list[str], rgb: np.ndarray, layers: int) -> LUTMetadata:
    return LUTMetadata(
        palette=[PaletteEntry(n, "PLA Basic", "#%02X%02X%02X" % tuple(int(v) for v in c))
                 for n, c in zip(names, rgb)],
        manufacturer="Lumina-Web Test", type="PLA", color_mode=mode, max_color_layers=layers,
    )


def make_luts() -> dict:
    LUTS.mkdir(parents=True)
    cases = {}
    colors = {}
    for name, (mode, shape) in LEGACY.items():
        stacks = legacy_stacks(mode, shape)
        names, rgb = slots(mode)
        table = stack_colors(stacks, rgb, names)
        colors[name] = (mode, names, rgb, stacks, table)
        # Upstream ignores the last 4 cells of the 6x6 black/white card.
        full = np.full((int(np.prod(shape)), 3), 250, np.uint8)
        full[: len(table)] = table
        np.save(LUTS / f"{name}.npy", full.reshape(*shape, 3))
        cases[f"{name}.npy"] = mode

    # Legacy 4-colour edge cases: channel order remapping and the blue outlier filter.
    mode, names, rgb, stacks, table = colors["cmyw4"]
    order = np.array([0, 3, 1, 2])
    np.save(LUTS / "cmyw4_remap.npy", stack_colors(stacks, rgb[order], names).reshape(32, 32, 3))
    cases["cmyw4_remap.npy"] = mode
    mode, names, rgb, stacks, table = colors["rybw4"]
    outliers = table.copy()
    outliers[np.flatnonzero(~(stacks == 3).any(axis=1))[::40]] = (35, 105, 195)
    np.save(LUTS / "rybw4_outliers.npy", outliers.reshape(32, 32, 3))
    cases["rybw4_outliers.npy"] = mode

    # Files that carry their own recipes.
    keep = np.arange(0, 1024, 11)
    meta = metadata(mode, names, rgb, 5)
    LUTManager.save_keyed_json(str(LUTS / "rybw4_keyed.json"), table[keep], stacks[keep].astype(np.int32), meta)
    cases["rybw4_keyed.json"] = mode
    payload = json.loads((LUTS / "rybw4_keyed.json").read_text(encoding="utf-8"))
    (LUTS / "rybw4_keyed.msgpack").write_bytes(msgpack.packb(payload, use_bin_type=True))
    cases["rybw4_keyed.msgpack"] = mode
    save_json(LUTS / "rybw4_flat.json", [
        {"recipe": [names[i] for i in stacks[k]], "rgb": table[k].tolist(), "source": "synthetic"}
        for k in keep[:24]
    ])
    cases["rybw4_flat.json"] = mode

    mode8, names8, rgb8, stacks8, table8 = colors["max8"]
    merged = np.concatenate([stacks8[::19], stacks8[7::301]]).astype(np.int32)
    merged[-5:, 0] = -1
    LUTManager.save_npz_with_metadata(
        str(LUTS / "merged.npz"), stack_colors(merged, rgb8, names8), merged, metadata("Merged", names8, rgb8, 5))
    cases["merged.npz"] = "Merged"
    np.savez(LUTS / "merged_plain.npz", rgb=table8[::23], stacks=stacks8[::23].astype(np.int32))
    cases["merged_plain.npz"] = "Merged"
    np.save(LUTS / "merged_placeholder.npy", table8[::27])
    cases["merged_placeholder.npy"] = "Merged"

    # Minimal ModelPackage v2 with two modes. The vendor has no bundled upstream data.
    def package_mode(layers: int, height: float, step: int) -> dict:
        ids = np.arange(0, 4**layers, step)
        recipes = (ids[:, None] // 4 ** np.arange(layers) % 4).astype(np.uint8)
        rgb_ = stack_colors(recipes.astype(int), rgb, names).astype(np.float32) / 255.0
        lab = np.stack([rgb_.mean(1) * 100, (rgb_[:, 0] - rgb_[:, 1]) * 80, (rgb_[:, 1] - rgb_[:, 2]) * 80], 1)
        return {
            "color_layers": layers, "layer_height_mm": height, "layer_order": "Top2Bottom",
            "base_channel_key": "White|PLA Basic", "num_candidates": len(ids),
            "candidate_recipes": recipes.tobytes(), "pred_lab": lab.astype("<f4").tobytes(),
        }
    (LUTS / "model_package.msgpack").write_bytes(msgpack.packb({
        "schema_version": 2, "name": "Lumina-Web Test package",
        "scope": {"vendor": "LuminaWebTest", "material_type": "PLA Test"},
        "channel_keys": [f"{n}|PLA Basic" for n in names],
        "defaults": {"threshold": 5.0, "margin": 0.7},
        "modes": [package_mode(5, 0.08, 5), package_mode(10, 0.04, 8191)],
    }, use_bin_type=True))
    cases["model_package.msgpack"] = "4-Color (RYBW)"

    # Invalid files. The object arrays hold plain strings and must be rejected unread.
    buffer = io.BytesIO()
    np.save(buffer, np.array([["x", 1]], dtype=object), allow_pickle=True)
    (LUTS / "bad_object.npy").write_bytes(buffer.getvalue())
    np.savez(LUTS / "bad_object_stacks.npz", rgb=table[:8], stacks=np.array([[0, None]] * 8, dtype=object))
    (LUTS / "bad_truncated.npy").write_bytes((LUTS / "rybw4.npy").read_bytes()[:700])
    (LUTS / "bad_syntax.json").write_text('{"palette": {', encoding="utf-8")
    (LUTS / "bad_truncated.msgpack").write_bytes((LUTS / "rybw4_keyed.msgpack").read_bytes()[:500])
    (LUTS / "bad_empty.npy").write_bytes(b"")
    for bad in sorted(p.name for p in LUTS.glob("bad_*")):
        cases[bad] = "4-Color (RYBW)"
    return cases


def lut_expectations(cases: dict) -> None:
    """What upstream loads from every file (through both entry points)."""
    arrays, info = {}, {}
    os.chdir(OUT)  # keep reported paths relative
    for name, mode in cases.items():
        path = f"luts/{name}"
        entry: dict = {"color_mode": mode}
        try:
            data = load_lut(path, mode)
            key = name.replace(".", "_")
            for field in ("lut_rgb", "lut_lab", "ref_stacks"):
                arrays[f"{key}__{field}"] = np.asarray(data[field])
            runtime = data["predictive_runtime"]
            entry.update({k: data[k] for k in (
                "layer_order", "layer_count", "source_kind", "native_reference_source", "predictive_modes",
                "predictive_threshold", "predictive_margin", "requested_color_layers",
                "requested_layer_height_mm", "predictive_warnings")})
            entry["predictive_mode_key"] = runtime.mode_key if runtime is not None else None
        except Exception as exc:  # the error itself is the expected result
            entry["error"] = {"type": type(exc).__name__, "message": str(exc).replace(str(LUTS), "<luts>")}
        try:
            rgb, stacks, meta = LUTManager.load_lut_with_metadata(path)
            entry["metadata"] = {
                "color_mode": meta.color_mode, "max_color_layers": meta.max_color_layers,
                "layer_height_mm": meta.layer_height_mm, "line_width_mm": meta.line_width_mm,
                "base_layers": meta.base_layers, "base_channel_idx": meta.base_channel_idx,
                "layer_order": meta.layer_order, "palette": [vars(e) for e in meta.palette],
                "schema_version": meta.schema_version, "capabilities": meta.capabilities,
                "rgb_shape": rgb.shape, "rgb_dtype": rgb.dtype.str,
                "stacks_shape": None if stacks is None else stacks.shape,
                "stacks_dtype": None if stacks is None else stacks.dtype.str,
            }
        except Exception as exc:
            entry["metadata_error"] = {
                "type": type(exc).__name__, "message": str(exc).replace(str(LUTS), "<luts>")}
        info[name] = entry
    save_npz(OUT / "expected" / "luts.npz", **arrays)
    save_json(OUT / "expected" / "luts.json", info)


# --------------------------------------------------------------------------------------------
# Images


def noise(h: int, w: int, seed: int) -> np.ndarray:
    """Integer hash noise in 0..255, independent of any library's random generator."""
    y, x = np.mgrid[0:h, 0:w].astype(np.uint32)
    n = x * np.uint32(374761393) + y * np.uint32(668265263) + np.uint32(seed) * np.uint32(2246822519)
    n = (n ^ (n >> np.uint32(13))) * np.uint32(1274126177)
    return ((n ^ (n >> np.uint32(16))) & np.uint32(255)).astype(np.int64)


def photo(h: int, w: int) -> np.ndarray:
    """Photo-like: smooth sky and ground gradients, a shaded ball and slight grain."""
    y, x = np.mgrid[0:h, 0:w]
    u, v = x / (w - 1), y / (h - 1)
    sky = np.stack([90 + 120 * v, 150 + 70 * v, 235 - 50 * u], -1)
    ground = np.stack([70 + 60 * u, 120 - 50 * (v - 0.6), 45 + 20 * u], -1)
    img = np.where((v > 0.62 + 0.04 * (4 * u * (1 - u)))[..., None], ground, sky)
    cx, cy, r = 0.42 * w, 0.52 * h, 0.27 * h
    d2 = ((x - cx) ** 2 + (y - cy) ** 2) / (r * r)
    light = np.clip(1 - ((x - cx + r * 0.4) ** 2 + (y - cy + r * 0.4) ** 2) / (2.2 * r * r), 0, 1)
    ball = np.stack([110 + 140 * light, 25 + 110 * light, 35 + 70 * light], -1)
    img = np.where((d2 < 1)[..., None], ball, img)
    img = img + (noise(h, w, 1)[..., None] - 127.5) / 32.0
    return np.clip(np.floor(img + 0.5), 0, 255).astype(np.uint8)


PIXEL_ROWS = [  # one character per pixel; "." is transparent
    "................", "......KKKK......", "....KKRRRRKK....", "...KRRRWWRRRK...",
    "..KRRRRWWRRRRK..", "..KRWWRRRRWWRK..", ".KRRWWRRRRWWRRK.", ".KRRRRRRRRRRRRK.",
    ".KKKKKKKKKKKKKK.", "..KYYKYYYYKYYK..", "..KYYKYYYYKYYK..", "...KYYYYYYYYK...",
    "...KYYBBBBYYK...", "....KYYYYYYK....", ".....KKKKKK..G..", "............GGG.",
]
PIXEL_COLORS = {
    "K": (24, 20, 37), "R": (210, 38, 48), "W": (255, 255, 255),
    "Y": (244, 220, 60), "B": (18, 78, 190), "G": (40, 160, 70),
}


def make_images() -> None:
    IMAGES.mkdir(parents=True)
    small = photo(120, 160)
    Image.fromarray(photo(240, 320)).save(IMAGES / "photo.png")
    Image.fromarray(small).save(IMAGES / "photo.jpg", quality=92, subsampling=2)
    exif = Image.Exif()
    exif[0x0112] = 6
    Image.fromarray(small[:60, :100]).save(IMAGES / "photo_exif6.jpg", quality=95, subsampling=0, exif=exif)
    Image.fromarray(small).save(IMAGES / "photo_lossless.webp", lossless=True)
    Image.fromarray(small[:60, :80]).save(IMAGES / "photo.bmp")

    # Alpha levels around MIN_PRINTABLE_ALPHA (10), with a soft disc edge.
    h = w = 96
    y, x = np.mgrid[0:h, 0:w]
    rgba = np.zeros((h, w, 4), np.uint8)
    rgba[..., 0], rgba[..., 1], rgba[..., 2] = x * 2 + 40, y * 2 + 30, 200 - x
    distance = (x - 47.5) ** 2 + (y - 47.5) ** 2
    rgba[..., 3] = np.clip((2000 - distance) / 2, 0, 255).astype(np.uint8)
    for i, a in enumerate((0, 1, 9, 10, 11, 127, 128, 254, 255)):
        rgba[:8, i * 10:i * 10 + 10, 3] = a
    Image.fromarray(rgba).save(IMAGES / "alpha.png")
    Image.fromarray(np.zeros((16, 16, 4), np.uint8)).save(IMAGES / "fully_transparent.png")

    pixels = np.zeros((16, 16, 4), np.uint8)
    for row, text in enumerate(PIXEL_ROWS):
        for col, char in enumerate(text):
            if char != ".":
                pixels[row, col] = (*PIXEL_COLORS[char], 255)
    Image.fromarray(pixels).save(IMAGES / "pixel_art.png")
    Image.fromarray(pixels).convert("P", palette=Image.Palette.ADAPTIVE, colors=8).save(
        IMAGES / "pixel_art_palette.png")
    Image.fromarray(np.array([[[200, 30, 40]]], np.uint8)).save(IMAGES / "one_pixel.png")

    ramp = np.add.outer(np.arange(64) * 257, np.arange(64) * 770).astype(np.uint16)
    Image.fromarray(ramp).save(IMAGES / "gray16.png")
    Image.fromarray((ramp >> 8).astype(np.uint8)).save(IMAGES / "gray8.png")
    cone = np.clip(255 - 8 * np.sqrt((x[:64, :64] - 31.5) ** 2 + (y[:64, :64] - 31.5) ** 2), 0, 255)
    Image.fromarray(np.rint(cone).astype(np.uint8)).save(IMAGES / "heightmap.png")
    (IMAGES / "bad_truncated.png").write_bytes((IMAGES / "photo.png").read_bytes()[:2000])
    (IMAGES / "bad_empty.png").write_bytes(b"")

    local = LOCAL / "common"
    local.mkdir(parents=True, exist_ok=True)
    Image.fromarray(photo(768, 1024)).save(local / "photo_large.png")  # 786,432 pixels

    # Pixels as Pillow decodes them, before any EXIF rotation or mode conversion.
    decoded, info = {}, {}
    for path in [*sorted(IMAGES.iterdir()), local / "photo_large.png"]:
        try:
            with Image.open(path) as img:
                img.load()
                array = np.asarray(img)
                info[path.name] = {
                    "format": img.format, "mode": img.mode, "size": img.size,
                    "orientation": img.getexif().get(0x0112), "array_sha256": array_digest(array),
                    "file_sha256": sha256_file(path),
                }
                if path.suffix in {".jpg"}:
                    decoded[path.name.replace(".", "_")] = array
        except Exception as exc:
            info[path.name] = {"error": {"type": type(exc).__name__}}
    save_npz(OUT / "expected" / "decoded.npz", **decoded)
    save_json(OUT / "expected" / "images.json", info)


# --------------------------------------------------------------------------------------------
# SVGs

SVG_HEAD = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"'
SVG = {
    "basic_shapes": ('width="60mm" height="40mm" viewBox="0 0 60 40"', """
  <rect x="2" y="2" width="20" height="14" rx="3" fill="#d22630"/>
  <circle cx="36" cy="10" r="7" fill="#124ebe"/>
  <ellipse cx="50" cy="28" rx="8" ry="5" fill="rgb(244,220,60)"/>
  <polygon points="4,36 14,20 24,36" fill="green"/>
  <path d="M28 36 C30 20 40 20 42 36 Q35 30 28 36 Z" fill="#181425"/>"""),
    "gradient": ('viewBox="0 0 40 40"', """
  <defs>
    <linearGradient id="a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d22630"/><stop offset="1" stop-color="#124ebe"/></linearGradient>
    <radialGradient id="b"><stop offset="0" stop-color="white"/><stop offset="1" stop-color="#28a046" stop-opacity=".5"/></radialGradient>
  </defs>
  <rect x="2" y="2" width="36" height="16" fill="url(#a)"/>
  <circle cx="20" cy="29" r="9" fill="url(#b)"/>"""),
    "paint_order": ('viewBox="0 0 40 30"', """
  <path d="M4 4H20V26H4Z" fill="#d22630" stroke="#d22630" stroke-width="0.5" stroke-linejoin="round" paint-order="stroke fill"/>
  <path d="M20 4H36V26H20Z" fill="#124ebe" stroke="#124ebe" stroke-width="0.5" stroke-linejoin="round" paint-order="stroke fill"/>"""),
    "strokes": ('viewBox="0 0 40 30"', """
  <g fill="none" stroke="#181425" stroke-width="2">
    <path d="M4 5H36" stroke-linecap="round"/>
    <path d="M4 12L18 22L36 12" stroke-linejoin="bevel"/>
    <path d="M4 26H36" stroke-dasharray="4 2 1 2" stroke-dashoffset="1"/>
  </g>"""),
    "clip_path": ('viewBox="0 0 40 40"', """
  <defs>
    <clipPath id="c"><circle cx="20" cy="20" r="12"/></clipPath>
    <clipPath id="d" clipPathUnits="objectBoundingBox"><rect x=".25" y="0" width=".5" height="1"/></clipPath>
  </defs>
  <g clip-path="url(#c)"><rect width="20" height="40" fill="#d22630"/><rect x="20" width="20" height="40" fill="#124ebe"/></g>
  <rect x="30" y="30" width="8" height="8" fill="#28a046" clip-path="url(#d)"/>"""),
    "short_arcs": ('viewBox="0 0 20 20"', """
  <path d="M2 5 A3 3 0 0 1 2.02 4.9 L10 4 A2 2 0 1 1 10.001 8 A.5 .5 30 0 0 9.99 8.01 L2 8 Z" fill="#d22630"/>
  <path d="M4 12 a4 2 15 1 0 8 0 a4 2 15 1 0 -8 0 Z M14 12 A0 0 0 0 1 18 12 L16 17 Z" fill="#124ebe"/>"""),
    "nested_viewbox": ('width="200" height="100" viewBox="0 0 100 50"', """
  <svg x="5" y="5" width="40" height="40" viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet"><rect width="10" height="10" fill="#d22630"/><svg x="2" y="2" width="6" height="4" viewBox="0 0 3 4" preserveAspectRatio="none"><circle cx="1.5" cy="2" r="1.5" fill="white"/></svg></svg>
  <svg x="55" y="5" width="40" height="40" viewBox="-5 -5 20 10" preserveAspectRatio="xMinYMax slice"><rect x="-5" y="-5" width="20" height="10" fill="#124ebe"/></svg>"""),
    "use_transform": ('viewBox="0 0 60 40"', """
  <defs><path id="leaf" d="M0 0 Q6 -6 12 0 Q6 6 0 0Z"/><symbol id="dot" viewBox="0 0 4 4"><circle cx="2" cy="2" r="2"/></symbol></defs>
  <g transform="translate(20 20)" fill="#28a046">
    <use xlink:href="#leaf"/><use href="#leaf" transform="rotate(120)"/><use href="#leaf" transform="rotate(240) scale(1.2 .8)"/>
  </g>
  <use href="#dot" x="44" y="8" width="10" height="10" fill="#f4dc3c"/>
  <use href="#leaf" x="40" y="30" transform="skewX(10) matrix(1 0 0 -1 0 60)" fill="#124ebe"/>"""),
    "holes": ('viewBox="0 0 60 30"', """
  <path fill-rule="evenodd" fill="#d22630" d="M2 2H28V28H2Z M6 6H24V24H6Z M10 10H20V20H10Z"/>
  <path fill-rule="nonzero" fill="#124ebe" d="M32 2H58V28H32Z M36 6V24H54V6Z M40 10H50V20H40Z"/>"""),
    "touching": ('viewBox="0 0 30 30"', """
  <path d="M2 2H15V15H2Z" fill="#d22630"/><path d="M15 2H28V15H15Z" fill="#124ebe"/>
  <path d="M15 15H28V28H15Z" fill="#f4dc3c"/><path d="M2 15.02H14.98V28H2Z" fill="#28a046"/>"""),
    "occlusion": ('viewBox="0 0 40 40"', """
  <rect x="2" y="2" width="36" height="36" fill="#f4dc3c"/>
  <circle cx="16" cy="16" r="12" fill="#d22630"/>
  <circle cx="24" cy="24" r="12" fill="#124ebe" fill-opacity=".6"/>
  <rect x="10" y="10" width="8" height="8" fill="#fff"/><rect x="10" y="10" width="8" height="8" fill="#181425"/>"""),
    "css": ('viewBox="0 0 40 20"', """
  <style>.a{fill:#d22630}.b{fill:#124ebe;opacity:1}#c{display:none}rect.d{visibility:hidden}</style>
  <rect class="a" x="1" y="1" width="8" height="18"/><rect class="b" x="11" y="1" width="8" height="18"/>
  <rect id="c" x="21" y="1" width="8" height="18"/><rect class="d" x="31" y="1" width="8" height="8"/>
  <rect class="a" style="fill: #28a046" x="31" y="11" width="8" height="8"/>"""),
    "mask_pattern": ('viewBox="0 0 40 20"', """
  <defs>
    <mask id="m"><rect width="20" height="20" fill="white"/><circle cx="10" cy="10" r="5" fill="black"/></mask>
    <pattern id="p" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="2" height="2" fill="#124ebe"/></pattern>
  </defs>
  <rect width="20" height="20" fill="#d22630" mask="url(#m)"/><rect x="20" width="20" height="20" fill="url(#p)"/>"""),
    "empty": ('viewBox="0 0 10 10"', ""),
    "no_fill": ('viewBox="0 0 10 10"', '\n  <rect width="10" height="10" fill="none"/>'),
}


def make_svgs() -> None:
    SVGS.mkdir(parents=True)
    for name, (attrs, body) in SVG.items():
        (SVGS / f"{name}.svg").write_text(f"{SVG_HEAD} {attrs}>{body}\n</svg>\n", encoding="utf-8")
    (SVGS / "bad_truncated.svg").write_text(f'{SVG_HEAD} viewBox="0 0 10 10"><rect width="4"', encoding="utf-8")
    (SVGS / "bad_not_svg.svg").write_text("not an svg\n", encoding="utf-8")
    (SVGS / "bad_zero_bytes.svg").write_bytes(b"")


if __name__ == "__main__":
    for directory in (LUTS, IMAGES, SVGS, OUT / "expected"):
        shutil.rmtree(directory, ignore_errors=True)
    lut_expectations(make_luts())
    make_images()
    make_svgs()
    write_manifest(OUT, source="Synthetic; computed entirely by tools/oracle/gen_common.py", license="AGPL-3.0-only")
    print(f"wrote {OUT}")
