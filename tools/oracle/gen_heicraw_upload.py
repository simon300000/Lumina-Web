# SPDX-License-Identifier: AGPL-3.0-only
"""What upstream's ensure_png_tempfile() does with RAW uploads.

    tools/oracle/run.sh python tools/oracle/gen_heicraw_upload.py

Run gen_heicraw_raw.py and tools/fetch-raw-samples.mjs first. Reads those files and does not change them.
"""
import asyncio
import io
import json
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

from oracle_common import DATA, FIXTURES, LOCAL, array_digest, deterministic, save_json, sha256_file

deterministic()
import config  # noqa: E402
from api import file_bridge  # noqa: E402
from fastapi import HTTPException, UploadFile  # noqa: E402

OUT = FIXTURES / "heicraw"


def upload(name, data):
    """The result, and the suffixes of the temporary files that are left."""
    with tempfile.TemporaryDirectory(dir=DATA) as folder:
        config.TEMP_DIR = folder
        try:
            path = asyncio.run(file_bridge.ensure_png_tempfile(UploadFile(io.BytesIO(data), filename=name)))
            with Image.open(path) as image:
                result = {"format": image.format, "mode": image.mode, "size": list(image.size),
                          "info": sorted(map(str, image.info)), "sha256": array_digest(np.array(image))}
        except HTTPException as exc:
            result = {"status": exc.status_code, "detail": exc.detail}
        except Exception as exc:  # noqa: BLE001 - the error is the result
            result = {"error": type(exc).__name__, "message": str(exc)}
        return {**result, "left": sorted(p.suffix for p in Path(folder).iterdir())}


files = {f"raw/{p.name}": p for p in sorted((OUT / "raw").iterdir())}
generated = {key: upload(path.name, path.read_bytes()) for key, path in files.items()}
plain = (OUT / "raw/bayer_rggb.dng").read_bytes()
# The name decides whether a file is treated as RAW, and the content decides which decoder reads it. These
# only test names. They do not count as samples of the extensions.
names = {
    name: upload(name, plain)
    for name in ("UPPER.DNG", "two.dots.dng", "no_extension", ".dng", "photo.x3f", "photo.raw", "photo.txt")
}
samples = {}
for sample in json.loads((OUT / "raw_samples.json").read_text())["samples"]:
    path = LOCAL / "raw" / sample["file"]
    assert sha256_file(path) == sample["sha256"], path
    samples[sample["file"]] = upload(path.name, path.read_bytes())
save_json(OUT / "raw_upload.json", {
    "generator": "tools/oracle/gen_heicraw_upload.py", "generated": generated, "names": names, "samples": samples,
})
print(len(generated), len(names), len(samples))
