# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of LUT discovery and loading in utils/lut_manager.py, for .npy, .json and .npz files.

    tools/oracle/run.sh python tools/oracle/gen_lut_library.py           # writes tests/fixtures/lut/library/
    tools/oracle/run.sh python tools/oracle/gen_lut_library.py --check   # writes to build/ to compare

Every file is made here with formulas. No user file, public LUT or bundled ChromaPrint3D data is used. msgpack
stage model JSON files are not covered yet. Bundled ChromaPrint3D data is read from upstream, never copied.
The comparison rules are in web/test/lut_library.test.ts.
"""
from __future__ import annotations

import hashlib
import io
import json
import shutil
import sys
from pathlib import Path
from typing import Any, Callable

import msgpack
import numpy as np

from oracle_common import DATA, FIXTURES, UPSTREAM, array_digest, deterministic, save_json

deterministic()

from config import LUTMetadata, PaletteEntry
from utils.lut_manager import LUTManager

OUT = (DATA if "--check" in sys.argv[1:] else FIXTURES) / "lut" / "library"
if OUT.exists():
    shutil.rmtree(OUT)
ROOT = OUT / "lut-preset"
rng = np.random.default_rng(1202)


def put(relative: str, data: bytes | str) -> None:
    path = ROOT / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data.encode("utf-8") if isinstance(data, str) else data)


def npy(array: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    np.save(buffer, array)
    return buffer.getvalue()


def npz(**arrays: Any) -> bytes:
    buffer = io.BytesIO()
    np.savez(buffer, **arrays)
    return buffer.getvalue()


def colors(count: int, dtype: Any = np.uint8) -> np.ndarray:
    return rng.integers(0, 256, (count, 3)).astype(dtype)


def keyed(entries: list[Any], **meta: Any) -> str:
    return json.dumps({**meta, "entries": entries}, ensure_ascii=False)


PALETTE4 = {"White": {"material": "PLA Basic"}, "Red": {"material": "PLA Basic"},
            "Yellow": {"material": "PLA Basic"}, "Blue": {"material": "PLA Basic", "hex_color": "#0000FF"}}
rgb32 = colors(32)

# ---- .npy: no metadata, dtype and shape are kept ----
put("Custom/a.npy", npy(colors(1024).reshape(32, 32, 3)))
put("Custom/a.json", keyed([{"rgb": [1, 2, 3], "recipe": ["White", "Red", "Yellow", "Blue", "White"]}],
                           palette=PALETTE4, color_mode="4-Color (RYBW)"))
put("Custom/flat8色.npy", npy(colors(2738)))
put("Custom/int64.npy", npy(colors(36, np.int64)))
put("Custom/float.npy", npy(colors(30, np.float64) + 0.5))
put("Custom/uint16.npy", npy((colors(1296, np.uint16) * 300)))
put("Custom/one_dim.npy", npy(colors(4).reshape(-1)))
put("Custom/empty.npy", npy(np.zeros((0, 3), dtype=np.uint8)))
put("Custom/bad_object.npy", npy(np.array([1, "x"], dtype=object)))
put("Custom/bad_truncated.npy", npy(colors(64))[:100])
put("Custom/bad_empty.npy", b"")
put("Custom/bad_text.npy", "not an array")
put("BW 黑白.npy", npy(rgb32))
put("RYBW top.npy", npy(colors(1024)))
put("ab-BW-cd.npy", npy(colors(5)))
put("sub/dir/CMYW 6-color.npy", npy(colors(1296)))
put("sub/5COLOR.npy", npy(colors(2468)))
put("UPPER.NPY", npy(colors(4)))
put(".hidden.npy", npy(colors(4)))
put("Custom/.dot/h.npy", npy(colors(4)))
put("_sync/luts/x.npy", npy(colors(4)))
put("_syncx/x.npy", npy(colors(4)))
put("Cloud/v/m.npy", npy(colors(4)))

# ---- .json: keyed and flat-list formats ----
recipes = [["White", "Red", "Yellow", "Blue", "White"], ["Air", "Red", "Red", "Red", "Red"], ["0", "1", "+2", " 3 ", "1"],
           [0, 1, 2, 3, 3], ["Unknown", "1.5", "x", "Air", "Blue"], [True, None, 1.0, 1, 1], [1, 2, 3, 4], [1, 2, 3, 4, 5, 6],
           "not a list", [2147483648, 0, 0, 0, 0], ["2147483647", "-2147483648", 0, 0, 0]]
entries: list[Any] = [{"rgb": [i * 7, 300 - i, -5 + i], "hex": "#000000" if i % 2 else None, "recipe": r}
                      for i, r in enumerate(recipes)]
entries += [5, {"recipe": [0, 1, 2, 3, 0]}, {"rgb": [1, 2]}, {"rgb": ["1", 2.9, True], "recipe": [0, 0, 0, 0, 0]},
            {"rgb": [None, 1, 2], "recipe": [0, 0, 0, 0, 0]}, {"rgb": "abc", "recipe": [0, 0, 0, 0, 0]},
            {"rgb": [1e300, -1e300, 0.5], "recipe": [3, 3, 3, 3, 3]}]
put("Custom/keyed.json", keyed(entries, palette=PALETTE4, color_mode="4color", max_color_layers=5,
                               layer_height_mm=0.1, manufacturer="M", x_extra={"b": 1, "a": [1.0]}))
put("Custom/keyed6.json", keyed([{"rgb": [1, 1, 1], "recipe": [0, 1, 2, 3, 0, 1]}, {"rgb": [2, 2, 2], "recipe": [0, 1, 2, 3, 0]},
                                 {"rgb": [3, 3, 3], "recipe": [0, 1, 2, 3]}],
                                palette=PALETTE4, max_color_layers=6))
put("Custom/keyed_nopalette.json", keyed([{"rgb": [9, 9, 9], "recipe": ["White", "Cyan", "x", "Yellow", "Cyan"]}],
                                         color_mode="CMYW"))
put("Custom/keyed_order.json", keyed([{"rgb": [5, 6, 7], "recipe": ["2", "10", "1", "x", "2"]}, {"rgb": [5, 6, 7], "recipe": ["2", "10", "1", "1", "2"]}],
                                     palette={"2": {}, "10": {"material": "B"}, "1": {"hex_color": "#111111"}}))
put("Custom/keyed_missing.json", keyed([{"rgb": [i, i, i], "recipe": [-1, -1, -1, -1, -1]} for i in range(32)]))
put("Custom/keyed_count.json", keyed([{"rgb": [i % 256, 0, 0], "recipe": []} for i in range(1296)],
                                     palette=[{"color": "Red", "material": "P"}, {"color": "Blue"}]))
put("Custom/keyed_mode.json", keyed([], color_mode="  RYBWGK  ", palette={"Cyan": {}}))
put("Custom/keyed_bad_layers.json", keyed([{"rgb": [1, 2, 3], "recipe": [0]}], max_color_layers="x"))
# Entries with only Lab values (colormath, through float32). Grid values and rows that are left out.
lab_rows: list[Any] = [[l, a, b] for l in (0, 12.5, 50, 87.25, 100) for a in (-90, -20.5, 0, 33, 110) for b in (-100, -7, 0, 64.5, 127)]
lab_rows += [[50, 0.1, 1e-7], [53.2408, 80.0925, 67.2032], [120, 0, 0], [-5, 0, 0], ["50", "1e1", True], [None, 0, 0],
             ["x", 0, 0], [float("nan"), 0, 0], [1e39, 0, 0], "abc", {"a": 1, "b": 2, "c": 3}, [1, 2]]
put("Custom/keyed_lab.json", keyed([{"lab": lab, "recipe": ["White", "Red", "Yellow", "Blue", "White"]} for lab in lab_rows],
                                   palette=PALETTE4))
put("Custom/flat.json", json.dumps([
    {"recipe": ["White", "Red", "Air", "Blue", "1"], "rgb": [10, 20, 30], "source": "s"},
    {"recipe": ["Red", "Red", "Red", "Red", "Red"], "rgb": [300, -4, 5]}, {"recipe": "x", "rgb": [1, 2, 3]},
    {"recipe": ["Green"]}, 7, {"rgb": [1, 2]}, {"recipe": ["Black", "Black", "Black", "Black", "Black", "Black"], "rgb": [0, 0, 0]},
]))
put("Custom/flat_numeric.json", json.dumps([{"recipe": [i % 3, 0, 1, 2, 1], "rgb": [i, i, i]} for i in range(6)]))
put("Custom/flat_missing.json", json.dumps([{"recipe": [-1, -1, -1, -1, -1], "rgb": [i, i, i]} for i in range(1024)]))
put("Custom/flat_bad_rgb.json", json.dumps([{"recipe": [0, 0, 0, 0, 0], "rgb": ["x", 1, 2]}]))
put("Custom/bad_syntax.json", '{"palette": {')
put("Custom/bad_utf8.json", b'{"name": "\xff"}')
put("Custom/scalar.json", "5")
put("Custom/string.json", '"text"')
put("Custom/nested_mode.json", json.dumps({"color_mode": "8-Color", "entries": []}))

# ---- .npz: rgb, stacks and metadata_json ----
meta = LUTMetadata(palette=[PaletteEntry("White"), PaletteEntry("Red", "PETG", "#FF0000")], color_mode="Merged",
                   max_color_layers=5, extensions={"note": "x"}).to_dict()
stacks = rng.integers(-1, 8, (40, 5)).astype(np.int32)
put("Custom/merged.npz", npz(rgb=colors(40), stacks=stacks, metadata_json=np.array(json.dumps(meta))))
put("Custom/plain.npz", npz(rgb=colors(12, np.int16), stacks=stacks[:12].astype(np.int64)))
put("Custom/no_rgb.npz", npz(stacks=stacks))
put("Custom/object_stacks.npz", npz(rgb=colors(8), stacks=np.array([[0, None]] * 8, dtype=object)))
put("Custom/bad_meta.npz", npz(rgb=colors(3), metadata_json=np.array("{not json")))
put("Custom/meta_mode.npz", npz(rgb=colors(3), metadata_json=np.array(json.dumps({"color_mode": "6color", "palette": {"Red": {}}}))))
put("Custom/meta_list.npz", npz(rgb=colors(3), metadata_json=np.array("[1, 2]")))
put("Custom/bad_zip.npz", b"PK\x03\x04 not a zip")
put("Cloud/merged3d.npz", npz(rgb=colors(24).reshape(2, 4, 3, 3), stacks=stacks[:24]))

# ---- .msgpack: keyed payloads and ModelPackage v2 ----
pack = lambda value: msgpack.packb(value, use_bin_type=True)  # noqa: E731
put("Custom/keyed.msgpack", pack(json.loads(keyed([{"rgb": [1, 2, 3], "recipe": ["White", "Red", "Yellow", "Blue", 1.0]},
                                                   {"rgb": [4, 5, 6], "recipe": [0, 1, 2, 3, 3]}],
                                                  palette=PALETTE4, color_mode="4-Color (RYBW)", layer_height_mm=1.0))))
put("Custom/flat.msgpack", pack([{"recipe": [0, 1, 2, 3, 1], "rgb": [1, 2, 3]}]))
put("Custom/bad.msgpack", pack({"a": list(range(50))})[:20])
put("Custom/scalar.msgpack", pack(5))
put("Custom/colordb.msgpack", pack({"palette": [{"color": "White"}, {"color": "Red", "material": "PETG"}],
                                    "entries": [{"recipe": [0, 1, 0, 1, 0], "lab": [50, 1, 2]}], "layer_height_mm": 0.04}))
put("Custom/recipes.msgpack", pack({"palette": [{"color": "White"}, {"color": "Red"}], "meta": {"layer_height_mm": 0.12},
                                    "recipes": [[0, 1, 0], [1, 1, 1]], "predicted_lab_opencv": [[60, 10, 20], [30.5, -4, 0]]}))


def package_mode(layers: int, height: float, count: int, **extra: Any) -> dict[str, Any]:
    recipes = rng.integers(0, 4, (count, layers)).astype(np.uint8).tobytes()
    lab = (rng.random((count, 3)) * [100, 160, 160] - [0, 80, 80]).astype("<f4").tobytes()
    return {"color_layers": layers, "layer_height_mm": height, "num_candidates": count,
            "candidate_recipes": recipes, "pred_lab": lab, **extra}


KEYS4 = ["White|PLA Basic", "Red|PLA Basic", "Yellow|PLA Basic", "Blue|PLA Basic"]
put("Custom/pkg.msgpack", pack({
    "scope": {"vendor": "V", "material_type": "X"}, "channel_keys": KEYS4, "defaults": {"threshold": 4, "margin": 0.5},
    "modes": [package_mode(6, 0.08, 5, layer_order="Bottom2Top", base_channel_key="Red|PLA Basic"),
              package_mode(5, 0.08, 7, threshold=2.5), package_mode(10, 0.04, 3), {"color_layers": "x"}]}))
put("Custom/pkg_nomodes.msgpack", pack({"channel_keys": KEYS4, "modes": [{"num_candidates": 0, "pred_lab": b""}]}))
put("Custom/pkg_selected.msgpack", pack({
    "scope": {"vendor": "BambuLab", "material_type": "PLA"}, "channel_keys": KEYS4,
    "selected_db_paths": ["lut-preset/Custom/missing.json", "", "assets/native_sources/ChromaPrint3D/data/dbs/PLA/BambuLab/RYBW_008_5L.json"],
    "modes": [package_mode(5, 0.08, 2)]}))
# Reads the bundled data of upstream (assets/native_sources), which is not copied: its channel keys find the
# bundled stage model and ColorDBs. Only digests of the results are stored.
bundled = msgpack.unpackb((UPSTREAM / "assets/native_sources/ChromaPrint3D/data/model_packs/bambulab_pla.msgpack").read_bytes(), raw=False)
put("Custom/pkg_bambu.msgpack", pack({
    "scope": {"vendor": "BambuLab", "material_type": "PLA"}, "channel_keys": bundled["channel_keys"],
    "modes": [package_mode(5, 0.08, 4)]}))
put("Custom/pkg_bambu_other.msgpack", pack({
    "scope": {"vendor": "BambuLab", "material_type": "PLA"}, "channel_keys": KEYS4, "modes": [package_mode(5, 0.08, 4)]}))

LUTManager.LUT_PRESET_DIR = str(ROOT)
LUTManager.invalidate_preset_cache()


def relative(path: str | None) -> str | None:
    return None if path is None else Path(path).relative_to(OUT).as_posix()


def array(value: np.ndarray | None) -> Any:
    if value is None:
        return None
    a = np.asarray(value)
    return {"dtype": a.dtype.str, "shape": list(a.shape), "sha256": array_digest(a)}


def local(text: str) -> str:
    """Upstream stores resolved absolute paths. Keep them relative to the library, like the paths of the Web
    library ("lut-preset/..."), so that no local folder ends up in the fixture."""
    result = text
    # Bundled data keeps its path inside upstream ("assets/native_sources/..."), like the Web static data.
    for root in (OUT, UPSTREAM.resolve()):
        result = result.replace(json.dumps(str(root) + "/", ensure_ascii=False)[1:-1], "")
    assert "/Users/" not in result and "/private/" not in result, "an absolute path is left"
    return result


def metadata_text(meta: Any) -> Any:
    """The JSON text, or its SHA-256 when the runtime package of a large model package makes it long."""
    text = local(json.dumps(meta.to_dict(), ensure_ascii=False, default=lambda value: {"$bytes": value.hex()}))
    return text if len(text) < 100_000 else {"sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(), "length": len(text)}


def attempt(function: Callable[[], Any]) -> Any:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, str(exc).replace(str(OUT), "<library>")]}


files = LUTManager.get_all_lut_files()
loads = {}
for path in sorted(str(p) for p in ROOT.rglob("*") if p.is_file()):
    display = Path(path).stem
    loads[relative(path)] = {
        "mode": attempt(lambda: LUTManager.infer_color_mode(display, path)),
        "load": attempt(lambda: (lambda r, s, m: {"rgb": array(r), "stacks": array(s), "metadata": metadata_text(m)})(
            *LUTManager.load_lut_with_metadata(path))),
    }

save_json(OUT / "expected.json", {
    "files": {name: relative(path) for name, path in files.items()},
    "choices": LUTManager.get_lut_choices(),
    "paths": {name: relative(LUTManager.get_lut_path(name)) for name in [*files, "missing", "Custom - a ", "Aliz - PETG - Aliz&4色PETG&CMYW"]},
    "aliases": LUTManager.migrated_preset_aliases(),
    "loads": loads,
    "defaults": [[name, path, count, mode, json.dumps(LUTManager.infer_default_metadata(name, path, count, mode).to_dict(), ensure_ascii=False)]
                 for name, path, count, mode in [("biqu", "x.npy", 1296, "6-Color (RYBWGK 1296)"), ("必趣", "x.npy", 1296, "RYBWGK"),
                                                 ("x", "BIQU.npy", 1296, None), ("x", "a.npy", 32, "bw"), ("x", "a.npy", 0, None),
                                                 ("x", "a.npy", 7, "merged"), ("İx", "a.json", 2, "cmyw")]],
})
written = (OUT / "expected.json").read_text(encoding="utf-8")
assert "/Users/" not in written and "/private/" not in written, "a local path was written"
print(len(files), "LUTs,", len(loads), "files")
