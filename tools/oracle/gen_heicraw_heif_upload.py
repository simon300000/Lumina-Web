# SPDX-License-Identifier: AGPL-3.0-only
"""What upstream does with HEIC/HEIF uploads: ensure_png_tempfile() and Image.open() on a path.

    tools/oracle/run.sh python tools/oracle/gen_heicraw_heif_upload.py

Reads the files of gen_heicraw_heif.py and gen_heicraw_heif_open.py and does not change them.
"""
import asyncio
import hashlib
import io
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json

deterministic()
import config  # noqa: E402
from api import file_bridge  # noqa: E402
from fastapi import HTTPException, UploadFile  # noqa: E402

OUT = FIXTURES / "heicraw"


def value(item):
    if isinstance(item, bytes):
        return {"bytes": len(item), "sha256": hashlib.sha256(item).hexdigest()}
    return item if isinstance(item, (str, int, float, bool, type(None))) else repr(item)


def upload(name, data):
    """The result, and the suffixes of the temporary files that are left."""
    with tempfile.TemporaryDirectory(dir=DATA) as folder:
        config.TEMP_DIR = folder
        try:
            path = asyncio.run(file_bridge.ensure_png_tempfile(UploadFile(io.BytesIO(data), filename=name)))
            with Image.open(path) as image:
                image.load()
                result = {"format": image.format, "mode": image.mode, "size": list(image.size),
                          "info": {str(k): value(v) for k, v in sorted(image.info.items())},
                          "sha256": array_digest(np.array(image))}
        except HTTPException as exc:
            result = {"status": exc.status_code, "detail": exc.detail}
        except Exception as exc:  # noqa: BLE001 - the error is the result
            result = {"error": type(exc).__name__, "message": str(exc)}
        return {**result, "left": sorted(p.suffix for p in Path(folder).iterdir())}


files = sorted((OUT / "heif").iterdir()) + sorted((OUT / "heif_open").iterdir())
cases = {path.relative_to(OUT).as_posix(): upload(path.name, path.read_bytes()) for path in files}

plain = (OUT / "heif/rgb.heic").read_bytes()
png = io.BytesIO()
Image.fromarray(np.arange(5 * 7 * 4, dtype=np.uint8).reshape(5, 7, 4)).save(png, "PNG")
names = {
    "UPPER.HEIC": plain, "photo.heif": plain, "photo.hif": plain, "no_extension": plain,
    # The content decides the decoder, also when the name says HEIC.
    "png_content.heic": png.getvalue(),
    # A name that is not HEIC is stored unchanged, whatever it contains.
    "heic_content.png": plain,
}
results = {}
for name, data in names.items():
    if name == "heic_content.png":
        with tempfile.TemporaryDirectory(dir=DATA) as folder:
            config.TEMP_DIR = folder
            path = asyncio.run(file_bridge.ensure_png_tempfile(UploadFile(io.BytesIO(data), filename=name)))
            results[name] = {"unchanged": Path(path).read_bytes() == data, "suffix": Path(path).suffix}
    else:
        results[name] = upload(name, data)

save_json(OUT / "heif_upload.json", {
    "generator": "tools/oracle/gen_heicraw_heif_upload.py", "cases": cases, "names": results,
    "png_content": {"bytes": list(png.getvalue())},
})
print(len(cases), len(results))
for name, result in {**cases, **results}.items():
    print(name, {k: v for k, v in result.items() if k != "sha256"})
