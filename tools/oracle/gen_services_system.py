# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the original system and slicer routers (settings, stats, printers, slicers, cache cleanup).

Run: ``tools/oracle/run.sh python tools/oracle/gen_services_system.py``. Output: ``tests/fixtures/services/system/``.
The sandbox cannot read ``/Applications`` or run ``mdfind``, so no slicer is detected. Requests go to an
in-process test client. Nothing here uses the network.
"""
from __future__ import annotations

import dataclasses
import json
import os
import shutil
import sys
import uuid
from pathlib import Path

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

deterministic()
OUT = FIXTURES / "services" / "system"
WORK = DATA / "services_system"
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)

import config  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api import dependencies  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.routers import slicer as slicer_router_module  # noqa: E402
from api.routers import system as system_module  # noqa: E402
from core import machine_registry as mr  # noqa: E402
from utils.stats import Stats  # noqa: E402

REGISTRY = FileRegistry()
app = FastAPI()
app.include_router(slicer_router_module.router)
app.include_router(system_module.router)
app.dependency_overrides[dependencies.get_file_registry] = lambda: REGISTRY
client = TestClient(app, base_url="http://127.0.0.1:8000")


def reduce_422(body):
    """The engine answers 422 with loc, msg and type only (as upstream's handler does)."""
    if isinstance(body, dict) and isinstance(body.get("detail"), list):
        return {"detail": [{"loc": d["loc"], "msg": d["msg"], "type": d["type"]} for d in body["detail"]]}
    return body


def answer(response):
    try:
        body = response.json()
    except ValueError:
        body = {"_text": response.text}
    return {"status": response.status_code, "body": reduce_422(body)}


# --------------------------------------------------------------------------------------------------- settings
settings_file = WORK / "settings" / "user_settings.json"
system_module.SETTINGS_FILE = settings_file


def reset_file(text: str | None) -> None:
    shutil.rmtree(settings_file.parent, ignore_errors=True)
    if text is not None:
        settings_file.parent.mkdir(parents=True)
        settings_file.write_text(text, encoding="utf-8")


def file_after():
    if not settings_file.exists():
        return None
    text = settings_file.read_text(encoding="utf-8")
    try:
        return json.loads(text)
    except ValueError:
        return {"_raw": text}


GET_FILES = {
    "missing": None,
    "empty": "",
    "garbage": "{not json",
    "list": "[1, 2]",
    "null": "null",
    "string": '"hello"',
    "empty_object": "{}",
    "partial": json.dumps({"language": "en", "theme": "dark", "nozzle_size": "0.6"}),
    "unknown_fields": json.dumps({"language": "en", "future_field": {"a": 1}, "enable_blur": False}),
    "invalid_language": json.dumps({"language": "fr"}),
    "invalid_bool_strict": json.dumps({"enable_blur": "yes"}),
    "bool_as_int": json.dumps({"enable_blur": 1}),
    "grid_valid": json.dumps({"solver_cache_grid_resolution": 512}),
    "grid_invalid": json.dumps({"solver_cache_grid_resolution": 100}),
    "grid_float_integral": json.dumps({"solver_cache_grid_resolution": 128.0}),
    "grid_string": json.dumps({"solver_cache_grid_resolution": "128"}),
    "svg_too_small": json.dumps({"svg_pixels_per_mm": 1.5}),
    "svg_too_large": json.dumps({"svg_pixels_per_mm": 50.5}),
    "svg_int": json.dumps({"svg_pixels_per_mm": 12}),
    "svg_string_number": json.dumps({"svg_pixels_per_mm": "12.5"}),
    "tolerance_edges": json.dumps({"material_delta_e00_tolerance": 5.0}),
    "tolerance_negative": json.dumps({"material_delta_e00_tolerance": -0.1}),
    "long_directory": json.dumps({"generated_file_directory": "x" * 1025}),
    "ok_directory": json.dumps({"generated_file_directory": "x" * 1024}),
    "template_null": json.dumps({"custom_3mf_template_id": None}),
    "template_number": json.dumps({"custom_3mf_template_id": 5}),
    "dict_selections": json.dumps({"external_spool_selections": {"a": "b"}, "build_plate_selections": {"c": "d"}}),
    "dict_selections_bad": json.dumps({"external_spool_selections": {"a": 1}}),
    "conversion_preferences": json.dumps({"conversion_preferences": {"k": [1, {"z": None}]}}),
    "conversion_preferences_list": json.dumps({"conversion_preferences": [1]}),
    "filament_market": json.dumps({"filament_market": "CN"}),
    "filament_market_bad": json.dumps({"filament_market": "cn"}),
    "header_nav": json.dumps({"header_nav_alignment": "left"}),
    "unicode": json.dumps({"last_lut": "色彩 é \U0001f600"}, ensure_ascii=False),
    "nan_literal": '{"svg_pixels_per_mm": NaN}',
    "none_for_string": json.dumps({"last_lut": None}),
    "numbers_for_string": json.dumps({"last_lut": 5}),
}
get_cases = []
for name, text in GET_FILES.items():
    reset_file(text)
    get_cases.append({"name": name, "file": text, **answer(client.get("/api/system/settings"))})

POSTS = {
    "empty": {},
    "full_defaults": None,  # filled below from the GET defaults
    "language_en": {"language": "en"},
    "invalid_language": {"language": "de"},
    "strict_bool": {"enable_blur": "false"},
    "bool_int": {"enable_blur": 0},
    "svg_low": {"svg_pixels_per_mm": 1.9},
    "svg_edge": {"svg_pixels_per_mm": 2},
    "grid_bad": {"solver_cache_grid_resolution": 100},
    "grid_ok": {"solver_cache_grid_resolution": 2048},
    "long_directory": {"generated_file_directory": "y" * 1025},
    "extra_field": {"language": "en", "brand_new": 1},
    "conversion": {"conversion_preferences": {"a": 1}},
    "conversion_null": {"conversion_preferences": None},
    "market": {"filament_market": "INTL"},
    "market_bad": {"filament_market": "EU"},
    "two_errors": {"language": "x", "theme": "y"},
    "wrong_type_body": [1, 2],
    "nonfinite_float": None,
    "unicode": {"last_lut": "测试 é 😀"},
}
reset_file(None)
POSTS["full_defaults"] = client.get("/api/system/settings").json()["settings"]
EXISTING = {
    "none": None,
    "future_fields": json.dumps({"future": 1, "language": "en", "conversion_preferences": {"old": True},
                                   "filament_market": "CN", "theme": "dark"}),
    "broken": "{oops",
    "list": "[1]",
    "valid_plain": json.dumps({"last_lut": "old", "theme": "dark"}),
}
post_cases = []
for existing_name, existing in EXISTING.items():
    for name, body in POSTS.items():
        if name == "nonfinite_float":
            continue
        reset_file(existing)
        response = client.post("/api/system/settings", json=body)
        post_cases.append({
            "name": f"{existing_name}/{name}", "existing": existing, "request": body,
            **answer(response), "file_after": file_after(),
        })
# Raw bodies that are not valid JSON documents or have another content type.
for name, kwargs in {
    "invalid_json": {"content": "{bad", "headers": {"content-type": "application/json"}},
    "no_body": {},
}.items():
    reset_file(None)
    response = client.post("/api/system/settings", **kwargs)
    post_cases.append({"name": f"raw/{name}", "raw": kwargs.get("content"), **answer(response)})

# resolve_settings_file
env_cases = []
for env in [{}, {"LUMINA_SETTINGS_PATH": ""}, {"LUMINA_SETTINGS_PATH": "   "}, {"LUMINA_SETTINGS_PATH": "/abs/s.json"},
            {"LUMINA_SETTINGS_PATH": " /abs/s.json "}, {"LUMINA_SETTINGS_PATH": "rel/s.json"}]:
    try:
        env_cases.append({"env": env, "result": str(system_module.resolve_settings_file(env))})
    except ValueError as exc:
        env_cases.append({"env": env, "error": str(exc)})

save_json(OUT / "settings.json", {"get": get_cases, "post": post_cases, "resolve": env_cases})

# --------------------------------------------------------------------------------------------------- stats
stats_file = WORK / "stats" / "lumina_stats.txt"
Stats._file = str(stats_file)
STATS_FILES = {
    "missing": None, "empty": "", "normal": "calibrations:3\nextractions:4\nconversions:5\n",
    "partial": "conversions:7\n", "extra_key": "calibrations:1\nother:9\n", "garbage": "abc\n:::\n",
    "bad_int": "calibrations:x\n", "no_newline": "calibrations:2", "spaces": "calibrations: 6 \n",
    "colon_inside": "calibrations:1:2\n", "underscore": "calibrations:1_0\n", "negative": "calibrations:-3\n",
    "plus": "calibrations:+3\n", "blank_lines": "\ncalibrations:2\n\n", "crlf": "calibrations:2\r\n",
    "float": "calibrations:1.5\n",
}
stats_cases = []
for name, text in STATS_FILES.items():
    shutil.rmtree(stats_file.parent, ignore_errors=True)
    stats_file.parent.mkdir(parents=True)
    if text is not None:
        stats_file.write_text(text, encoding="utf-8")
    entry = {"name": name, "file": text, **answer(client.get("/api/system/stats"))}
    # increment sequence on the same starting point
    try:
        values = [Stats.increment("conversions"), Stats.increment("calibrations"), Stats.increment("other")]
        entry["increments"] = values
        entry["file_after"] = stats_file.read_text(encoding="utf-8")
    except Exception as exc:  # recorded as is
        entry["increment_error"] = type(exc).__name__
    stats_cases.append(entry)
shutil.rmtree(stats_file.parent, ignore_errors=True)
stats_file.parent.mkdir(parents=True)
reset = Stats.reset_all()
save_json(OUT / "stats.json", {"cases": stats_cases, "reset": reset,
                               "reset_file": stats_file.read_text(encoding="utf-8")})

# stats_more.json: more file contents, and failures to read or write the file. Rules, set before any Web result:
# - Returned values must be equal. No call may raise, print or log anything (the original does none of this).
# - "load" cases: the stored text must also be equal.
# - Failed writes: IndexedDB keeps the old row. That equals the original when the file cannot be opened. When
#   the disk is full, the original has already emptied the file. A browser transaction cannot do that, so
#   "file_after" of "write_error" and "close_error" is only recorded, not compared. The browser must keep "file".
# - "read_error" (the read fails but the write works) has no browser equivalent: a failed request ends its
#   transaction. Only its values are compared. The browser must keep "file", like "both_errors". Exception:
#   "reset_all" does not read, so its "file_after" and "next_increment" are compared.
# - "next_increment" is compared where "file_after" is. Otherwise, it must be one more than in "file".
import builtins  # noqa: E402
import contextlib  # noqa: E402
import errno  # noqa: E402
import io  # noqa: E402
import logging  # noqa: E402

import utils.stats as stats_module  # noqa: E402


def fresh_stats_file(text: str | None) -> None:
    shutil.rmtree(stats_file.parent, ignore_errors=True)
    stats_file.parent.mkdir(parents=True)
    if text is not None:
        stats_file.write_bytes(text.encode("utf-8"))


class FailingFile:
    """A file opened by the original code. Writing to it or closing it reports a full disk."""

    def __init__(self, file, when: str):
        self.file, self.when = file, when

    def __enter__(self):
        return self

    def write(self, text: str):
        if self.when == "write":
            raise OSError(errno.ENOSPC, "No space left on device")
        return len(text)

    def __exit__(self, *_exc):
        self.file.close()
        if self.when == "close":
            raise OSError(errno.ENOSPC, "No space left on device")
        return False


def failing_open(failure: str):
    def opener(path, mode="r", *args, **kwargs):
        writing = "w" in mode
        if (writing and failure in ("open_error", "both_errors")) or (
                not writing and failure in ("read_error", "both_errors")):
            raise PermissionError(errno.EACCES, "Permission denied", str(path))
        file = builtins.open(path, mode, *args, **kwargs)
        if writing and failure in ("write_error", "close_error"):
            return FailingFile(file, failure.removesuffix("_error"))
        return file
    return opener


def recorded(function):
    """The result and everything that was printed or logged."""
    log_lines: list[str] = []
    handler = logging.Handler()
    handler.emit = lambda record: log_lines.append(record.getMessage())
    root = logging.getLogger()
    level = root.level
    root.addHandler(handler)
    root.setLevel(logging.DEBUG)
    out, err = io.StringIO(), io.StringIO()
    entry = {}
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            entry["result"] = function()
    except Exception as exc:  # recorded as is
        entry["error"] = type(exc).__name__
    finally:
        root.removeHandler(handler)
        root.setLevel(level)
    return {**entry, "printed": out.getvalue() + err.getvalue(), "logged": log_lines}


LOAD_FILES = {
    "carriage_return": "calibrations:1\rconversions:2\n", "duplicate_key": "conversions:1\nconversions:8\n",
    "object_property_names": "constructor:4\n__proto__:5\ntoString:6\n",
    "integer_keys_keep_their_order": "conversions:1\n10:2\n9:3\n", "empty_key": ":7\n",
    "one_bad_line": "conversions:5\ncalibrations:x\n", "other_line_separators": "a conversions:5\n",
}
load_cases = []
for name, text in LOAD_FILES.items():
    fresh_stats_file(text)
    entry = {"name": name, "file": text, "all": list(Stats.get_all().items())}
    keys = ["conversions", "constructor", "__proto__", "toString", "conversions"]
    entry["keys"] = keys
    entry["increments"] = [recorded(lambda key=key: Stats.increment(key)) for key in keys]
    entry["file_after"] = stats_file.read_bytes().decode("utf-8")
    load_cases.append(entry)

failure_cases = []
for failure in ["open_error", "write_error", "close_error", "read_error", "both_errors"]:
    for text in [None, "calibrations:3\nextractions:4\nconversions:5\n"]:
        entry = {"failure": failure, "file": text, "calls": {}}
        for name, function in {
            "increment_conversions": lambda: Stats.increment("conversions"),
            "increment_other": lambda: Stats.increment("other"),
            "get_all": Stats.get_all,
            "reset_all": Stats.reset_all,
        }.items():
            fresh_stats_file(text)
            stats_module.open = failing_open(failure)
            try:
                call = recorded(function)
            finally:
                del stats_module.open
            call["file_after"] = stats_file.read_text(encoding="utf-8") if stats_file.exists() else None
            # The next call works again: nothing of the failed one is remembered or counted later.
            call["next_increment"] = Stats.increment("conversions")
            entry["calls"][name] = call
        # The same failure seen by the route.
        fresh_stats_file(text)
        stats_module.open = failing_open(failure)
        try:
            entry["route"] = answer(client.get("/api/system/stats"))
        finally:
            del stats_module.open
        failure_cases.append(entry)
save_json(OUT / "stats_more.json", {"load": load_cases, "failures": failure_cases})

# --------------------------------------------------------------------------------------------------- printers
registry_dir = Path(UPSTREAM_DIR := os.environ["ORACLE_UPSTREAM"]) / "machine_registry"


def dump_registry(root: Path):
    registry_path = root / "registry.json"
    if not registry_path.exists():
        return None
    try:
        registry = mr.load_machine_registry(registry_path)
    except Exception as exc:
        return {"error": type(exc).__name__}
    devices = []
    for device in registry.devices_by_id.values():
        row = dataclasses.asdict(device)
        devices.append(row)
    return {"devices": devices}


def asset_files(root: Path):
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


def printers_case(name: str, root: Path | None, profiles=None):
    """`root` None: the default root."""
    previous = os.environ.get("LUMINA_MACHINE_REGISTRY_DIR")
    if root is not None:
        os.environ["LUMINA_MACHINE_REGISTRY_DIR"] = str(root)
    original = config.list_printer_profiles
    if profiles is not None:
        config.list_printer_profiles = lambda: profiles
    try:
        used_root = system_module._machine_registry_root()
        response = client.get("/api/system/printers")
        effective = [dataclasses.asdict(p) for p in config.list_printer_profiles()]
        return {
            "name": name,
            "profiles": effective,
            "registry": dump_registry(used_root),
            "files": asset_files(used_root) if used_root.exists() else [],
            **answer(response),
        }
    finally:
        config.list_printer_profiles = original
        if previous is None:
            os.environ.pop("LUMINA_MACHINE_REGISTRY_DIR", None)
        else:
            os.environ["LUMINA_MACHINE_REGISTRY_DIR"] = previous


printer_cases = [printers_case("default", None)]

empty_root = WORK / "empty_registry"
empty_root.mkdir()
printer_cases.append(printers_case("no_registry", empty_root))

bad_root = WORK / "bad_registry"
bad_root.mkdir()
(bad_root / "registry.json").write_text("{broken", encoding="utf-8")
printer_cases.append(printers_case("broken_registry_json", bad_root))

wrong_root = WORK / "wrong_registry"
wrong_root.mkdir()
(wrong_root / "registry.json").write_text('{"schema_version": 1}', encoding="utf-8")
printer_cases.append(printers_case("registry_missing_keys", wrong_root))

# Thumbnails: valid, outside the root, absolute, wrong suffix, missing, dot segments.
thumb_root = WORK / "thumb_registry"
shutil.copytree(registry_dir, thumb_root)
(thumb_root / "thumbs").mkdir()
for name in ("a.png", "b.JPG", "c.webp", "d.svg", "e.txt", "f.jpeg"):
    (thumb_root / "thumbs" / name).write_bytes(b"x")
(WORK / "outside.png").write_bytes(b"x")
base = config.list_printer_profiles()[0]
thumbs = ["thumbs/a.png", "thumbs/b.JPG", "thumbs/c.webp", "thumbs/d.svg", "thumbs/e.txt", "thumbs/f.jpeg",
          "thumbs/missing.png", "../outside.png", "/etc/passwd.png", "thumbs/./a.png", "thumbs//a.png",
          "thumbs/../thumbs/a.png", " thumbs/a.png ", "", "thumbs"]
profiles = [dataclasses.replace(base, id=f"t-{i}", display_name=f"Thumb Printer {i}", brand="Thumbs", thumbnail=t)
            for i, t in enumerate(thumbs)]
profiles.append(dataclasses.replace(base, id="dup", display_name="Dup", brand="Thumbs", thumbnail="thumbs/a.png",
                                    supported_nozzle_sizes=["0.4", "0.4", "0.6"]))
printer_cases.append(printers_case("thumbnails", thumb_root, profiles))

# Slug collisions of registry machines that match no profile.
default_case = printer_cases[0]
profile_ids = {p["id"] for p in default_case["profiles"]}
extra = [p for p in default_case["body"]["printers"] if p["id"] not in profile_ids]
colliding = [dataclasses.replace(base, id=extra[0]["id"], display_name="Zzz One", brand="Zzz"),
             dataclasses.replace(base, id=extra[0]["id"] + "-2", display_name="Zzz Two", brand="Zzz")]
if len(extra) > 1:
    colliding.append(dataclasses.replace(base, id=extra[1]["id"], display_name="Zzz Three", brand="Zzz"))
    colliding.append(dataclasses.replace(base, id=(extra[1]["brand"] + "-" + extra[1]["display_name"]).lower().replace(" ", "-"), display_name="Zzz Four", brand="Zzz"))
printer_cases.append(printers_case("collisions", WORK / "thumb_registry", colliding))
default_dump = json.dumps(printer_cases[0]["registry"], sort_keys=True)
for case in printer_cases[1:]:
    if json.dumps(case["registry"], sort_keys=True) == default_dump:
        case["registry"] = "default"
save_json(OUT / "printers.json", {"cases": printer_cases})

# slicers list
save_json(OUT / "slicers.json", {
    "response": answer(client.get("/api/system/slicers")),
})

# bed-model
bed_cases = []
for name, root, query in [
    ("no_registry", empty_root, "device_profile_id=BambuStudio:bbl:bambu-lab-h2d:0.4"),
    ("missing_param", None, ""),
    ("unknown_profile", None, "device_profile_id=nope"),
    ("known_profile", None, "device_profile_id=BambuStudio:bbl:bambu-lab-h2d:0.4"),
]:
    previous = os.environ.get("LUMINA_MACHINE_REGISTRY_DIR")
    if root is not None:
        os.environ["LUMINA_MACHINE_REGISTRY_DIR"] = str(root)
    try:
        r = client.get("/api/system/machine-registry/bed-model" + ("?" + query if query else ""))
        bed_cases.append({"name": name, "query": query, "registry": "empty" if root else "default", **answer(r)})
    finally:
        if previous is None:
            os.environ.pop("LUMINA_MACHINE_REGISTRY_DIR", None)
        else:
            os.environ["LUMINA_MACHINE_REGISTRY_DIR"] = previous
default_registry = dump_registry(registry_dir)
bed_cases_known_ids = [d["device_profile_id"] for d in default_registry["devices"]][:3]
save_json(OUT / "bed_model.json", {"cases": bed_cases, "known_ids": bed_cases_known_ids})

# --------------------------------------------------------------------------------------------------- cache cleanup
def build_tree(root: Path, tree: dict):
    shutil.rmtree(root, ignore_errors=True)
    root.mkdir(parents=True)
    for rel, size in tree.items():
        path = root / rel
        if size is None:
            path.mkdir(parents=True, exist_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"z" * size)


TREES = {
    "empty": {},
    "main_only": {"a.3mf": 10, "b.GLB": 20, "c.png": 30, "d.jpg": 40, "e.txt": 50, "f.JPEG": 60, "g.npy": 70,
                  "h.3MF": 5, "noext": 7, ".png": 3},
    "protected": {"lumina_stats.txt": 100, "lumina_lut.json": 200, "x.txt": 1},
    "subdirs": {"temp/a.bin": 11, "temp/b": 12, "temp/sub/c.png": 13, "models/m.stl": 14, "models/n.3mf": 15,
                "models/inner/x.glb": 16, "keep.json": 17, "k.png": 18},
    "mixed": {"temp/a.txt": 1, "models/b.glb": 2, "c.3mf": 3, "lumina_stats.txt": 4, "d.zip": 5, "sub/e.png": 6,
              "sub/other/f.3mf": 7, "zero.png": 0, "temp": None, "emptydir/": None},
}
cleanup_cases = []
root = WORK / "output"
for name, tree in TREES.items():
    tree = {k.rstrip("/"): v for k, v in tree.items() if not k.endswith("/") or v is None}
    # "temp: None" in `mixed` conflicts with temp/a.txt; keep only real files there.
    tree = {k: v for k, v in tree.items() if not (v is None and any(o.startswith(k + "/") for o in tree))}
    build_tree(root, tree)
    deleted, freed = system_module.cleanup_output_dir(str(root))
    remaining = sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())
    cleanup_cases.append({"name": name, "tree": tree, "deleted": deleted, "freed": freed, "remaining": remaining})
missing = system_module.cleanup_output_dir(str(WORK / "does_not_exist"))
cleanup_cases.append({"name": "missing_dir", "tree": None, "deleted": missing[0], "freed": missing[1],
                      "remaining": []})

# The output folder keeps files that the registry still refers to: registered files and files that are being read.
def referenced_cleanup(name, files, registry=(), held=()):
    build_tree(root, files)
    file_registry = FileRegistry()
    for file in registry:
        file_registry.register_path("s", str(root / file), file)
    with contextlib.ExitStack() as stack:
        for file in held:
            stack.enter_context(file_registry.read_lease(str(root / file)))
        deleted, freed = system_module.cleanup_output_dir(str(root), file_registry=file_registry)
        remaining = sorted(p.name for p in root.iterdir())
    return {"name": name, "files": files, "registry": list(registry), "held": list(held),
            "deleted": deleted, "freed": freed, "remaining": remaining}


referenced_cases = [
    referenced_cleanup("registered", {"a.3mf": 10, "b.png": 20, "c.txt": 30, "d.bin": 40}, ["a.3mf", "a.3mf"]),
    referenced_cleanup("held", {"a.3mf": 10, "b.png": 20, "c.txt": 30}, held=["b.png"]),
    referenced_cleanup("registered and held", {"a.3mf": 10, "b.png": 20, "c.txt": 30}, ["a.3mf"], ["a.3mf", "c.txt"]),
    referenced_cleanup("all", {"a.3mf": 10, "b.png": 20}, ["a.3mf", "b.png"]),
]

# The response of the endpoint for given component counts.
class Counted:
    def __init__(self, registry, sessions):
        self.registry, self.sessions = registry, sessions

    def clear_all(self, registry=None):
        return self.registry

    def try_delete_unreferenced(self, path):  # Nothing is registered here.
        os.remove(path)
        return True


def endpoint_answer(registry_n, sessions_n, tree):
    build_tree(system_module.config.OUTPUT_DIR if False else root, tree)
    saved = system_module.config.OUTPUT_DIR
    system_module.config.OUTPUT_DIR = str(root)
    app.dependency_overrides[dependencies.get_file_registry] = lambda: Counted(registry_n, sessions_n)
    app.dependency_overrides[dependencies.get_session_store] = lambda: Counted(sessions_n, sessions_n)
    try:
        return answer(client.post("/api/system/clear-cache"))
    finally:
        system_module.config.OUTPUT_DIR = saved
        app.dependency_overrides[dependencies.get_file_registry] = lambda: REGISTRY


endpoint_cases = [
    {"registry": 0, "sessions": 0, "tree": {}, **endpoint_answer(0, 0, {})},
    {"registry": 3, "sessions": 2, "tree": {"a.3mf": 10, "b.png": 5, "c.bin": 7, "temp/t": 4},
     **endpoint_answer(3, 2, {"a.3mf": 10, "b.png": 5, "c.bin": 7, "temp/t": 4})},
]
forbidden = answer(client.post("/api/system/clear-cache", headers={"origin": "https://evil.example"}))
save_json(OUT / "clear_cache.json", {
    "cleanup": cleanup_cases, "referenced": referenced_cases, "endpoint": endpoint_cases, "forbidden_origin": forbidden,
    "constants": {
        "cleanable": sorted(system_module.CLEANABLE_EXTENSIONS), "protected": sorted(system_module.PROTECTED_FILES),
        "forbidden_detail": system_module.CLEAR_CACHE_FORBIDDEN_DETAIL,
    },
})

# --------------------------------------------------------------------------------------------------- slicer
slicer_cases = {"detect": answer(client.get("/api/slicer/detect"))}

validate_cases = []
fake_app = WORK / "NoPlist.app"
fake_app.mkdir()
(WORK / "plain_dir").mkdir()
for name, path in {
    "empty": "", "missing": "/no/such/Thing.app", "not_app": "/Applications", "dir_not_app": str(WORK / "plain_dir"),
    "app_without_plist": str(fake_app), "relative": "x.app", "tilde": "~/missing.app", "spaces": "  ",
}.items():
    validate_cases.append({"name": name, "path": path, **answer(client.post("/api/slicer/custom-path/validate", json={"path": path}))})
validate_cases.append({"name": "no_body", "path": None, **answer(client.post("/api/slicer/custom-path/validate", json={}))})
validate_cases.append({"name": "path_number", "path": 5, **answer(client.post("/api/slicer/custom-path/validate", json={"path": 5}))})
slicer_cases["validate"] = validate_cases

out_dir = Path(config.OUTPUT_DIR)
(out_dir).mkdir(parents=True, exist_ok=True)
(out_dir / "ok.3mf").write_bytes(b"3mf")
(out_dir / "note.txt").write_bytes(b"t")
(out_dir / "UP.3MF").write_bytes(b"3mf")
outside = WORK / "outside.3mf"
outside.write_bytes(b"3mf")
ids = {}
ids["ID_PUBLIC"] = REGISTRY.register_path("s", str(out_dir / "ok.3mf"), "ok.3mf")
ids["ID_UPPER"] = REGISTRY.register_path("s", str(out_dir / "UP.3MF"), "UP.3MF")
ids["ID_PRIVATE"] = REGISTRY.register_path("s", str(out_dir / "ok.3mf"), "ok.3mf", is_public=False)
ids["ID_TXT"] = REGISTRY.register_path("s", str(out_dir / "note.txt"), "note.txt")
ids["ID_OUTSIDE"] = REGISTRY.register_path("s", str(outside), "outside.3mf")
(out_dir / "gone.3mf").write_bytes(b"3mf")
ids["ID_GONE"] = REGISTRY.register_path("s", str(out_dir / "gone.3mf"), "gone.3mf")
(out_dir / "gone.3mf").unlink()
LAUNCH = [
    ("no_source", {"slicer_id": "bambu_studio"}, True),
    ("empty_file_path", {"slicer_id": "bambu_studio", "file_path": ""}, True),
    ("no_slicer_id", {"file_path": "x.3mf"}, True),
    ("file_path_txt", {"slicer_id": "bambu_studio", "file_path": "NOTE:note.txt"}, True),
    ("file_path_outside", {"slicer_id": "bambu_studio", "file_path": "OUTSIDE:outside.3mf"}, False),
    ("file_path_outside_garbage", {"slicer_id": "bambu_studio", "file_path": "/etc/passwd.3mf"}, True),
    ("file_path_missing", {"slicer_id": "bambu_studio", "file_path": "OUT:nothere.3mf"}, True),
    ("file_path_ok", {"slicer_id": "bambu_studio", "file_path": "OUT:ok.3mf"}, True),
    ("file_path_ok_upper", {"slicer_id": "bambu_studio", "file_path": "OUT:UP.3MF"}, True),
    ("file_path_traversal", {"slicer_id": "bambu_studio", "file_path": "OUT:../x.3mf"}, True),
    ("url_public", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_PUBLIC}"}, True),
    ("url_upper", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_UPPER}"}, True),
    ("url_private", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_PRIVATE}"}, True),
    ("url_txt", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_TXT}"}, True),
    ("url_outside", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_OUTSIDE}"}, False),
    ("url_gone", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_GONE}"}, True),
    ("url_unknown", {"slicer_id": "bambu_studio", "download_url": "/api/files/00000000-0000-0000-0000-000000000000"}, True),
    ("url_absolute", {"slicer_id": "bambu_studio", "download_url": "http://x/api/files/{ID_PUBLIC}"}, True),
    ("url_scheme_relative", {"slicer_id": "bambu_studio", "download_url": "//x/api/files/{ID_PUBLIC}"}, True),
    ("url_query", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_PUBLIC}?x=1#y"}, True),
    ("url_params", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_PUBLIC};a=b"}, True),
    ("url_spaces", {"slicer_id": "bambu_studio", "download_url": "  /api/files/{ID_PUBLIC}  "}, True),
    ("url_inner_space", {"slicer_id": "bambu_studio", "download_url": "/api/files/a b"}, True),
    ("url_slash", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_PUBLIC}/x"}, True),
    ("url_dotdot", {"slicer_id": "bambu_studio", "download_url": "/api/files/.."}, True),
    ("url_dot", {"slicer_id": "bambu_studio", "download_url": "/api/files/."}, True),
    ("url_wrong_prefix", {"slicer_id": "bambu_studio", "download_url": "/files/{ID_PUBLIC}"}, True),
    ("url_empty_id", {"slicer_id": "bambu_studio", "download_url": "/api/files/"}, True),
    ("url_backslash", {"slicer_id": "bambu_studio", "download_url": "/api/files/a\\b"}, True),
    ("url_wins_over_path", {"slicer_id": "bambu_studio", "download_url": "/api/files/{ID_PUBLIC}", "file_path": "OUT:nothere.3mf"}, True),
    ("with_slicer_path", {"slicer_id": "orca_slicer", "download_url": "/api/files/{ID_PUBLIC}", "slicer_path": "/Applications/OrcaSlicer.app"}, True),
    ("slicer_path_missing", {"slicer_id": "orca_slicer", "download_url": "/api/files/{ID_PUBLIC}", "slicer_path": "/no/Orca.app"}, True),
]
launch_cases = []
for name, request, web in LAUNCH:
    body = json.loads(json.dumps(request))
    for key in ("file_path", "download_url"):
        value = body.get(key)
        if isinstance(value, str):
            for token, id_ in ids.items():
                value = value.replace("{" + token + "}", id_)
            if value.startswith("OUT:"):
                value = str(out_dir / value[4:])
            elif value.startswith("NOTE:"):
                value = str(out_dir / value[5:])
            elif value.startswith("OUTSIDE:"):
                value = str(WORK / value[8:])
            body[key] = value
    response = client.post("/api/slicer/launch", json=body)
    result = answer(response)
    result["body"] = json.loads(json.dumps(result["body"]).replace("\\\\", "\\"))
    launch_cases.append({"name": name, "request": request, "web": web, **result})
slicer_cases["launch"] = launch_cases
save_json(OUT / "slicer.json", slicer_cases)

# --------------------------------------------------------------------------------------------------- environment
# Only `resolve_settings_file` is ported. `web` is false where the result depends on a home folder, which a
# browser does not have (`expanduser`). Rule (exact): the same text of the path, or the same error text.
SETTINGS_PATHS = [
    "0", "-1", "NaN", "\t\n", "/", "//", "//a", "///a", "/a//b/./c/", "/a/../b.json", "./a", ".", "..", "/ a /b ",
    "\u00a0/abs/s.json\u3000", "\u001c/abs/s.json\u001f", "\u0085/abs/s.json", "\ufeff/abs/s.json",
    "\u200b/abs/s.json", "\u001c\u001f", "\ufeff", "C:\\s.json", "file:///s.json", "/色彩/设置.json",
]
env_settings = []
for value in SETTINGS_PATHS + ["~", "~/s.json", "~nobody-here/s.json"]:
    case = {"value": value, "web": not value.startswith("~")}
    if case["web"]:
        try:
            case["result"] = str(system_module.resolve_settings_file({"LUMINA_SETTINGS_PATH": value}))
        except ValueError as exc:
            case["error"] = str(exc)
    env_settings.append(case)
save_json(OUT / "env.json", {"LUMINA_SETTINGS_PATH": env_settings})

# --------------------------------------------------------------------------------------------------- cache cleanup
# The complete cleanup with the real FileRegistry and SessionStore. All files are in OUTPUT_DIR.
# Rules (exact): status, the keys of the answer, `status`, `details` and the remaining files are the same.
# `deleted_files` and `freed_bytes` of the Web version are `gone_files` and `gone_bytes` (the files that are
# really missing afterwards; plan section 2.1), not the numbers of the original answer. The message has the
# same form with the Web number.
from api.session_store import SessionStore  # noqa: E402


def full_cleanup(name, files, registry=(), sessions=(), fail=(), missing=()):
    build_tree(root, files)
    file_registry = FileRegistry()
    # With an attribute of the instance, upstream deletes with os.remove (replaced below), not in a trash folder.
    file_registry._delete_path = file_registry._delete_path
    for file in registry:
        file_registry.register_path("s", str(root / file), file)
    store = SessionStore()
    for names in sessions:
        session_id = store.create()
        for file in names:
            store.register_temp_file(session_id, str(root / file))
    for file in missing:
        (root / file).unlink()
    before = {p.name: p.stat().st_size for p in root.iterdir()}
    failing = {str(root / file) for file in fail}
    saved_dir, saved_remove = system_module.config.OUTPUT_DIR, os.remove

    def remove(path, *args, **kwargs):
        if str(path) in failing:
            raise PermissionError(13, "Permission denied", str(path))
        return saved_remove(path, *args, **kwargs)

    system_module.config.OUTPUT_DIR = str(root)
    app.dependency_overrides[dependencies.get_file_registry] = lambda: file_registry
    app.dependency_overrides[dependencies.get_session_store] = lambda: store
    os.remove = remove
    try:
        result = answer(client.post("/api/system/clear-cache"))
    finally:
        os.remove = saved_remove
        system_module.config.OUTPUT_DIR = saved_dir
        app.dependency_overrides[dependencies.get_file_registry] = lambda: REGISTRY
        del app.dependency_overrides[dependencies.get_session_store]
    remaining = sorted(p.name for p in root.iterdir())
    gone = [size for file, size in before.items() if file not in remaining]
    return {
        "name": name, "files": files, "registry": list(registry), "sessions": [list(s) for s in sessions],
        "fail": list(fail), "missing": list(missing), **result, "remaining": remaining,
        "gone_files": len(gone), "gone_bytes": sum(gone),
    }


save_json(OUT / "clear_cache_full.json", {"cases": [
    full_cleanup("plain", {"a.3mf": 10, "b.png": 20, "c.txt": 30, "d.bin": 40}, ["a.3mf"], [["b.png"], []]),
    full_cleanup("registered twice", {"a.3mf": 10}, ["a.3mf", "a.3mf"]),
    full_cleanup("registry and session", {"a.3mf": 10, "b.png": 7}, ["a.3mf", "b.png"], [["a.3mf"]]),
    full_cleanup("two sessions", {"a.3mf": 10}, [], [["a.3mf", "a.3mf"], ["a.3mf"]]),
    full_cleanup("every source", {"a.3mf": 10}, ["a.3mf", "a.3mf"], [["a.3mf"], ["a.3mf"]]),
    full_cleanup("registered file fails", {"a.3mf": 10, "b.3mf": 20}, ["a.3mf", "b.3mf"], fail=["a.3mf"]),
    full_cleanup("session file fails", {"a.png": 10, "b.png": 20, "c.png": 40}, [], [["a.png", "b.png"], ["c.png"]],
                 fail=["a.png"]),
    full_cleanup("output file fails", {"a.png": 10, "b.png": 20}, fail=["a.png"]),
    full_cleanup("shared file fails", {"a.3mf": 10, "b.3mf": 5}, ["a.3mf", "a.3mf", "b.3mf"], [["a.3mf"], ["b.3mf"]],
                 fail=["a.3mf"]),
    full_cleanup("everything fails", {"a.3mf": 10, "b.png": 20, "c.txt": 30}, ["a.3mf"], [["b.png"]],
                 fail=["a.3mf", "b.png", "c.txt"]),
    full_cleanup("missing files", {"a.3mf": 10, "b.png": 20, "c.png": 5}, ["a.3mf"], [["b.png"]],
                 missing=["a.3mf", "b.png"]),
    full_cleanup("empty file", {"a.3mf": 0, "b.png": 0}, ["a.3mf"]),
]})

write_manifest(OUT, source="Lumina-Layers e31d78c8 api/routers/{system,slicer}.py run in the oracle sandbox (slicer.json: "
               "ec3df716; the current answer adds library_delivery, which the web version does not have)",
               license="AGPL-3.0-only")
print("done", {p.name: p.stat().st_size for p in OUT.iterdir()})
