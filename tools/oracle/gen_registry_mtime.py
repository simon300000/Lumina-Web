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
import re
import shutil
import sys
import tempfile
import time
import warnings
import zipfile
from pathlib import Path
from typing import Any, Callable

deterministic()
warnings.simplefilter("ignore")

from api.routers import single_stage
from core import resource_seed
from core.single_stage import (
    material_files, material_library, material_package, material_registry_client, material_sync,
)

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

# --- The state of several directories after each step ---
# "same", "changed", "created", "removed" or "absent" for each directory; "." is the materials directory.
State = dict[str, int | None]


def state(directories: list[str]) -> State:
    return {name: mtime(ROOT / name) for name in directories}


def compare(before: State, after: State) -> dict[str, str]:
    return {
        name: ("absent" if after[name] is None else "created") if old is None
        else "removed" if after[name] is None else "same" if old == after[name] else "changed"
        for name, old in before.items()
    }


# How the original writes: every mkdir, rename and opening for writing below DATA or TEMP_DIR, in order. The
# audit events come before the operation, so calls that will find an existing directory are left out.
operations: list[str] | None = None
TEMP = Path(material_files.TEMP_DIR)


def label(path: Any) -> str | None:
    text = os.path.realpath(os.fsdecode(path))
    for base, prefix in ((ROOT, ""), (ROOT_PARENT, "outside/"), (TEMP, "temp/"), (Path(tempfile.gettempdir()), "temp/")):
        if Path(text).is_relative_to(os.path.realpath(base)):
            text = prefix + Path(text).relative_to(os.path.realpath(base)).as_posix()
            text = re.sub(r"[0-9a-f]{32}", "<id>", text)
            text = re.sub(r"tmp-\d+-", "tmp-<pid>-", text)
            text = re.sub(r"(material_archive_import|material_registry_package|lumina_material_backup)_[^/.]+", r"\1_<id>", text)
            return re.sub(r"_\d{8}_\d{6}", "_<time>", text)
    return None


def audit(event: str, args: tuple[Any, ...]) -> None:
    if operations is None or event not in {"open", "os.mkdir", "os.rename"}:
        return
    path = args[0]
    if not isinstance(path, (str, bytes, os.PathLike)) or (name := label(path)) is None:
        return
    if event == "os.mkdir":
        if not os.path.lexists(path) and os.path.isdir(os.path.dirname(os.fspath(path))):
            operations.append(f"mkdir {name}")
    elif event == "os.rename":
        operations.append(f"{'replace' if os.path.lexists(args[1]) else 'rename'} {name} -> {label(args[1])}")
    elif args[2] & (os.O_WRONLY | os.O_RDWR):
        operations.append(f"{'open existing' if os.path.lexists(path) else 'create'} {name}")


sys.addaudithook(audit)
steps: list[dict[str, Any]] = []


def step(name: str, directories: list[str], action: Callable[[], Any], *, trace: bool = False) -> Any:
    global operations
    time.sleep(STEP)
    before, result, error = state(directories), None, None
    operations = [] if trace else None
    try:
        result = action()
    except Exception as exc:  # recorded, not hidden
        error = type(exc).__name__
    written, operations = operations, None
    time.sleep(STEP)
    steps.append({
        "name": name, "error": error, "directories": compare(before, state(directories)),
        **({"operations": written} if trace else {}),
    })
    return result


# Plain file operations. The Web tests repeat the steps of this group in the same order.
fresh()
A, B, C = "品牌", "品牌/甲", "品牌/甲/子"
PLAIN = [".", A, B, C]
step("mkdir -p of two new levels", PLAIN, lambda: (ROOT / B).mkdir(parents=True))
step("mkdir -p of existing directories", PLAIN, lambda: (ROOT / B).mkdir(parents=True, exist_ok=True))
step("new file", PLAIN, lambda: (ROOT / B / "material.json").write_text("{}"))
step("new file in a new subdirectory", PLAIN, lambda: ((ROOT / C).mkdir(), (ROOT / C / "x").write_text("1")))
step("second new file in the subdirectory", PLAIN, lambda: (ROOT / C / "y").write_text("1"))
step("overwrite in the subdirectory", PLAIN, lambda: (ROOT / C / "y").write_text("2"))
step("replace in the subdirectory", PLAIN,
     lambda: ((ROOT / C / "y.tmp").write_text("3"), (ROOT / C / "y.tmp").replace(ROOT / C / "y")))
step("overwrite with open('w')", PLAIN, lambda: (ROOT / B / "material.json").open("w").close())
step("copy2 over an existing file", PLAIN, lambda: shutil.copy2(ROOT / C / "x", ROOT / C / "y"))
step("copy2 to a new file", PLAIN, lambda: shutil.copy2(ROOT / C / "x", ROOT / B / "copy"))
step("move a file to another directory", PLAIN, lambda: (ROOT / B / "copy").rename(ROOT / A / "copy"))
step("remove a file in the subdirectory", PLAIN, lambda: (ROOT / C / "y").unlink())
step("remove the last file of the subdirectory", PLAIN, lambda: (ROOT / C / "x").unlink())
step("remove the empty subdirectory", PLAIN, lambda: (ROOT / C).rmdir())
step("new internal directory in a material", PLAIN,
     lambda: ((ROOT / B / "_sync").mkdir(), (ROOT / B / "_sync" / "x").write_text("1")))
step("new file in that internal directory", PLAIN, lambda: (ROOT / B / "_sync" / "y").write_text("1"))
step("new internal directory in the library", PLAIN,
     lambda: ((ROOT / "_sync").mkdir(), (ROOT / "_sync" / "x").write_text("1")))
step("new empty directory", PLAIN, lambda: (ROOT / A / "空").mkdir())
step("rmtree of the material", PLAIN, lambda: shutil.rmtree(ROOT / B))
plain, steps = steps, []

# Every level of `destination_dir.parent.mkdir(parents=True)` followed by `replace`.
fresh()
(ROOT / "旧/料").mkdir(parents=True)
(ROOT / "旧/料/material.json").write_text("{}")
moved_before = mtime(ROOT / "旧/料")
step("move to a parent that does not exist", [".", "旧", "旧/料", "新", "新/二", "新/二/料"],
     lambda: ((ROOT / "新/二").mkdir(parents=True), (ROOT / "旧/料").replace(ROOT / "新/二/料")))
steps[-1]["moved_directory_keeps_its_mtime"] = mtime(ROOT / "新/二/料") == moved_before
# One rename gives both parents (almost) the same time. Change the next directory, so that its time is different.
time.sleep(STEP)
(ROOT / "新/二/x").write_text("1")
moved_before = mtime(ROOT / "新/二")
step("move a directory over an empty directory", [".", "新", "新/二", "旧"], lambda: (ROOT / "新/二").replace(ROOT / "旧"))
steps[-1]["moved_directory_keeps_its_mtime"] = mtime(ROOT / "旧") == moved_before
moves, steps = steps, []

# delete_saved_stage_a_material_archive and _prune_empty_parents.
def remove_material(directory: str) -> Any:
    return material_library.delete_saved_stage_a_material_archive(directory_name=directory)


fresh()
for name in ("甲", "乙"):
    save(name, brand="品牌")
save("根")
step("delete one of two materials of a brand", [".", "品牌", "品牌/甲", "品牌/乙"], lambda: remove_material("品牌/甲"))
step("delete the last material of a brand", [".", "品牌", "品牌/乙"], lambda: remove_material("品牌/乙"))
step("delete a material without a brand", [".", "根"], lambda: remove_material("根"))
save("甲", brand="品牌")
(ROOT / "集团/空").mkdir(parents=True)
(ROOT / "品牌").rename(ROOT / "集团/品牌")
step("delete: an empty sibling stops the cleanup", [".", "集团", "集团/品牌", "集团/空"], lambda: remove_material("集团/品牌/甲"))
step("delete of a missing material", [".", "集团"], lambda: remove_material("集团/品牌/甲"))
save("甲", brand="品牌")
(ROOT / "集团/空").rmdir()
(ROOT / "品牌").rename(ROOT / "集团/品牌")
step("delete: several empty levels are removed", [".", "集团", "集团/品牌"], lambda: remove_material("集团/品牌/甲"))
save("甲", brand="品牌")
(ROOT / "品牌/说明.txt").write_text("1")
step("delete: a remaining file keeps the brand", [".", "品牌", "品牌/甲"], lambda: remove_material("品牌/甲"))
(ROOT / "空/二").mkdir(parents=True)
step("_prune_empty_parents itself", [".", "空", "空/二"], lambda: material_files._prune_empty_parents(ROOT / "空/二", ROOT))
deletes, steps = steps, []

# How every function of the material code writes.
fresh()
D = [".", "甲", "品牌", "品牌/乙", "_sync"]
step("save: new", D, lambda: save("甲"), trace=True)
step("save: new, with a new brand", D, lambda: save("乙", brand="品牌"), trace=True)
step("save: merge", D, lambda: save("甲", existing_directory_name="甲"), trace=True)
step("save: override", D, lambda: save("甲", existing_directory_name="甲", save_mode="override"), trace=True)
step("update metadata", D, lambda: material_library.update_saved_stage_a_material_archive_metadata(
    directory_name="甲", material_name="甲", brand="b"), trace=True)
step("usage: first", D, lambda: material_files.record_material_usage(["甲", "品牌/乙"], "4-Color"), trace=True)
step("usage: second", D, lambda: material_files.record_material_usage(["甲", "品牌/乙"], "4-Color"), trace=True)
BUNDLE = ROOT_PARENT / "bundle.zip"
step("export", D, lambda: material_library.export_saved_stage_a_material_archives(
    directory_names=["甲", "品牌/乙"], output_path=str(BUNDLE)), trace=True)
step("validate a bundle", D, lambda: material_package.validate_material_bundle_archive(archive_path=str(BUNDLE)))
step("sync index: first write", D, lambda: material_sync._write_material_sync_index(
    ROOT, material_sync._empty_material_sync_index()), trace=True)
step("sync index: second write", D, lambda: material_sync._write_material_sync_index(
    ROOT, material_sync._empty_material_sync_index()), trace=True)


def take_lock() -> None:
    with material_sync._MaterialSyncRefreshFileLock(ROOT):
        pass


step("sync lock: first use", D, take_lock, trace=True)
step("sync lock: second use", D, take_lock, trace=True)
step("seed state: first write", D, lambda: resource_seed.write_seed_state(ROOT / "_sync", state="ready"), trace=True)


def downloaded_package() -> None:
    descriptor, path = material_registry_client._new_temp_material_registry_package_path()
    os.close(descriptor)
    path.unlink()


step("registry package download file", D, downloaded_package, trace=True)


def import_archive(path: Path) -> Any:
    return material_library.import_saved_stage_a_material_archives(archive_path=str(path))


remove_material("甲")
remove_material("品牌/乙")
step("import: new materials, one with a new brand", D, lambda: import_archive(BUNDLE), trace=True)
step("import: the same revisions are skipped", D, lambda: import_archive(BUNDLE))
sync_index = material_sync._load_material_sync_index(ROOT)
material_id, installed_entry = next(iter(sync_index["installed"].items()))
step("rollback to an installed revision", D, lambda: material_sync.rollback_material_sync_revision(
    material_id=material_id, revision_id=installed_entry["revision_id"]), trace=True)


def material_zip(name: str, entries: list[tuple[str, str | None]]) -> Path:
    """An archive without a manifest. `(directory, file)` copies a file of 甲; a null file is an extra file."""
    path = ROOT_PARENT / name
    with zipfile.ZipFile(path, "w") as archive:
        for target, source in entries:
            archive.writestr(target, "1" if source is None else SAMPLE[source])
    return path


SAMPLE = {name: (ROOT / "甲" / name).read_text(encoding="utf-8") for name in ("material.json", "stage_A_parameters.json")}


def files_of(directory: str) -> list[tuple[str, str | None]]:
    return [(f"materials/{directory}/{name}", name) for name in SAMPLE]


plain_zip = material_zip("plain.zip", [*files_of("丙"), ("materials/丙/附件/x", None)])
step("import without a manifest", [*D, "丙", "丙/附件"], lambda: import_archive(plain_zip), trace=True)
step("import of an existing name", [*D, "丙", "丙/附件"], lambda: import_archive(plain_zip), trace=True)
broken_zip = material_zip("broken.zip", [*files_of("新品牌/a"), ("materials/新品牌/b/material.json", "material.json")])
step("import: the second material is invalid", [*D, "新品牌", "新品牌/a"], lambda: import_archive(broken_zip))


def backup_and_restore() -> None:
    backup = single_stage._create_material_directory_backup("品牌/乙")
    save("乙", existing_directory_name="品牌/乙")
    (ROOT / "品牌/乙/新").write_text("1")
    time.sleep(STEP)
    single_stage._restore_material_directory_backup(backup)
    single_stage._discard_material_directory_backup(backup)


step("the route's backup and restore after a failed save", D, backup_and_restore, trace=True)


def new_material_rollback() -> None:
    snapshot = single_stage._create_new_material_candidate_snapshot(material_name="丁", brand="新品牌")
    save("丁", brand="新品牌")
    single_stage._rollback_new_material_write(snapshot=snapshot)


step("the route's rollback of a new material", [*D, "新品牌", "新品牌/丁"], new_material_rollback)
writers, steps = steps, []

# --- The order after imports ---
import_orders: dict[str, Any] = {}


def library(*names: str) -> None:
    """A new library with these materials, the last one is the newest."""
    fresh()
    for name in names:
        save(name)
        time.sleep(STEP)


def exported(name: str, directories: list[str]) -> Path:
    path = ROOT_PARENT / name
    material_library.export_saved_stage_a_material_archives(directory_names=directories, output_path=str(path))
    return path


library("甲", "乙", "丙")
first, second = exported("1.zip", ["甲"]), exported("2.zip", ["乙"])
for name in ("甲", "乙"):
    remove_material(name)
for path in (first, second):
    import_archive(path)
    time.sleep(STEP)
import_orders["import 甲, then 乙"] = order()
material_files.record_material_usage(["甲"], "4-Color")
import_orders["then the first usage of 甲"] = order()
time.sleep(STEP)
material_files.record_material_usage(["丙"], "4-Color")
time.sleep(STEP)
material_files.record_material_usage(["甲"], "4-Color")
import_orders["then the first usage of 丙 and the second usage of 甲"] = order()

for directories in (["甲", "乙"], ["乙", "甲"]):
    library("甲", "乙", "丙")
    path = exported("both.zip", directories)
    remove_material("甲")
    remove_material("乙")
    import_archive(path)
    import_orders[f"one bundle with {directories[0]}, {directories[1]}"] = order()

# Without a manifest the directories are sorted before they are installed, but copytree keeps the time of the
# extracted directory. It is the time when its last entry was extracted, so the order of the ZIP entries counts.
for name, entries in {
    "甲 and then 乙": [*files_of("甲"), *files_of("乙")],
    "乙 and then 甲": [*files_of("乙"), *files_of("甲")],
    "甲, 乙, and the last file of 甲": [files_of("甲")[0], *files_of("乙"), files_of("甲")[1]],
    "甲, 乙, and a new subdirectory of 甲": [*files_of("甲"), *files_of("乙"), ("materials/甲/附件/x", None)],
    "甲 with a subdirectory, 乙, and another file in that subdirectory": [
        *files_of("甲"), ("materials/甲/附件/x", None), *files_of("乙"), ("materials/甲/附件/y", None)],
}.items():
    fresh()
    import_archive(material_zip("order.zip", entries))
    import_orders[f"no manifest, entries of {name}"] = order()

# The time is that of the preparation (before the lock), not that of the installation.
for kind in ("bundle", "no manifest"):
    library("甲", "乙", "丙")
    first, second = exported("1.zip", ["甲"]), exported("2.zip", ["乙"])
    if kind == "no manifest":
        first, second = material_zip("1.zip", files_of("甲")), material_zip("2.zip", files_of("乙"))
    remove_material("甲")
    remove_material("乙")
    with material_library.prepare_material_archive(str(first)) as prepared_first:
        time.sleep(STEP)
        with material_library.prepare_material_archive(str(second)) as prepared_second:
            time.sleep(STEP)
            material_files.record_material_usage(["丙"], "4-Color")
            time.sleep(STEP)
            install_started = time.time_ns()
            time.sleep(STEP)
            prepared_second.install()
            time.sleep(STEP)
            prepared_first.install()
    import_orders[f"{kind}: prepare 甲, prepare 乙, use 丙, install 乙, install 甲"] = order()
    import_orders[f"{kind}: both directories are older than the first installation"] = all(
        mtime(ROOT / name) < install_started for name in ("甲", "乙"))

# A restored backup keeps the time of the directory before the failed change.
library("甲", "乙")
backup = single_stage._create_material_directory_backup("甲")
material_files.record_material_usage(["甲"], "4-Color")
restore_orders = {"first usage of 甲": order()}
time.sleep(STEP)
single_stage._restore_material_directory_backup(backup)
single_stage._discard_material_directory_backup(backup)
restore_orders["after the backup is restored"] = order()

# --- Equal times ---
# Python does not sort os.walk or Path.walk. This shows what the file system (APFS) returns.
ties: list[dict[str, Any]] = []
TIE_NAMES = [["甲", "乙", "丙", "丁", "戊"], ["a", "b", "c", "d", "e", "f"], ["PLA", "PETG", "ABS", "品牌", "Z", "0"]]
for names in TIE_NAMES:
    walked: list[list[str]] = []
    listed: list[list[str]] = []
    for created in (names, names[::-1], sorted(names)):
        fresh()
        for name in created:
            save(name)
        for name in names:
            os.utime(ROOT / name, ns=(10**18, 10**18))
        walked.append(next(os.walk(ROOT))[1])
        listed.append(order())
    ties.append({
        "names": names, "walk_order": walked[0],
        "same_order_for_each_creation_order": all(item == walked[0] for item in walked),
        "walk_is_creation_order": [item == created for item, created in zip(walked, (names, names[::-1], sorted(names)))],
        "walk_is_sorted": walked[0] == sorted(names),
        "list_is_walk_order_when_times_are_equal": listed == walked,
    })

# The walk is depth first, so a brand keeps its place among the materials.
fresh()
for name, brand in (("甲", None), ("乙", "品牌"), ("丙", "品牌"), ("丁", None)):
    save(name, brand=brand)
for name in ("甲", "品牌/乙", "品牌/丙", "丁"):
    os.utime(ROOT / name, ns=(10**18, 10**18))
nested_walk = [path.relative_to(ROOT).as_posix() for path, _, files in ROOT.walk() if "material.json" in files]
nested_ties = {"walk_order": nested_walk, "list_is_walk_order_when_times_are_equal": order() == nested_walk}

# Directories that are created one after another never go back in time.
fresh()
created_times = []
for number in range(300):
    (ROOT / str(number)).mkdir()
    (ROOT / str(number) / "material.json").write_text("{}")
    created_times.append(mtime(ROOT / str(number)))

save_json(OUT / "mtime.json", {
    "platform": f"{platform.system()} {platform.machine()}",
    "sorted_by": "st_mtime_ns of the material directory, newest first; equal values keep os.walk order",
    "experiments": results, "orders": orders,
    "directory_states": "same, changed, created, removed or absent; '.' is the materials directory",
    "plain": plain, "moves": moves, "deletes": deletes, "writers": writers,
    "import_orders": import_orders, "restore_orders": restore_orders,
    "ties": {
        "note": "The order depends on the file system. Only APFS on macOS was tested.",
        "flat": ties, "nested": nested_ties,
        "quick_creations_never_go_back_in_time": created_times == sorted(created_times),
    },
})
write_manifest(OUT, source="Lumina-Layers ec3df716, run on files made by this script", license="AGPL-3.0-only")
print(f"wrote {OUT / 'mtime.json'}")
