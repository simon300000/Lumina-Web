# SPDX-License-Identifier: AGPL-3.0-only
"""Which operations change the modification time of a material directory in the original.

The saved-material list is sorted by the mtime of each material directory (the one with `material.json`), newest
first (`material_library.list_saved_stage_a_material_archives`, key `snapshot.path_states[dir][0]` =
`st_mtime_ns`). This script runs the real original functions and plain file system operations in a private
directory of the oracle sandbox and records only booleans and orders (never times), so the output is stable.
Run with ``tools/oracle/run.sh python tools/oracle/gen_registry_mtime.py``. Platform: macOS arm64 (APFS), the
oracle's platform; other file systems may differ for renames and copies, which is noted in the output.
"""
from __future__ import annotations

import os

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

for _name in list(os.environ):
    if _name.startswith("LUMINA_") and ("REGISTRY" in _name or "CATALOG" in _name):
        del os.environ[_name]
ROOT_PARENT = DATA / "registry_mtime"
os.environ["LUMINA_MATERIALS_DIR"] = str(ROOT_PARENT / "materials")
os.environ["LUMINA_SETTINGS_PATH"] = str(ROOT_PARENT / "settings" / "user_settings.json")

import platform
import shutil
import time
import warnings
from pathlib import Path
from typing import Any, Callable

deterministic()
warnings.simplefilter("ignore")

from core.single_stage import material_files, material_library

ROOT = Path(os.environ["LUMINA_MATERIALS_DIR"])
OUT = FIXTURES / "registry_mtime"
STEP = 0.05  # far above the time resolution, so "changed" is not a guess


def fresh() -> None:
    shutil.rmtree(ROOT_PARENT, ignore_errors=True)
    ROOT.mkdir(parents=True)
    Path(os.environ["LUMINA_SETTINGS_PATH"]).parent.mkdir(parents=True)
    material_files._MATERIAL_LIBRARY_CACHE.clear()


def stage_a(name: str) -> dict[str, Any]:
    return {
        "meta": {"material_name": name, "scale": 1.0},
        "parameters": {
            "channels": [{"color_name": name, "E": [0.1, 0.2, 0.3], "k": [1.0, 1.1, 1.2]}],
            "substrates": [
                {"substrate_id": "white", "C0": [1.0, 0.98, 0.97]},
                {"substrate_id": "black", "C0": [0.05, 0.05, 0.06]},
            ],
        },
    }


def save(name: str, **extra: Any) -> Any:
    return material_library.save_stage_a_material_archive(
        material_name=name, params_payload=stage_a(name),
        fit_summary={"colors": [name], "overall_validation": {"mean_delta_e": 1.0, "rmse_linear": 0.01}},
        source_summary={"image_source": "jpeg", "layer_height": 0.1, "scale": 1.0},
        material_summary={"estimated_rgb": [1, 2, 3], "estimated_k": [1.0, 1.1, 1.2]}, **extra,
    )


def order() -> list[str]:
    material_files._MATERIAL_LIBRARY_CACHE.clear()
    return [item["directory_name"] for item in material_library.list_saved_stage_a_material_archives()]


def mtime(path: Path) -> int | None:
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return None


results: list[dict[str, Any]] = []


def experiment(name: str, target: str, action: Callable[[], Any], *, parent: str | None = None) -> None:
    """Run `action`, then record whether the mtime of `target` (and of `parent`) is different afterwards."""
    time.sleep(STEP)
    before, parent_before = mtime(ROOT / target), mtime(ROOT / parent) if parent else None
    try:
        action()
        error = None
    except Exception as exc:  # recorded, not hidden
        error = type(exc).__name__
    time.sleep(STEP)
    after, parent_after = mtime(ROOT / target), mtime(ROOT / parent) if parent else None
    results.append({
        "name": name, "target": target, "error": error,
        "target_exists_after": after is not None,
        "changed": None if before is None or after is None else before != after,
        "created": before is None and after is not None,
        "parent_changed": None if parent is None else parent_before != parent_after,
    })


# --- The real functions ---
fresh()
experiment("save: new material", "新料", lambda: save("新料"))
experiment("save: merge into the same directory", "新料", lambda: save("新料", existing_directory_name="新料"))
experiment("save: override", "新料", lambda: save("新料", existing_directory_name="新料", save_mode="override"))
experiment("update metadata (in place)", "新料", lambda: material_library.update_saved_stage_a_material_archive_metadata(
    directory_name="新料", material_name="新料", brand="品牌"))
experiment("first usage record (creates usage_stats.json)", "新料",
           lambda: material_files.record_material_usage(["新料"], "4-Color"))
experiment("second usage record (overwrites usage_stats.json)", "新料",
           lambda: material_files.record_material_usage(["新料"], "4-Color"))
experiment("delete", "新料", lambda: material_library.delete_saved_stage_a_material_archive(directory_name="新料"))

# Export, then import twice: the second import cannot use the same directory name.
fresh()
save("甲")
time.sleep(STEP)
archive = ROOT_PARENT / "export.zip"
material_library.export_saved_stage_a_material_archives(directory_names=["甲"], output_path=str(archive))
shutil.rmtree(ROOT / "甲")
export_time_ns = time.time_ns()
time.sleep(STEP)
experiment("import (rename of a prepared directory)", "甲", lambda: material_library.import_saved_stage_a_material_archives(archive_path=str(archive)))
imported = ROOT / "甲"
results[-1]["imported_mtime_older_than_import_started"] = mtime(imported) is not None and mtime(imported) < export_time_ns + int(STEP * 1e9)
before_names = {path.name for path in ROOT.iterdir()}
time.sleep(STEP)
second = material_library.import_saved_stage_a_material_archives(archive_path=str(archive))
after_names = {path.name for path in ROOT.iterdir()}
results.append({"name": "second import of the same archive imports nothing", "new_directories": len(after_names - before_names),
                "imported": [item["directory_name"] for item in second.imported_materials], "entries": sorted(after_names)})

# --- Plain file system operations that the original code and other code could use ---
fresh()
d = ROOT / "d"
d.mkdir()
(d / "material.json").write_text("{}")
(d / "a.json").write_text("{}")
experiment("write_text over an existing file (in place)", "d", lambda: (d / "a.json").write_text('{"x": 1}'))
experiment("write_text to a new file", "d", lambda: (d / "b.json").write_text("{}"))
experiment("temporary file then replace over an existing file", "d", lambda: ((d / "t.tmp").write_text("{}"), (d / "t.tmp").replace(d / "a.json")))
experiment("remove a file", "d", lambda: (d / "b.json").unlink())
experiment("rename a file", "d", lambda: (d / "a.json").rename(d / "c.json"))
def rename_directory(name: str, source: Path, target: Path) -> None:
    """The mtime of the moved directory itself is compared with its value before the move."""
    before_ns, parent_before = mtime(source), mtime(target.parent)
    time.sleep(STEP)
    source.rename(target)
    time.sleep(STEP)
    results.append({"name": name, "moved_directory_mtime_changed": mtime(target) != before_ns,
                    "new_parent_mtime_changed": mtime(target.parent) != parent_before})


rename_directory("rename the directory inside the same parent", d, ROOT / "d2")
(ROOT / "p").mkdir()
rename_directory("rename the directory into another parent", ROOT / "d2", ROOT / "p" / "d3")
(ROOT / "stage").mkdir()
(ROOT / "stage" / "s").mkdir()
(ROOT / "stage" / "s" / "material.json").write_text("{}")
src_mtime = mtime(ROOT / "stage" / "s")
time.sleep(STEP)
shutil.copytree(ROOT / "stage" / "s", ROOT / "copied")
results.append({"name": "copytree keeps the source directory mtime", "same_as_source": mtime(ROOT / "copied") == src_mtime})
mkd = ROOT / "mk"
time.sleep(STEP)
mkd.mkdir()
(mkd / "material.json").write_text("{}")
shutil.copy2(ROOT / "stage" / "s" / "material.json", mkd / "x.json")
results.append({"name": "mkdir + copy2 files: directory mtime is the last entry creation", "later_than_source": mtime(mkd) > src_mtime})

# --- The order of the list ---
fresh()
for name in ("甲", "乙", "丙"):
    save(name)
    time.sleep(STEP)
orders = {"after three saves": order()}
material_files.record_material_usage(["甲"], "4-Color")
time.sleep(STEP)
orders["after the first usage record of the oldest"] = order()
material_library.update_saved_stage_a_material_archive_metadata(directory_name="乙", material_name="乙", brand="b")
time.sleep(STEP)
orders["after an in-place metadata update of the middle one"] = order()
material_files.record_material_usage(["甲"], "4-Color")
time.sleep(STEP)
orders["after the second usage record of the oldest"] = order()
material_library.delete_saved_stage_a_material_archive(directory_name="丙")
orders["after deleting the newest"] = order()

save_json(OUT / "mtime.json", {
    "platform": f"{platform.system()} {platform.machine()}",
    "sorted_by": "st_mtime_ns of the material directory, newest first; equal values keep os.walk order",
    "experiments": results, "orders": orders,
})
write_manifest(OUT, source="Lumina-Layers ec3df716, run on files made by this script", license="AGPL-3.0-only")
print(f"wrote {OUT / 'mtime.json'}")
