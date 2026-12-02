# SPDX-License-Identifier: AGPL-3.0-only
"""How thumbnails, depth images and auxiliary images decide whether pillow-heif 1.9.0 can open a file.

    tools/oracle/run.sh python tools/oracle/gen_heicraw_heif_open.py

Does not change the files and results of gen_heicraw_heif.py. The files are made here: encoded with
pillow-heif, and then changed byte by byte without changing their length.
"""
import io

import numpy as np
import pillow_heif
from PIL import Image

from oracle_common import FIXTURES, array_digest, deterministic, save_json

deterministic()
from api import file_bridge  # noqa: E402,F401 - registers the plugin, like the product

OUT = FIXTURES / "heicraw"
HEIF = OUT / "heif_open"
ALPHA = b"urn:mpeg:hevc:2015:auxid:1"


def encode(image, **kwargs):
    buffer = io.BytesIO()
    image.save(buffer, format="HEIF", quality=80, **kwargs)
    return buffer.getvalue()


def replace(data, old, new, which=0):
    """Replaces one occurrence. -1 is the last one."""
    assert len(old) == len(new), (old, new)
    positions = [i for i in range(len(data)) if data.startswith(old, i)]
    assert positions, old
    at = positions[which]
    return data[:at] + new + data[at + len(old):]


def files():
    y, x = np.mgrid[0:64, 0:96]
    rgba = np.stack([x * 2, y * 3, (x + y) % 256, 255 - x], -1).astype(np.uint8)
    alpha = encode(Image.fromarray(rgba))
    thumbnail = encode(Image.fromarray(rgba[..., :3].copy()), thumbnails=[32])
    other = replace(alpha, ALPHA, b"urn:mpeg:hevc:2015:auxid:7")
    depth = replace(alpha, ALPHA, b"urn:mpeg:hevc:2015:auxid:2")
    return {
        "thumbnail.heic": thumbnail,
        "aux_other_type.heic": other,
        "depth.heic": depth,
        # An item type that libheif does not know, for the thumbnail, auxiliary or depth item (the last one).
        "bad_thumbnail_item_type.heic": replace(thumbnail, b"hvc1", b"zzzz", -1),
        "bad_aux_item_type.heic": replace(other, b"hvc1", b"zzzz", -1),
        "bad_depth_item_type.heic": replace(depth, b"hvc1", b"zzzz", -1),
        # Without the property that holds the type, and with a decoder configuration that does not exist.
        "bad_aux_no_type.heic": replace(alpha, b"auxC", b"zzzz"),
        "bad_aux_no_decoder.heic": replace(other, b"hvcC", b"zzzz", -1),
        "bad_depth_no_decoder.heic": replace(depth, b"hvcC", b"zzzz", -1),
        "bad_thumbnail_no_decoder.heic": replace(thumbnail, b"hvcC", b"zzzz", -1),
        # The reference to the image it belongs to.
        "bad_aux_reference.heic": replace(other, b"auxl", b"zzzz"),
        "bad_thumbnail_reference.heic": replace(thumbnail, b"thmb", b"zzzz"),
    }


def error(exc):
    return {"error": type(exc).__name__, "message": str(exc).split(" at 0x")[0]}


def direct(data):
    """HeifFile() without Pillow, which hides its errors."""
    try:
        file = pillow_heif.HeifFile(io.BytesIO(data), remove_stride=False)
    except Exception as exc:  # noqa: BLE001 - the error is the result
        return error(exc)
    return {"images": len(file), "primary": file.primary_index, "thumbnails": file.info["thumbnails"],
            "depth_images": len(file.info["depth_images"]), "aux": sorted(file.info["aux"])}


def through_pillow(data):
    try:
        image = Image.open(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001
        return error(exc)
    result = {"mode": image.mode, "size": list(image.size), "n_frames": image.n_frames, "frame": image.tell()}
    try:
        image.load()
    except Exception as exc:  # noqa: BLE001
        return {**result, "load": error(exc)}
    array = np.array(image)
    return {**result, "load": {"shape": list(array.shape), "sha256": array_digest(array)}}


HEIF.mkdir(parents=True, exist_ok=True)
cases = {}
for name, data in files().items():
    (HEIF / name).write_bytes(data)
    cases[name] = {"heif_file": direct(data), "pillow": through_pillow(data)}
save_json(OUT / "heif_open.json", {
    "generator": "tools/oracle/gen_heicraw_heif_open.py", "pillow_heif": pillow_heif.__version__,
    "license": "AGPL-3.0-only; all files in heif_open/ are generated", "cases": cases,
})
for name, case in cases.items():
    print(name, case)
