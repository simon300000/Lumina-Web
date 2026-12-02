# SPDX-License-Identifier: AGPL-3.0-only
"""The order in which Pillow 13.0.0 tries its plugins for a path, in a new process with and without HEIF.

    tools/oracle/run.sh python tools/oracle/gen_imageformats_open_order.py

The rules are in tests/fixtures/imageformats/rules_open_order.json. For each case, a new process (this script
with --child) opens one file that no plugin accepts. All plugins have then been tried once, in the order of
PIL's list. Writes tests/fixtures/imageformats_open/order.json: each different list once, and its index for
each case. "bytes" stands for opening BytesIO, without a path.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

DATA = b"\xfe" * 64


def child(source: str, heif: bool) -> None:
    import io

    from PIL import Image, UnidentifiedImageError

    if heif:
        from pillow_heif import register_heif_opener

        register_heif_opener()
    start = list(Image.ID)
    try:
        Image.open(io.BytesIO(DATA) if source == "bytes" else source)
    except UnidentifiedImageError:
        print(json.dumps({"start": start, "order": list(Image.ID)}))
        return
    raise SystemExit("the file was opened")


def main() -> None:
    from oracle_common import FIXTURES, deterministic, save_json
    from PIL import Image

    deterministic()
    Image.init()
    known = sorted(Image.registered_extensions())
    extensions = [*known, ".heic", ".heif", ".hif", "", ".unknown", ".TIF", ".WebP", ".PNG"]
    orders: list[list[str]] = []
    result: dict[str, dict[str, int]] = {}
    with tempfile.TemporaryDirectory() as directory:
        for heif in (True, False):
            cases: dict[str, int] = {}
            for extension in ["bytes", *dict.fromkeys(extensions)]:
                source = "bytes"
                if extension != "bytes":
                    path = Path(directory) / f"image{extension}"
                    path.write_bytes(DATA)
                    source = str(path)
                run = subprocess.run(
                    [sys.executable, __file__, "--child", source, "heif" if heif else "no-heif"],
                    check=True, capture_output=True, text=True,
                )
                data = json.loads(run.stdout)
                assert data["start"] == (["HEIF"] if heif else []), data
                assert len(set(data["order"])) == len(data["order"]), data
                if data["order"] not in orders:
                    orders.append(data["order"])
                cases[extension] = orders.index(data["order"])
            result["heif" if heif else "no_heif"] = cases
    save_json(FIXTURES / "imageformats_open" / "order.json", {"orders": orders, **result})
    print(len(result["heif"]) + len(result["no_heif"]), "cases,", len(orders), "orders")


if sys.argv[1:2] == ["--child"]:
    child(sys.argv[2], sys.argv[3] == "heif")
else:
    main()
