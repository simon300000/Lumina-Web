# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/lut_details (aliases, catalog, parser and details service).

    tools/oracle/run.sh python tools/oracle/gen_lut_details.py    # writes tests/fixtures/lut/details/

Every LUT file is made here with formulas. No user file, public LUT or bundled ChromaPrint3D data is used. The alias
table is upstream's assets/lut_details_aliases.json. The comparison rules are in web/test/lut_details.test.ts.
"""
from __future__ import annotations

import dataclasses
import io
import json
import re
import shutil
from pathlib import Path
from typing import Any, Callable

import msgpack
import numpy as np

from oracle_common import FIXTURES, UPSTREAM, deterministic, save_json

deterministic()

from core.lut_details.aliases import AliasResolver, normalize_lookup_token
from core.lut_details.identity import canonicalize_lut_manufacturer
from core.lut_details.parser import LutParser
from core.lut_details.service import LutDetailService, get_lut_details_service
from utils.lut_manager import LUTManager

OUT = FIXTURES / "lut" / "details"
if OUT.exists():
    shutil.rmtree(OUT)
ROOT = OUT / "lut-preset"
BROKEN = OUT / "broken" / "lut-preset"
rng = np.random.default_rng(1203)


def put(root: Path, relative: str, data: bytes | str) -> None:
    path = root / relative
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


pack = lambda value: msgpack.packb(value, use_bin_type=True)  # noqa: E731
PALETTE4 = {"White": {"material": "PLA Basic"}, "Red": {"material": "PLA Basic"},
            "Yellow": {"material": "PLA Basic", "color_name": "Gelb"}, "Blue": {"material": "PETG", "hex_color": "#0000FF"}}
RECIPE = ["White", "Red", "Yellow", "Blue", "White"]

# ---- identity from folders and file names ----
put(ROOT, "Bambu Lab/PLA Basic/RYBW top.npy", npy(colors(32)))
put(ROOT, "Bambu Lab/4色/plain.npy", npy(colors(10)))
put(ROOT, "bambu/6-color/x.npy", npy(colors(7)))
put(ROOT, "Sunlu/sunlu_petg_matte.npy", npy(colors(5)))
put(ROOT, "Sunlu/other_petg.npy", npy(colors(5)))
put(ROOT, "Custom/jayo_PLA_x.npy", npy(colors(4)))
put(ROOT, "Custom/plasma.npy", npy(colors(3)))
put(ROOT, "Custom/pla2.npy", npy(colors(3)))
put(ROOT, "Custom/int16.npy", npy(np.array([[300, -1, 65], [0, 255, 256]], dtype=np.int16)))
put(ROOT, "Custom/float.npy", npy(np.array([[3.7, 254.9, 0.2], [1.0, 2.5, 100.49]], dtype=np.float64)))
put(ROOT, "Cloud/Elegoo/PLA/e.json", keyed([{"rgb": [10, 20, 30], "recipe": RECIPE}], palette=PALETTE4))
put(ROOT, "Cloud/_revisions/r1.npy", npy(colors(4)))
put(ROOT, "Cloud/bam/jayo&petg.npy", npy(colors(4)))
put(ROOT, "top.npy", npy(colors(6)))

# ---- keyed JSON and msgpack ----
entries: list[Any] = [
    {"rgb": [255, 0, 0], "lab": [53.2408, 80.0925, 67.2032], "recipe": RECIPE},
    {"rgb": [0, 255, 0], "recipe": RECIPE},
    {"rgb": [0, 0, 255], "lab": ["40", 1, True], "recipe": ["White", "Red", "x", "Blue", "White"]},
    {"rgb": [9, 9, 9], "lab": [1, 2], "recipe": [0, 1, 2, 3, 0]},
    {"rgb": [1, 2, 3], "recipe": "not a list"},
    {"rgb": [5, 5, 5], "lab": [None, 1, 2], "recipe": [0, 1, 2, 3, 1.5]},
    {"rgb": [7, 8, 9], "lab": [1e39, 0, 0], "recipe": [0, 1, 2, 3, 3]},
    {"rgb": [100, 110, 120], "lab": [50, -20.5, 33.25, 99], "recipe": [3, 2, 1, 0, 0]},
    5,
]
put(ROOT, "Custom/Aliz&PETG&CMYW.json", keyed(entries, palette=PALETTE4, color_mode="4-Color (RYBW)"))
put(ROOT, "Custom/爱丽兹&pla+.json", keyed([{"rgb": [1, 1, 1], "recipe": RECIPE}, {"rgb": [200, 100, 50], "recipe": RECIPE},
                                          {"rgb": [30, 90, 250], "recipe": RECIPE}], palette=PALETTE4))
put(ROOT, "Custom/meta.json", keyed(
    [{"rgb": [i * 20, 255 - i * 9, (i * 37) % 256], "recipe": RECIPE} for i in range(12)],
    palette=PALETTE4, manufacturer=" bambulab ", type="pla basic", color_mode="4-Color (RYBW)", layer_height_mm=0.1,
    source_path="C:\\data\\a.json", url="file:abc", note="/abs/path", other="1:b", home="~", home2="~/x",
    tilde="~x", unc="\\\\server\\share", slashes="//server", plain="hello", relative="a/b", empty="  ",
    doc_uri="FILE:x", nested={"Folder-Name": "file:y", "list": ["/a", "b", {"dir": "x:y"}], "n": 1.0},
    runtime_package={"x": 1}, stage_model=None, measured_db=[1], modes=[]))
put(ROOT, "Custom/labonly.json", keyed(
    [{"lab": [l, a, b], "recipe": RECIPE} for l, a, b in [(50, 0, 0), (75.5, -30, 20), (20, 40, -60), (90, 5, 5), (50, 0, 0)]]
    + [{"lab": [60, 1, 2], "recipe": ["x", None]}, {"lab": "abc", "recipe": RECIPE}],
    palette=PALETTE4))
put(ROOT, "Custom/flat.json", json.dumps([
    {"recipe": ["White", "Red", "Air", "Blue", "1"], "rgb": [10, 20, 30], "source": "s"},
    {"recipe": ["Red", "Red", "Red", "Red", "Red"], "rgb": [250, 4, 5]}, {"recipe": [0, 1, 2, 3, 3], "rgb": [70, 80, 90]}]))
put(ROOT, "Custom/m.npz", npz(rgb=colors(9), metadata_json=np.array(json.dumps(
    {"color_mode": "Merged", "manufacturer": "Jayo", "palette": {"Red": {"material": "PETG"}}, "file_dir": "/x", "k": "file:z"}))))
put(ROOT, "Custom/keyed_bin.msgpack", pack({"palette": PALETTE4, "blob": b"\x00\x01\x02", "path": "/x/y", "rows": (1, 2),
                                            "entries": [{"rgb": [4, 5, 6], "recipe": RECIPE}]}))
put(ROOT, "Custom/dup.json", '{"palette": {')
put(ROOT, "Custom/dup.npy", npy(colors(4)))
put(ROOT, "Custom/allbad.json", '{"palette": {')
put(ROOT, "Custom/null.json", "null")


def package_mode(layers: int, height: float, count: int, **extra: Any) -> dict[str, Any]:
    recipes = rng.integers(0, 4, (count, layers)).astype(np.uint8).tobytes()
    lab = (rng.random((count, 3)) * [100, 160, 160] - [0, 80, 80]).astype("<f4").tobytes()
    return {"color_layers": layers, "layer_height_mm": height, "num_candidates": count,
            "candidate_recipes": recipes, "pred_lab": lab, **extra}


KEYS4 = ["White|PLA Basic", "Red|PLA Basic", "Yellow|PLA Basic", "Blue|PLA Basic"]
put(ROOT, "Custom/pkg.msgpack", pack({
    "scope": {"vendor": "V", "material_type": "X"}, "channel_keys": KEYS4, "defaults": {"threshold": 4, "margin": 0.5},
    "modes": [package_mode(6, 0.08, 5, layer_order="Bottom2Top"), package_mode(5, 0.04, 7), {"color_layers": "x"}]}))
put(ROOT, "Custom/pkg6.msgpack", pack({
    "channel_keys": KEYS4, "manufacturer": "Jayo", "modes": [package_mode(6, 0.1, 4), package_mode(4, 0.12, 3)]}))
put(ROOT, "Custom/pkg_entries.msgpack", pack({
    "modes": [package_mode(5, 0.08, 3)], "palette": PALETTE4,
    "entries": [{"rgb": [11, 22, 33], "lab": [40, 2, 3], "recipe": RECIPE}]}))

# Skipped files.
put(ROOT, "_sync/luts/s.npy", npy(colors(4)))
put(ROOT, ".hidden/h.npy", npy(colors(4)))
put(ROOT, "Custom/UPPER.NPY", npy(colors(4)))

# A library whose only files cannot be parsed.
put(BROKEN, "bad.json", '{"palette": {')
put(BROKEN, "x/bad.msgpack", b"\xc1")

LUTManager.LUT_PRESET_DIR = str(ROOT)
LUTManager.invalidate_preset_cache()

PREFIXES = [json.dumps(str(root) + "/", ensure_ascii=False)[1:-1] for root in (OUT, OUT.resolve())]


def local(text: str) -> str:
    """Upstream stores resolved absolute paths; keep them as library paths ("lut-preset/...")."""
    for prefix in PREFIXES:
        text = text.replace(prefix, "")
    return text


def attempt(function: Callable[[], Any]) -> Any:
    try:
        return {"value": function()}
    except Exception as exc:  # noqa: BLE001
        return {"error": [type(exc).__name__, local(str(exc))]}


def plain(value: Any) -> Any:
    """A dataclass as JSON values, with the revision and paths made comparable."""
    return json.loads(local(json.dumps(dataclasses.asdict(value), ensure_ascii=False)))


service = get_lut_details_service(preset_dir=ROOT)
catalog = plain(service.get_catalog())
revisions = {item["revision"] for group in catalog["groups"] for item in group["items"]}
assert len(revisions) == 1 and re.fullmatch(r"\d+", next(iter(revisions))), revisions
for group in catalog["groups"]:
    for item in group["items"]:
        item["revision"] = "<revision>"


def details(name: str) -> Any:
    result = dataclasses.asdict(service.get_lut_details(name))
    raw = result.pop("raw_metadata")
    return {"fields": json.loads(local(json.dumps(result, ensure_ascii=False))),
            "raw_metadata": local(json.dumps(raw, ensure_ascii=False))}


names = [item["name"] for group in catalog["groups"] for item in group["items"]]
detail_results = {name: attempt(lambda: details(name)) for name in [*names, "missing", "Custom - allbad", "Custom - UPPER"]}

broken = get_lut_details_service(preset_dir=BROKEN)
broken_catalog = attempt(lambda: plain(broken.get_catalog()))

resolver = AliasResolver.from_file(UPSTREAM / "assets" / "lut_details_aliases.json")
TOKENS = ["", "  ", "Bambu Lab", "bambu-lab", "BAMBU_LAB", " 拓竹 ", "Ａliz", "ẞtraße", "a&b/c\\d", "x\u00a0y", "pla+",
          "PLA Basic", "petg", "Ba", "unknown", "İstanbul", "ﬁ", "\u2028z"]
parser = LutParser()
PATH_VALUES = ["", " ", "/", "/a", "\\\\s", "//s", "~", "~/a", "~a", "C:", "c:x", "1:b", "é:x", ":x", "ab:c", "file://h",
               "FILE://h", "file:x", "File:x", "\\a", "a/b", " /a", "\t~/x"]
PATH_KEYS = [None, "", "path", "File_Name", "my-dir", "Folder", "URL", "uri", "name", "profile"]
HULLS = [
    [],
    [[50, 1, 2]],
    [[50, 1, 2], [60, 1, 2], [70, 3, 4]],
    [[50, 0, 0], [50, 1, 1], [50, 2, 2], [50, 3, 3]],
    [[50, 0, 0], [50, 10, 0], [50, 10, 10], [50, 0, 10], [50, 5, 5], [50, 10, 5]],
    [[50, 0.1234564, 0.1], [50, 0.1234565, 0.1], [50, 1.0000005, 2.5], [50, -3.25, 7.125], [50, -3.2500004, 7.125]],
    (rng.random((200, 3)) * [100, 200, 200] - [0, 100, 100]).astype(np.float32).tolist(),
]

result = {
    "aliases": {
        "normalize": [normalize_lookup_token(value) for value in TOKENS],
        "manufacturer": [resolver.canonicalize_manufacturer(value) for value in TOKENS],
        "material": [resolver.canonicalize_material(value) for value in TOKENS],
        "identity": [canonicalize_lut_manufacturer(value) for value in [None, *TOKENS]],
        "search_tokens": [
            resolver.build_search_tokens(canonical=canonical, raw_values=raw, aliases=aliases)
            for canonical, raw, aliases in [
                ("Bambu Lab", ["bambu-lab x"], resolver.aliases_for_manufacturer("Bambu Lab")),
                ("PLA", None, resolver.aliases_for_material("PLA")),
                ("", ["", "  "], None),
                ("a-b_c", ["A B", "a&b"], ["x/y\\z", "ẞ"]),
            ]
        ],
    },
    "sensitive": [[value, key, parser._is_sensitive_local_path(value, key=key)] for key in PATH_KEYS for value in PATH_VALUES],
    "hulls": [[points, [list(p) for p in LutDetailService._compute_lab_hull(np.asarray(points, dtype=np.float32).reshape(-1, 3))]]
              for points in HULLS],
    "catalog": catalog,
    "details": detail_results,
    "broken_catalog": broken_catalog,
}
# Checked before anything is written: no local folder may end up in the fixture.
text = json.dumps(result, ensure_ascii=False, allow_nan=False)
assert "/Users/" not in text and "/private/" not in text and "/var/folders/" not in text, "a local path is left"
save_json(OUT / "expected.json", result)
print(len(names), "catalog items,", sum("error" in value for value in detail_results.values()), "detail errors")
