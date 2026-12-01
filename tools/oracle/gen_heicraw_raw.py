# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of rawpy 0.28.0 for the RAW module.

    tools/oracle/run.sh python tools/oracle/gen_heicraw_raw.py [--dump NAME]

Writes small DNG files that this script makes itself to tests/fixtures/heicraw/raw/ and results to
raw.json (these files) and raw_samples_expected.json (the camera files listed in raw_samples.json;
run tools/fetch-raw-samples.mjs first). --dump also keeps the arrays of one file in local-data.
"""
import io
import json
import struct
import sys

import numpy as np
import rawpy

from oracle_common import FIXTURES, LOCAL, array_digest, deterministic, save_json, sha256_file

deterministic()
from core.colorchecker import image_io, raw_strict  # noqa: E402

OUT = FIXTURES / "heicraw"
RAW = OUT / "raw"


def tiff(entries, data, *, truncate=None):
    """A little-endian DNG with one IFD. `entries` maps tag -> (type, values)."""
    sizes = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 10: 8}
    codes = {1: "B", 2: "B", 3: "H", 4: "I"}
    tags = dict(entries)
    tags[273] = (4, [0])
    tags[279] = (4, [len(data)])
    extra_start = 8 + 2 + 12 * len(tags) + 4
    extra, rows = b"", []

    def pack(kind, values):
        if kind in (5, 10):
            return b"".join(struct.pack("<II" if kind == 5 else "<ii", *v) for v in values)
        return struct.pack(f"<{len(values)}{codes[kind]}", *values)

    total_extra = sum(
        (len(v) * sizes[k] + 1) // 2 * 2 for k, v in tags.values() if len(v) * sizes[k] > 4
    )
    tags[273] = (4, [extra_start + total_extra])
    for tag in sorted(tags):
        kind, values = tags[tag]
        raw = pack(kind, values)
        if len(raw) > 4:
            rows.append(struct.pack("<HHII", tag, kind, len(values), extra_start + len(extra)))
            extra += raw + b"\0" * (len(raw) % 2)
        else:
            rows.append(struct.pack("<HHI", tag, kind, len(values)) + raw.ljust(4, b"\0"))
    blob = b"II*\0" + struct.pack("<I", 8) + struct.pack("<H", len(rows)) + b"".join(rows)
    blob += struct.pack("<I", 0) + extra + data
    return blob if truncate is None else blob[:truncate]


def text(value):
    return 2, list(value.encode() + b"\0")


def dng(width, height, *, cfa=(0, 1, 1, 2), samples=1, black=(512,), white=15000, orientation=1, pixels=None):
    y, x = np.mgrid[0:height, 0:width]
    if pixels is None:
        base = 600 + 9000 * (0.5 + 0.5 * np.sin(x / 7.3) * np.cos(y / 5.1)) + 37 * ((x * 7 + y * 13) % 29)
        planes = [base * k for k in (1.0, 0.7, 0.45)]
        if samples == 3:
            pixels = np.stack(planes, axis=-1)
        elif cfa:
            index = np.array(cfa).reshape(2, 2)[y % 2, x % 2]
            pixels = np.choose(index, planes)
        else:
            pixels = base
        pixels = np.where((x // 9 + y // 11) % 7 == 0, 16383, np.clip(pixels, 0, 16383))  if samples == 1 else np.clip(pixels, 0, 16383)
    data = pixels.astype("<u2").tobytes()
    entries = {
        254: (4, [0]), 256: (4, [width]), 257: (4, [height]), 258: (3, [16] * samples),
        259: (3, [1]), 262: (3, [32803 if cfa and samples == 1 else 34892]),
        271: text("Lumina"), 272: text("Synthetic"), 274: (3, [orientation]), 277: (3, [samples]),
        278: (4, [height]), 284: (3, [1]), 50706: (1, [1, 4, 0, 0]), 50707: (1, [1, 1, 0, 0]),
        50708: text("Lumina Synthetic"), 50717: (4, [white] * samples),
    }
    if cfa and samples == 1:
        entries |= {33421: (3, [2, 2]), 33422: (1, list(cfa)), 50710: (1, [0, 1, 2]), 50711: (3, [1])}
    if samples == 1:
        dim = [2, 2] if len(black) == 4 else [1, 1]
        entries |= {50713: (3, dim), 50714: (5, [(v, 1) for v in black])}
    if cfa or samples == 3:
        matrix = [8000, -2500, -700, -4200, 12100, 2300, -600, 1400, 6100]
        entries |= {
            50721: (10, [(v, 10000) for v in matrix]),
            50728: (5, [(4800, 10000), (10000, 10000), (6300, 10000)]), 50778: (3, [21]),
        }
    return tiff(entries, data)


def synthetic():
    plain = dng(94, 70)
    huge = dng(64, 64)
    # A header that claims far more pixels than the file has, and more than LibRaw allows.
    def resized(width, height):
        small = dng(64, 64)
        return small.replace(
            struct.pack("<HHII", 256, 4, 1, 64) + struct.pack("<HHII", 257, 4, 1, 64),
            struct.pack("<HHII", 256, 4, 1, width) + struct.pack("<HHII", 257, 4, 1, height))
    assert resized(1, 1) != huge
    return {
        "bayer_rggb.dng": plain,
        "bayer_gbrg_large.dng": dng(700, 530, cfa=(1, 2, 0, 1)),
        "bayer_black_per_channel.dng": dng(80, 66, black=(500, 520, 540, 510)),
        **{f"orientation_{n}.dng": dng(94, 70, orientation=n) for n in (2, 3, 5, 6, 8)},
        "linear_rgb.dng": dng(60, 44, samples=3),
        "monochrome.dng": dng(60, 44, cfa=None),
        "bad_truncated.dng": plain[: len(plain) // 2],
        "bad_header_only.dng": plain[:120],
        "bad_empty.dng": b"",
        "bad_garbage.dng": bytes((i * 73 + 41) % 251 for i in range(4096)),
        "bad_png.dng": (FIXTURES / "common/images").joinpath("rgb.png").read_bytes()
        if (FIXTURES / "common/images/rgb.png").exists() else b"\x89PNG\r\n\x1a\n" + b"\0" * 64,
        "bad_claims_30000x30000.dng": resized(30000, 30000),
        "bad_claims_60000x60000.dng": resized(60000, 60000),
    }


def attempt(function):
    try:
        return function()
    except Exception as exc:  # noqa: BLE001 - the error is the result
        return {"error": type(exc).__name__, "message": str(exc)}


def describe(array):
    return {"shape": list(array.shape), "dtype": str(array.dtype), "sha256": array_digest(array)}


def case(data, dump=None):
    arrays = {}

    def keep(name, array):
        arrays[name] = array
        return describe(array)

    def preview():
        with rawpy.imread(io.BytesIO(data)) as raw:
            return keep("preview", raw.postprocess(use_camera_wb=True, output_bps=8))

    def colorchecker():
        # image_io._postprocess_raw_image() before its sharpening
        with rawpy.imread(io.BytesIO(data)) as raw:
            return keep("colorchecker", raw.postprocess(
                use_camera_wb=True, use_auto_wb=False, no_auto_bright=True, output_bps=8,
                output_color=rawpy.ColorSpace.sRGB, demosaic_algorithm=rawpy.DemosaicAlgorithm.AHD))

    def strict_rgb16():
        with rawpy.imread(io.BytesIO(data)) as raw:
            return keep("strict_rgb16", raw.postprocess(
                use_camera_wb=False, use_auto_wb=False, user_wb=[1.0, 1.0, 1.0, 1.0], no_auto_bright=True,
                bright=1.0, gamma=(1.0, 1.0), output_bps=16, output_color=rawpy.ColorSpace.raw,
                demosaic_algorithm=rawpy.DemosaicAlgorithm.AHD, no_auto_scale=True))

    def strict():
        result = raw_strict.decode_strict_raw_bytes(data, file_name="名字.dng")
        return {
            "linear_rgb": keep("strict_linear", result.linear_rgb),
            "preview_bgr": keep("strict_preview", result.preview_bgr),
            "metadata": result.metadata,
        }

    def image_io_error():
        describe(image_io.decode_raw_image_bytes(data))
        return None

    out = {
        "preview": attempt(preview), "colorchecker": attempt(colorchecker),
        "strict_rgb16": attempt(strict_rgb16), "strict": attempt(strict),
        "image_io_error": attempt(image_io_error),
    }
    if dump:
        folder = LOCAL / "raw_dump"
        folder.mkdir(parents=True, exist_ok=True)
        for name, array in arrays.items():
            np.save(folder / f"{dump}.{name}.npy", array)
    return out


dump = sys.argv[sys.argv.index("--dump") + 1] if "--dump" in sys.argv else None
RAW.mkdir(parents=True, exist_ok=True)
if dump:
    path = next(p for p in (LOCAL / "raw" / dump, RAW / dump) if p.exists())
    case(path.read_bytes(), dump)
    raise SystemExit
results = {}
for name, data in synthetic().items():
    (RAW / name).write_bytes(data)
    results[name] = case(data)
save_json(OUT / "raw.json", {
    "generator": "tools/oracle/gen_heicraw_raw.py", "license": "AGPL-3.0-only; all files in raw/ are generated",
    "rawpy": rawpy.__version__, "libraw": list(rawpy.libraw_version), "flags": rawpy.flags, "cases": results,
})
samples = json.loads((OUT / "raw_samples.json").read_text())["samples"]
expected = {}
for sample in samples:
    path = LOCAL / "raw" / sample["file"]
    assert sha256_file(path) == sample["sha256"], path
    data = path.read_bytes()
    expected[sample["file"]] = case(data)
    # A damaged file of each format: the second half is missing.
    expected[sample["file"]]["truncated"] = case(data[: len(data) // 2])
    print(sample["file"], expected[sample["file"]]["strict_rgb16"], flush=True)
save_json(OUT / "raw_samples_expected.json", expected)
