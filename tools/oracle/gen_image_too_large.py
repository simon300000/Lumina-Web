# SPDX-License-Identifier: AGPL-3.0-only
"""Images over the pixel limit (HTTP 413) and `trim=true` of machine images.

    ORACLE_DATA=too-large tools/oracle/run.sh python tools/oracle/gen_image_too_large.py

The images only claim their size: a PNG header without the pixels.
"""
import asyncio
import io
import struct
import tempfile
import zlib
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()
import config  # noqa: E402
from api import colorchecker_artifacts, file_bridge  # noqa: E402
from api.errors import to_http_exception  # noqa: E402
from api.routers import system  # noqa: E402
from core.colorchecker_adapter import decode_colorchecker_file  # noqa: E402
from fastapi import HTTPException, UploadFile  # noqa: E402


def png(width, height):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) \
        + chunk(b"IDAT", zlib.compress(b"")) + chunk(b"IEND", b"")


def outcome(work):
    try:
        work()
    except HTTPException as exc:
        return {"status": exc.status_code, "detail": exc.detail}
    except Exception as exc:  # noqa: BLE001 - the error is the result
        http = to_http_exception(exc, "x")
        return {"error": type(exc).__name__, "message": str(exc), "status": http.status_code, "detail": http.detail}
    return {"ok": True}


def upload(data, name):
    return UploadFile(io.BytesIO(data), filename=name)


sizes = {"warning": (10000, 9000), "error": (20000, 10000)}
cases = {}
with tempfile.TemporaryDirectory(dir=DATA) as folder:
    config.TEMP_DIR = folder
    for label, size in sizes.items():
        data = png(*size)
        path = Path(folder) / "a.png"

        def on_file(work):
            path.write_bytes(data)
            return outcome(work)

        entry = SimpleNamespace(
            get_entry=lambda _id: {"purpose": colorchecker_artifacts.COLORCHECKER_FULL_PURPOSE, "is_public": False},
            resolve=lambda _id: (str(path), "a.png"))
        cases[label] = {
            "size": size,
            "upload_to_ndarray": outcome(lambda: asyncio.run(file_bridge.upload_to_ndarray(upload(data, "a.png")))),
            "ensure_png_tempfile": outcome(lambda: asyncio.run(file_bridge.ensure_png_tempfile(upload(data, "a.heic")))),
            "decode_colorchecker_file": on_file(
                lambda: decode_colorchecker_file(str(path), file_name="a.png", mime_type="image/png")),
            "load_colorchecker_full_rgb": on_file(
                lambda: colorchecker_artifacts.load_colorchecker_full_rgb(entry, "a")),
            "prepare_browser_preview": on_file(lambda: system._prepare_browser_preview(str(path))),
        }

# The part of each machine image that trim=true keeps, or null for the original file.
root = system._machine_registry_root()
trim = {}
for path in sorted(p for p in root.rglob("*") if p.suffix in {".png", ".webp"}):
    data = system._trimmed_registry_png(path, 0)
    box = None
    if data is not None:
        with Image.open(path) as source, Image.open(io.BytesIO(data)) as trimmed:
            box = source.convert("RGBA").getchannel("A").getbbox()
            assert trimmed.size == (box[2] - box[0], box[3] - box[1])
    trim[path.relative_to(root).as_posix()] = box
save_json(FIXTURES / "image-too-large" / "cases.json", {"cases": cases, "trim": trim})
print({k: {n: v if isinstance(v, tuple) else v.get("status") for n, v in c.items()} for k, c in cases.items()})
print(len(trim), sum(v is not None for v in trim.values()))
