# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of pillow-heif 1.9.0 as a Pillow plugin. All files are generated here.

    tools/oracle/run.sh python tools/oracle/gen_heicraw_heif.py
"""
import asyncio
import hashlib
import io

import numpy as np
import pillow_heif
from PIL import Image, ImageOps

from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz

deterministic()
from api import file_bridge  # noqa: E402 - registers the plugin, like the product
from fastapi import HTTPException, UploadFile  # noqa: E402

OUT = FIXTURES / "heicraw"
HEIF = OUT / "heif"


def pixels(width, height, channels=3, top=255):
    y, x = np.mgrid[0:height, 0:width]
    planes = [
        top * (0.5 + 0.5 * np.sin(x / 9.0)), top * y / max(1, height - 1),
        top * (((x // 8) + (y // 8)) % 2), top * np.clip((x + y) / (width + height) * 1.6 - 0.2, 0, 1),
    ]
    out = np.stack(planes[:channels], -1).round().astype(np.uint16 if top > 255 else np.uint8)
    return out[..., 0] if channels == 1 else out


def save(image, **kwargs):
    buffer = io.BytesIO()
    image.save(buffer, format="HEIF", **kwargs)
    return buffer.getvalue()


def save_raw(mode, size, array, **kwargs):
    heif = pillow_heif.from_bytes(mode=mode, size=size, data=array.tobytes())
    buffer = io.BytesIO()
    heif.save(buffer, **kwargs)
    return buffer.getvalue()


def exif(orientation):
    data = Image.Exif()
    data[274] = orientation
    data[271] = "Lumina"
    return data.tobytes()


def files():
    rgb = Image.fromarray(pixels(96, 64))
    plain = save(rgb, quality=90)
    out = {
        "rgb.heic": plain,
        "rgb_odd_size.heic": save(Image.fromarray(pixels(97, 65)), quality=60),
        "rgb_large.heic": save(Image.fromarray(pixels(640, 400)), quality=70),
        "rgb_lossless_444.heic": save(rgb, quality=-1, chroma=444, matrix_coefficients=0),
        "rgb_422.heic": save(rgb, quality=80, chroma=422),
        "grid.heic": save(Image.fromarray(pixels(300, 200)), quality=70, tile_size=128),
        "rgba.heic": save(Image.fromarray(pixels(96, 64, 4)), quality=90),
        "rgba_premultiplied.heic": save_raw("RGBa", (96, 64), pixels(96, 64, 4), quality=90),
        "gray.heic": save(Image.fromarray(pixels(96, 64, 1)), quality=90),
        "gray_alpha.heic": save(Image.fromarray(pixels(96, 64, 4)).convert("LA"), quality=90),
        "rgb_10bit.heic": save_raw("RGB;16", (96, 64), pixels(96, 64, 3, 65535), quality=90),
        "rgba_10bit.heic": save_raw("RGBA;16", (96, 64), pixels(96, 64, 4, 65535), quality=90),
        "gray_10bit.heic": save_raw("I;16", (96, 64), pixels(96, 64, 1, 65535), quality=90),
        "icc.heic": save(rgb, quality=90, icc_profile=bytes(range(256)) * 2),
        "xmp.heic": save(rgb, quality=90, xmp=b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><a tiff:Orientation="6"/></x:xmpmeta>'),
        "nclx_limited.heic": save(rgb, quality=90, full_range_flag=0, matrix_coefficients=1),
        **{f"orientation_{n}.heic": save(rgb, quality=90, exif=exif(n)) for n in (1, 2, 3, 5, 6, 8)},
    }
    pillow_heif.options.SAVE_HDR_TO_12_BIT = True
    out["rgb_12bit.heic"] = save_raw("RGB;16", (96, 64), pixels(96, 64, 3, 65535), quality=90)
    pillow_heif.options.SAVE_HDR_TO_12_BIT = False
    multi = pillow_heif.from_pillow(Image.fromarray(pixels(40, 30)))
    multi.add_from_pillow(Image.fromarray(pixels(56, 48)[::-1].copy()))
    multi.add_from_pillow(Image.fromarray(pixels(32, 32, 4)))
    buffer = io.BytesIO()
    multi.save(buffer, quality=90, primary_index=1)
    out["multiple_primary_1.heic"] = buffer.getvalue()

    def brand(data, name):
        assert data[4:8] == b"ftyp"
        return data[:8] + name + data[12:]

    avif = io.BytesIO()
    Image.fromarray(pixels(24, 16)).save(avif, format="AVIF", max_threads=1)
    out |= {
        "brand_mif1.heic": brand(plain, b"mif1"),
        "av1_brand_mif1.heic": brand(avif.getvalue(), b"mif1"),
        "av1_brand_msf1.heic": brand(avif.getvalue(), b"msf1"),
        "bad_brand.heic": brand(plain, b"zzzz"),
        "bad_truncated_pixels.heic": plain[:-200],
        "bad_truncated_half.heic": plain[: len(plain) // 2],
        "bad_header_only.heic": plain[:40],
        "bad_empty.heic": b"",
        "bad_garbage.heic": b"\0\0\0\x18ftypheic" + bytes((i * 73 + 41) % 251 for i in range(500)),
        "bad_not_heic.heic": b"not a heic image",
    }
    # Damage the coded pixels, but not the structure.
    start = plain.index(b"mdat") + 60
    out["bad_coded_data.heic"] = plain[:start] + bytes(b ^ 0x5A for b in plain[start : start + 80]) + plain[start + 80 :]
    # Claim a size in `ispe` that is above libheif's and Pillow's limits.
    for name, size in (("bad_claims_30000x30000", 30000), ("bad_claims_100000x100000", 100000)):
        at = plain.index(b"ispe") + 8
        out[f"{name}.heic"] = plain[:at] + size.to_bytes(4, "big") * 2 + plain[at + 8 :]
    return out


def error(exc):
    return {"error": type(exc).__name__, "message": str(exc).replace("\\", "/")}


def value(item):
    if isinstance(item, (bytes, bytearray)):
        return {"bytes": len(item), "sha256": hashlib.sha256(item).hexdigest()}
    if isinstance(item, dict):
        return {str(k): value(v) for k, v in item.items()}
    if isinstance(item, (list, tuple)):
        return [value(v) for v in item]
    return item


arrays = {}


def opened(source, name):
    result = {}
    try:
        image = Image.open(source)
    except Exception as exc:  # noqa: BLE001 - the error is the result
        return {"open": error(exc)}
    result["open"] = {
        "format": image.format, "mode": image.mode, "size": list(image.size), "n_frames": image.n_frames,
        "frame": image.tell(), "info": value(image.info), "orientation_tag": image.getexif().get(274),
    }
    try:
        image.load()
    except Exception as exc:  # noqa: BLE001
        return {**result, "load": error(exc)}
    array = np.array(image)
    arrays[name] = array
    result["load"] = {
        "mode": image.mode, "size": list(image.size), "array": name, "shape": list(array.shape),
        "dtype": str(array.dtype), "sha256": array_digest(array),
    }
    return result


def upload(name, data):
    """ensure_png_tempfile() for this file"""
    async def run():
        path = await file_bridge.ensure_png_tempfile(UploadFile(io.BytesIO(data), filename=name))
        with Image.open(path) as image:
            assert image.format == "PNG"
            return {"mode": image.mode, "size": list(image.size), "sha256": array_digest(np.array(image))}

    try:
        return asyncio.run(run())
    except HTTPException as exc:
        return {"status": exc.status_code, "detail": exc.detail}
    except Exception as exc:  # noqa: BLE001
        return error(exc)


HEIF.mkdir(parents=True, exist_ok=True)
cases = {}
for name, data in files().items():
    (HEIF / name).write_bytes(data)
    from_memory = opened(io.BytesIO(data), name)
    if "error" in from_memory["open"]:
        # The message holds the address of the object.
        from_memory["open"]["message"] = from_memory["open"]["message"].split(" at 0x")[0]
    from_path = opened(str(HEIF / name), name)
    from_path["open"].get("message") and from_path["open"].update(
        message=from_path["open"]["message"].replace(str(HEIF / name), "PATH"))
    cases[name] = {"memory": from_memory, "path_differs": None if from_path == from_memory else from_path,
                   "upload": upload(name, data)}
save_npz(OUT / "heif.npz", **arrays)
info = pillow_heif.libheif_info()
save_json(OUT / "heif.json", {
    "generator": "tools/oracle/gen_heicraw_heif.py", "license": "AGPL-3.0-only; all files in heif/ are generated",
    "pillow_heif": pillow_heif.__version__, "libheif": info["libheif"], "decoders": info["decoders"],
    "cases": cases,
})
print(len(cases), "files,", len(arrays), "arrays")
