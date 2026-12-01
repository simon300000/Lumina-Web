# SPDX-License-Identifier: AGPL-3.0-only
"""Shows where each result of upstream's `guess_mime` comes from.

    tools/oracle/run.sh python tools/oracle/gen_services_feedback_mime.py   (after gen_services_feedback.py)

`guess_mime` is run without any changes to `mimetypes`, so it also reads the type files of this computer. `builtin`
is the result of the same function with only the table in Python. Both were saved without looking at web results:
- `same`: both are equal on this computer. Another computer can still replace a type;
- `system`: the type comes from a file of this computer, so it is not a reference for other computers.

Comparison rule: for every extension that the product uses, the web version must return `original`, from the fixed
macOS environment and its /etc/apache2/mime.types. The project lead chose macOS as the reference platform after
the first web results were known. This data was not changed for that. The other names are kept but not compared;
they are listed in web/test/services_feedback_oracle.test.ts. Windows, Linux and a macOS without this file are
not confirmed.

The whole list of affected extensions is written to build/oracle and not committed.
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import platform
import sys

from oracle_common import DATA, FIXTURES, save_json

known = list(mimetypes.knownfiles)  # before anything reads or changes it
initialized = mimetypes.inited

import api.feedback_mime as feedback_mime
from api.feedback_mime import guess_mime
from api.file_bridge import SUPPORTED_UPLOAD_IMAGE_EXTENSIONS


def read_file(path: str) -> dict:
    """What `mimetypes.init()` can do with one file. A denied file is not the same as a missing file."""
    item: dict = {"path": path, "is_file": os.path.isfile(path)}
    try:
        os.stat(path)
        with open(path, "rb") as source:
            data = source.read()
    except OSError as exc:
        return {**item, "error": type(exc).__name__, "errno": exc.errno}
    table = mimetypes.MimeTypes(filenames=())
    before = dict(table.types_map[True])
    table.read(path)
    strict = table.types_map[True]
    listed = mimetypes.MimeTypes(filenames=())
    listed.types_map = ({}, {})
    listed.types_map_inv = ({}, {})
    listed.read(path)
    return {
        **item, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
        "extensions": len(listed.types_map[True]),
        "added": sum(key not in before for key in strict),
        "replaced": {key: [before[key], strict[key]] for key in sorted(before) if strict[key] != before[key]},
    }


def main() -> None:
    files = [read_file(path) for path in known]
    builtin_table = mimetypes.MimeTypes(filenames=())
    strict = dict(builtin_table.types_map[True])
    not_strict = dict(builtin_table.types_map[False])

    groups = {
        "original_image": sorted(SUPPORTED_UPLOAD_IMAGE_EXTENSIONS),
        # Browsers choose a File's type from its extension. The frontend accepts any name if the type is accepted,
        # for example image/jpeg. Which browsers use such a type for these names was not checked.
        "other_image_names": [".jpe", ".pjp", ".pjpeg", ".svgz"],
        "no_extension": [".bin"],
        # The frontend sends these as source files or the server writes them. They get no type from `guess_mime`.
        "other_files": [".3mf", ".zip", ".glb", ".stl", ".obj", ".npy", ".npz", ".json", ".msgpack", ".md", ".txt",
                        ".log", ".pdf", ".xlsx", ".xyz", ".lumina-workshop"],
    }
    names = {group: [f"original{item}" for item in items] for group, items in groups.items()}
    basics = json.loads((FIXTURES / "services" / "feedback" / "basics.json").read_text(encoding="utf-8"))["mime"]
    names["samples"] = list(basics)  # the samples of gen_services_feedback.py
    system = {name: guess_mime(name) for items in names.values() for name in items}
    assert basics == {name: system[name] for name in basics}
    merged = dict(mimetypes.types_map)

    # The same function with the built-in table only.
    class BuiltIn:
        guess_type = staticmethod(builtin_table.guess_type)

    feedback_mime.mimetypes = BuiltIn
    builtin = {name: guess_mime(name) for name in system}
    feedback_mime.mimetypes = mimetypes

    save_json(FIXTURES / "services" / "feedback" / "mime.json", {
        "python": platform.python_version(), "platform": f"{sys.platform} {platform.machine()}",
        "macos": platform.mac_ver()[0], "initialized_before": initialized, "known_files": files,
        "windows_registry_module": mimetypes._winreg is not None,
        "results": [
            {"group": group, "name": name, "original": system[name], "builtin": builtin[name],
             "source": "same" if system[name] == builtin[name] else "system",
             "builtin_not_strict": not_strict.get(os.path.splitext(name)[1])}
            for group, items in names.items() for name in items
        ],
        "added_extensions": len(set(merged) - set(strict)),
        "replaced_extensions": sum(merged.get(key) != strict[key] for key in strict),
    })
    (DATA / "feedback_mime_system_types.json").write_text(json.dumps(
        {key: merged[key] for key in sorted(merged) if merged[key] != strict.get(key)}, indent=1))


main()
