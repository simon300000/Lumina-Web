# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of LUTManager.save_keyed_json(), save_npz_with_metadata(), save_uploaded_lut() and delete_lut().

    ORACLE_DATA=lut-save tools/oracle/run.sh python tools/oracle/gen_lut_save.py

Every input is made here with formulas. The original writes files: it works in a new folder below the oracle data
directory, then reads the written files back. Local path prefixes are removed before anything is saved.
Writes tests/fixtures/lut/save/. The comparison rules are in web/test/lut_save.test.ts.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

from config import LUTMetadata
from utils.lut_manager import LUTManager

OUT = FIXTURES / "lut" / "save"
WORK = DATA / f"work-{os.getpid()}"
WORK.mkdir(parents=True)
rng = np.random.default_rng(1203)


def local(text: str) -> str:
    text = text.replace(str(WORK.resolve()) + "/", "").replace(str(WORK) + "/", "")
    return text


def check_local(text: str) -> None:
    for marker in ("/Users/", "/private/", "/var/folders/"):
        at = text.find(marker)
        assert at < 0, f"a local path is left near: {text[max(0, at - 80):at].encode('ascii', 'replace')!r}"


def array_spec(array: np.ndarray) -> dict[str, Any]:
    return {"dtype": array.dtype.name, "shape": list(array.shape), "data": array.reshape(-1).tolist()}


def from_spec(spec: dict[str, Any] | None) -> np.ndarray | None:
    if spec is None:
        return None
    return np.array(spec["data"], dtype=spec["dtype"]).reshape(spec["shape"])


def npy(array: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    np.save(buffer, array)
    return buffer.getvalue()


def npz(**arrays: Any) -> bytes:
    buffer = io.BytesIO()
    np.savez(buffer, **arrays)
    return buffer.getvalue()


def error(exc: BaseException) -> list[str]:
    if type(exc).__module__ == "cv2":
        # OpenCV messages contain the source path of the build machine.
        return ["cv2.error", re.sub(r"^(OpenCV\([^)]*\)) \S+:\d+: ", r"\1 <source>: ", str(exc).strip())]
    return [type(exc).__name__, local(str(exc))]


def put(root: Path, relative: str, data: bytes | str) -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data.encode("utf-8") if isinstance(data, str) else data)


# ---- metadata inputs: given as to_dict() JSON and read back with from_dict(), as the test does ----
METADATA: dict[str, str] = {
    "rybw": json.dumps({
        "palette": {"White": {"material": "PLA Basic"}, "Red": {"material": "PETG", "hex_color": "#FF0000"},
                    "Yellow": {"material": "PLA Basic", "color_name": "柠檬黄"}, "Blue": {"material": "PLA Basic"}},
        "manufacturer": "Maker", "type": "PLA", "color_mode": "4-Color (RYBW)", "max_color_layers": 5,
        "layer_height_mm": 0.08, "line_width_mm": 0.42, "base_layers": 10, "base_channel_idx": 0, "layer_order": "Top2Bottom",
    }, ensure_ascii=False),
    "v2": json.dumps({
        "x_extra": {"b": 1, "a": [1.0, 2]}, "name": "inside", "palette": {"White": {"material": "PLA Basic"}, "黑": {"material": "PLA"}},
        "max_color_layers": 6, "layer_height_mm": 0.1, "line_width_mm": 0.4, "base_layers": 3, "base_channel_idx": 1,
        "layer_order": "Bottom2Top", "color_mode": "Merged", "schema_version": "2.0", "capabilities": ["custom_recipe", "a"],
        "runtime_package": {"k": [1, 2.5]},
    }, ensure_ascii=False),
    "empty": json.dumps({}),
}


def metadata(name: str) -> LUTMetadata:
    return LUTMetadata.from_dict(json.loads(METADATA[name]))


rgb6 = np.array([[0, 0, 0], [255, 255, 255], [12, 200, 7], [128, 128, 128], [255, 0, 0], [1, 2, 3]], dtype=np.uint8)
stacks6 = np.array([[0, 1, 2, 3, 0], [-1, -1, 0, 0, 0], [3, 3, 3, 3, 9], [-2, 1, 1, 1, 1], [0, 0, 0, 0, 0], [1, 2, 3, 0, 1]],
                   dtype=np.int32)
lab4 = np.array([[1 / 3, -2 / 3, 1e-7], [50.0000005, -0.0000005, 99.9999994], [0.1, 0.2, 0.3], [-0.0, 0.0, 1e20]])

# ---- save_keyed_json ----
KEYED: list[dict[str, Any]] = [
    {"file": "basic.json", "rgb": array_spec(rgb6), "stacks": array_spec(stacks6), "metadata": "rybw"},
    {"file": "v2 keep.json", "rgb": array_spec(rgb6), "stacks": array_spec(stacks6[:, :4]), "metadata": "v2"},
    {"file": "v2 legacy.json", "rgb": array_spec(rgb6), "stacks": array_spec(stacks6), "metadata": "v2", "legacy_save": True},
    {"file": "v2 noext.json", "rgb": array_spec(rgb6), "stacks": array_spec(stacks6), "metadata": "v2", "preserve_extensions": False},
    {"file": "lab.json", "rgb": array_spec(rgb6[:4]), "stacks": array_spec(stacks6[:4]), "metadata": "rybw",
     "lab": array_spec(lab4), "sources": ["A", "B 来源"]},
    {"file": "no stacks.json", "rgb": array_spec(rgb6), "stacks": None, "metadata": "empty", "sources": []},
    {"file": "zero width.json", "rgb": array_spec(rgb6), "stacks": array_spec(np.zeros((6, 0), dtype=np.int32)), "metadata": "rybw"},
    {"file": "short stacks.json", "rgb": array_spec(rgb6), "stacks": array_spec(stacks6[:2].astype(np.int64)), "metadata": "rybw"},
    {"file": "wide.json", "rgb": array_spec(rgb6[:2].astype(np.uint16) * 300), "stacks": array_spec(stacks6[:2]), "metadata": "rybw"},
    {"file": "float.json", "rgb": array_spec(rgb6[:3].astype(np.float64) + 0.75), "stacks": array_spec(stacks6[:3]), "metadata": "rybw"},
    {"file": "random.json", "rgb": array_spec(rng.integers(0, 256, (300, 3)).astype(np.uint8)),
     "stacks": array_spec(rng.integers(-1, 6, (300, 5)).astype(np.int32)), "metadata": "rybw"},
    {"file": "My LUT.v2.json", "rgb": array_spec(rgb6[:1]), "stacks": array_spec(stacks6[:1]), "metadata": "v2"},
    {"file": "empty.json", "rgb": array_spec(np.zeros((0, 3), dtype=np.uint8)), "stacks": array_spec(np.zeros((0, 5), dtype=np.int32)),
     "metadata": "rybw"},
    {"file": "empty lab.json", "rgb": array_spec(np.zeros((0, 3), dtype=np.uint8)), "stacks": None, "metadata": "rybw",
     "lab": array_spec(np.zeros((0, 3)))},
]


def run_keyed(case: dict[str, Any]) -> Any:
    path = WORK / "keyed" / case["file"]
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        LUTManager.save_keyed_json(
            str(path), from_spec(case["rgb"]), from_spec(case["stacks"]), metadata(case["metadata"]),
            lab=from_spec(case.get("lab")), sources=case.get("sources"),
            preserve_extensions=case.get("preserve_extensions", True), legacy_save=case.get("legacy_save", False))
    except Exception as exc:
        return {"error": error(exc), "exists": path.exists()}
    return {"text": path.read_text(encoding="utf-8")}


keyed_results = [run_keyed(case) for case in KEYED]

# ---- save_npz_with_metadata ----
NPZ: list[dict[str, Any]] = [
    {"file": "basic.npz", "rgb": array_spec(rgb6), "stacks": array_spec(stacks6), "metadata": "rybw"},
    {"file": "v2.npz", "rgb": array_spec(rgb6.astype(np.int16)), "stacks": array_spec(stacks6.astype(np.int64)), "metadata": "v2"},
    {"file": "no suffix", "rgb": array_spec(rgb6[:2]), "stacks": array_spec(stacks6[:2]), "metadata": "empty"},
    {"file": "upper.NPZ", "rgb": array_spec(rgb6[:2]), "stacks": array_spec(stacks6[:2, :0]), "metadata": "rybw"},
]


def run_npz(case: dict[str, Any]) -> Any:
    path = WORK / "npz" / case["file"]
    path.parent.mkdir(parents=True, exist_ok=True)
    LUTManager.save_npz_with_metadata(str(path), from_spec(case["rgb"]), from_spec(case["stacks"]), metadata(case["metadata"]))
    written = sorted(p.name for p in path.parent.iterdir() if p.name.startswith(case["file"]))
    assert len(written) == 1, written
    with np.load(path.parent / written[0]) as data:
        arrays = {key: data[key] for key in data.files}
    return {
        "file": written[0],
        "keys": list(arrays),
        "rgb": array_spec(arrays["rgb"]),
        "stacks": array_spec(arrays["stacks"]),
        "metadata_json": {"dtype": arrays["metadata_json"].dtype.str, "shape": list(arrays["metadata_json"].shape),
                          "value": str(arrays["metadata_json"])},
    }


npz_results = [run_npz(case) for case in NPZ]

# ---- save_uploaded_lut and delete_lut ----
LIBRARY = WORK / "library"
UPLOADS = WORK / "uploads"
keyed_text = json.dumps({"palette": {"White": {"material": "PLA Basic"}},
                         "entries": [{"rgb": [1, 2, 3], "recipe": ["White"] * 5}]})
LIBRARY_FILES: dict[str, bytes] = {
    "lut-preset/Custom/existing.json": keyed_text.encode(),
    "lut-preset/Custom/dup.npz": npz(rgb=rgb6, stacks=stacks6),
    "lut-preset/Custom/dup_1.npz": npz(rgb=rgb6[:2], stacks=stacks6[:2]),
    "lut-preset/Custom/sub/nested.npy": npy(rgb6),
    "lut-preset/Cloud/cloudy.npy": npy(rgb6),
    "lut-preset/Preset BW.npy": npy(rgb6),
}
UPLOAD_FILES: dict[str, bytes] = {
    "RYBW 4色.npy": npy(rng.integers(0, 256, (1024, 3)).astype(np.uint8)),
    "grid.npy": npy(rng.integers(0, 256, (4, 2, 3)).astype(np.uint8)),
    "one.npy": npy(np.arange(12, dtype=np.uint8)),
    "four.npy": npy(np.arange(4, dtype=np.uint8)),
    "wide.npy": npy(rng.integers(0, 256, (5, 4)).astype(np.uint8)),
    "float BW.npy": npy(rng.random((32, 3)) * 255),
    "Biqu 6-Color RYBW.npy": npy(rng.integers(0, 256, (1296, 3)).astype(np.uint8)),
    "corrupt.npy": b"not an array",
    "dup.npz": npz(rgb=rgb6[:3], stacks=stacks6[:3]),
    "existing.json": keyed_text.encode(),
    "pack.msgpack": bytes(range(40)),
    "x.NPY": npy(rgb6),
    "notes.txt": b"text",
    "noext": b"x",
}
for relative, data in LIBRARY_FILES.items():
    put(LIBRARY, relative, data)
for name, data in UPLOAD_FILES.items():
    put(UPLOADS, name, data)

LUTManager.LUT_PRESET_DIR = str(LIBRARY / "lut-preset")
# run.sh points these at the oracle data directory. The browser has no such settings and always uses
# lut-preset/Custom and lut-preset/Cloud, so the reference must too.
os.environ.pop("LUMINA_CUSTOM_LUT_DIR", None)
os.environ.pop("LUMINA_CLOUD_LUT_DIR", None)
assert LUTManager.custom_lut_dir() == LIBRARY / "lut-preset" / "Custom"

# [action, upload name or display name, custom name]. Each case starts with an empty LUT list cache.
ACTIONS: list[list[Any]] = [
    ["upload", None, None],
    ["upload", "notes.txt", None],
    ["upload", "x.NPY", None],
    ["upload", "noext", "named"],
    ["upload", "RYBW 4色.npy", None],
    ["upload", "RYBW 4色.npy", None],
    ["upload", "grid.npy", "  My/LUT*名 v1.2  "],
    ["upload", "one.npy", "***"],
    ["upload", "four.npy", None],
    ["upload", "wide.npy", "   "],
    ["upload", "float BW.npy", None],
    ["upload", "Biqu 6-Color RYBW.npy", None],
    ["upload", "corrupt.npy", None],
    ["upload", "dup.npz", None],
    ["upload", "existing.json", "existing"],
    ["upload", "pack.msgpack", "Pack-é_1"],
    ["delete", "Custom - existing", None],
    ["delete", "Custom - existing", None],
    ["delete", "missing", None],
    ["delete", "Preset BW", None],
    ["delete", "Cloud - cloudy", None],
    ["delete", "Custom - sub - nested", None],
    ["delete", "Custom - dup_1", None],
]


def run_action(action: list[Any]) -> Any:
    LUTManager.invalidate_preset_cache()
    kind, name, custom = action
    if kind == "upload":
        uploaded = None if name is None else SimpleNamespace(name=str(UPLOADS / name))
        result = LUTManager.save_uploaded_lut(uploaded, custom)
    else:
        result = LUTManager.delete_lut(name)
    success, message, choices = result
    return [success, local(message), choices]


action_results = [run_action(action) for action in ACTIONS]


def listing(root: Path) -> dict[str, Any]:
    files: dict[str, Any] = {}
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        data = path.read_bytes()
        entry: dict[str, Any] = {"sha256": hashlib.sha256(data).hexdigest()}
        if path.suffix == ".json":
            entry["text"] = data.decode("utf-8")
        files[path.relative_to(root).as_posix()] = entry
    return files


out = {
    "metadata": METADATA,
    "keyed": [[case, result] for case, result in zip(KEYED, keyed_results)],
    "npz": [[case, result] for case, result in zip(NPZ, npz_results)],
    "actions": [[action, result] for action, result in zip(ACTIONS, action_results)],
    "library_after": listing(LIBRARY),
}
text = json.dumps(out, ensure_ascii=False)
check_local(text)

# The inputs of the library and upload cases, for the test.
if (OUT / "library").exists():
    shutil.rmtree(OUT / "library")
if (OUT / "uploads").exists():
    shutil.rmtree(OUT / "uploads")
for relative, data in LIBRARY_FILES.items():
    put(OUT / "library", relative, data)
for name, data in UPLOAD_FILES.items():
    put(OUT / "uploads", name, data)
save_json(OUT / "expected.json", out)
print(len(KEYED), "keyed;", len(NPZ), "npz;", len(ACTIONS), "actions;",
      sum("error" in r for r in keyed_results), "keyed errors")
