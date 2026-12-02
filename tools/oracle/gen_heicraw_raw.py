# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of rawpy 0.28.0 for the RAW module.

    tools/oracle/run.sh python tools/oracle/gen_heicraw_raw.py [--dump NAME]

Writes small DNG files that this script makes itself to tests/fixtures/heicraw/raw/ and results to
raw.json (these files) and raw_samples_expected.json (the camera files listed in raw_samples.json;
run tools/fetch-raw-samples.mjs first). --dump also keeps the arrays of one file in local-data.
"""
import io
import json
import math
import struct
import sys
import zlib

import numpy as np
import rawpy
from PIL import Image

from oracle_common import FIXTURES, LOCAL, array_digest, deterministic, save_json, sha256_file

deterministic()
from core.colorchecker import image_io, raw_strict  # noqa: E402

OUT = FIXTURES / "heicraw"
RAW = OUT / "raw"


def tiff(entries, data, *, truncate=None, tiles=None):
    """A little-endian DNG with one IFD. `entries` maps tag -> (type, values). `data` is one strip;
    with `tiles` it is ignored, and the file contains these encoded tiles."""
    sizes = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 10: 8, 11: 4, 12: 8}
    codes = {1: "B", 2: "B", 3: "H", 4: "I", 7: "B", 11: "f", 12: "d"}
    tags = dict(entries)
    offsets_tag = 324 if tiles else 273
    tags[offsets_tag] = (4, [0] * (len(tiles) if tiles else 1))
    tags[325 if tiles else 279] = (4, [len(tile) for tile in tiles] if tiles else [len(data)])
    extra_start = 8 + 2 + 12 * len(tags) + 4
    extra, rows = b"", []

    def pack(kind, values):
        if kind in (5, 10):
            return b"".join(struct.pack("<II" if kind == 5 else "<ii", *v) for v in values)
        return struct.pack(f"<{len(values)}{codes[kind]}", *values)

    total_extra = sum(
        (len(v) * sizes[k] + 1) // 2 * 2 for k, v in tags.values() if len(v) * sizes[k] > 4
    )
    if tiles:
        starts = np.cumsum([0] + [len(tile) for tile in tiles[:-1]]).tolist()
        tags[324] = (4, [extra_start + total_extra + start for start in starts])
        data = b"".join(tiles)
    else:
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


def scene(height, width, low=600, high=16383):
    """Smooth colours, sharp edges, fine texture and clipped blocks, as three planes."""
    y, x = np.mgrid[0:height, 0:width]
    base = low + (high - low) * 0.6 * (0.5 + 0.5 * np.sin(x / 6.1) * np.cos(y / 4.7)) + 41 * ((x * 5 + y * 11) % 23)
    planes = [base * k for k in (1.0, 0.75, 0.5)]
    planes[1] = np.where((x + y) % 31 < 3, high, planes[1])
    planes[2] = np.where((x // 8 + y // 8) % 5 == 0, low, planes[2])
    planes[0] = np.where((x // 13 + y // 9) % 6 == 0, high, planes[0])
    return [np.clip(plane, 0, high) for plane in planes]


def make(pixels, tags=(), *, bits=16, sample_format=1, compression=1, photometric=32803, tiles=None, data=None):
    """A DNG like the ones of dng(), where `tags` replaces any of them (None removes one)."""
    height, width = pixels.shape[:2]
    samples = pixels.shape[2] if pixels.ndim == 3 else 1
    matrix = [8000, -2500, -700, -4200, 12100, 2300, -600, 1400, 6100]
    entries = {
        254: (4, [0]), 256: (4, [width]), 257: (4, [height]), 258: (3, [bits] * samples),
        259: (3, [compression]), 262: (3, [photometric]), 271: text("Lumina"), 272: text("Synthetic"),
        274: (3, [1]), 277: (3, [samples]), 278: (4, [height]), 284: (3, [1]), 339: (3, [sample_format] * samples),
        50706: (1, [1, 4, 0, 0]), 50707: (1, [1, 1, 0, 0]), 50708: text("Lumina Synthetic"),
        50717: (4, [15000] * samples), 50721: (10, [(v, 10000) for v in matrix]),
        50728: (5, [(4800, 10000), (10000, 10000), (6300, 10000)]), 50778: (3, [21]),
    }
    if photometric == 32803:
        entries |= {33421: (3, [2, 2]), 33422: (1, [0, 1, 1, 2]), 50710: (1, [0, 1, 2]), 50711: (3, [1]),
                    50713: (3, [1, 1]), 50714: (5, [(512, 1)])}
    entries |= dict(tags)
    entries = {tag: value for tag, value in entries.items() if value is not None}
    return tiff(entries, pixels.tobytes() if data is None else data, tiles=tiles)


def mosaic(height, width, cfa, *, size=(2, 2), planes=None):
    planes = scene(height, width) if planes is None else planes
    y, x = np.mgrid[0:height, 0:width]
    index = np.array(cfa).reshape(size)[y % size[0], x % size[1]]
    return np.choose(index, [*planes, planes[0] * 0.3 + planes[1] * 0.6][:4]).astype("<u2")


def polynomials(coefficients):
    """OpcodeList2 with one MapPolynomial per plane."""
    out = struct.pack(">I", len(coefficients))
    for plane, values in enumerate(coefficients):
        body = struct.pack(">9I", 0, 0, 0xFFFF, 0xFFFF, plane, 1, 1, 1, len(values) - 1)
        out += struct.pack(">4I", 8, 0x01030000, 0, len(body) + 8 * len(values))
        out += body + struct.pack(f">{len(values)}d", *values)
    return 51009, (7, list(out))


def sensitive_coefficient(index, degree):
    """A coefficient for which the next smaller double of pow(index / 255, degree) gives another result."""
    power = math.pow(index / 255.0, degree)
    for target in range(20000, 60000):
        middle = target / 65535 / power
        for value in (math.nextafter(middle, 0), middle, math.nextafter(middle, math.inf)):
            if int(value * power * 65535) != int(value * math.nextafter(power, 0) * 65535):
                return value
    raise ValueError((index, degree))


def lossy(coefficients=None, quality=100, rgb=None, subsampling=0):
    if rgb is None:
        ramp = np.broadcast_to(np.arange(256, dtype=np.uint8), (48, 256))
        rgb = np.stack([ramp, ramp, ramp], axis=-1).copy()
        rgb[24:, :, 1] //= 2
        rgb[36:, :, 2] = 255 - rgb[36:, :, 2]
    buffer = io.BytesIO()
    Image.fromarray(rgb).save(buffer, "JPEG", quality=quality, subsampling=subsampling)
    tags = {50717: None, 50713: None}
    if coefficients:
        tags |= dict([polynomials(coefficients)])
    return make(rgb, tags, bits=8, compression=34892, photometric=34892, data=buffer.getvalue())


def dct_tile(gray):
    """A JPEG with 16-bit quantisation values and the SOF1 marker, which LibRaw decodes itself."""
    buffer = io.BytesIO()
    Image.fromarray(gray).save(buffer, "JPEG", quality=80)
    data, out, at = buffer.getvalue(), b"\xff\xd8", 2
    while True:
        marker, length = data[at + 1], struct.unpack(">H", data[at + 2:at + 4])[0]
        segment = data[at + 4:at + 2 + length]
        if marker == 0xDA:
            return out + data[at:]
        if marker == 0xDB:
            assert segment[0] == 0 and len(segment) == 65
            segment = b"\x10" + struct.pack(">64H", *(v * 40 for v in segment[1:]))
        if marker != 0xE0:
            out += bytes([0xFF, 0xC1 if marker == 0xC0 else marker]) + struct.pack(">H", len(segment) + 2) + segment
        at += 2 + length


def more_synthetic():
    """One small file for each path of LibRaw that the files above and the camera files do not use."""
    height, width = 66, 90
    planes = scene(height, width)
    bayer = mosaic(height, width, (0, 1, 1, 2))

    def rational(*values):
        return 10, [(round(v * 10000), 10000) for v in values]

    def neutral(*values):
        return 5, [(round(v * 1000000), 1000000) for v in values]

    out = {}
    for name, cfa in {"grbg": (1, 0, 2, 1), "bggr": (2, 1, 1, 0), "gbrg": (1, 2, 0, 1), "rggb": (0, 1, 1, 2)}.items():
        out[f"cfa_{name}.dng"] = make(mosaic(height, width, cfa), {33422: (1, list(cfa))})
    out["cfa_not_bayer.dng"] = make(mosaic(height, width, (0, 0, 1, 2)), {33422: (1, [0, 0, 1, 2])})
    four = {
        33422: (1, [0, 1, 2, 3]), 50710: (1, [0, 1, 2, 3]), 50728: neutral(0.5, 1, 0.6, 0.9),
        50721: rational(0.8, -0.25, -0.07, -0.42, 1.21, 0.23, -0.06, 0.14, 0.61, 0.1, 0.5, 0.4),
    }
    out["cfa_four_colours.dng"] = make(mosaic(height, width, (0, 1, 2, 3)), four)
    xtrans = [1, 2, 1, 1, 0, 1, 0, 1, 0, 2, 1, 2, 1, 2, 1, 1, 0, 1, 1, 0, 1, 1, 2, 1, 2, 1, 2, 0, 1, 0, 1, 0, 1, 1, 2, 1]
    tags = {33421: (3, [6, 6]), 33422: (1, xtrans)}
    out["bad_xtrans_below_512.dng"] = make(mosaic(102, 120, xtrans, size=(6, 6)), tags)
    out["cfa_xtrans.dng"] = make(
        (mosaic(514, 520, xtrans, size=(6, 6)) // 64).astype(np.uint8),
        tags | {50717: (4, [240]), 50714: (5, [(8, 1)])}, bits=8)
    out["cfa_rotated.dng"] = make(bayer, {50711: (3, [2])})
    out["size_smallest.dng"] = make(bayer[:22, :22].copy())
    out["size_odd.dng"] = make(bayer[:35, :47].copy())
    for name, (h, v) in {"0.5": (1, 2), "2": (2, 1), "0.7": (7, 10), "1.37": (137, 100), "9.9": (99, 10), "0.1001": (1001, 10000)}.items():
        out[f"aspect_{name}.dng"] = make(bayer, {50718: (5, [(h, 1), (v, 1)])})
    out["aspect_1.5_rotated.dng"] = make(bayer, {50718: (5, [(3, 1), (2, 1)]), 274: (3, [6])})

    out["black_4x3.dng"] = make(bayer, {50713: (3, [4, 3]), 50714: (5, [(5000 + 97 * i, 10) for i in range(12)])})
    out["black_deltas.dng"] = make(bayer, {
        50713: (3, [2, 2]), 50714: (5, [(5005, 10), (511, 1), (5207, 10), (499, 1)]),
        50715: rational(*(i % 7 for i in range(width))), 50716: rational(*(-(i % 5) for i in range(height)))})
    out["black_negative.dng"] = make(bayer, {50714: rational(-300)})
    out["black_above_data.dng"] = make(bayer, {50714: (5, [(14999, 1)])})
    out["black_above_white.dng"] = make(bayer, {50714: (5, [(16000, 1)])})
    out["active_area_masked.dng"] = make(bayer, {50829: (4, [4, 8, 62, 84]), 50830: (4, [0, 0, 66, 8])})
    table = [min(65535, round(i * i / 3.97 + 200)) for i in range(256)]
    out["linearization_8bit.dng"] = make(
        (bayer // 64).astype(np.uint8), {50712: (3, table), 50717: (4, [60000]), 50714: (5, [(200, 1)])}, bits=8)
    out["linearization_short.dng"] = make(bayer, {50712: (3, [i * 13 % 60000 for i in range(5000)]), 50717: (4, [60000])})
    steps = (bayer >> 2 & 0xFFF).reshape(-1, 2)
    packed = np.stack([steps[:, 0] >> 4, (steps[:, 0] & 15) << 4 | steps[:, 1] >> 8, steps[:, 1] & 255], 1)
    out["packed_12bit.dng"] = make(bayer, bits=12, data=packed.astype(np.uint8).tobytes())

    out["white_65535.dng"] = make((bayer.astype("<u4") * 4).clip(0, 65535).astype("<u2"), {50717: (4, [65535])})
    out["exposure_all_clipped.dng"] = make(np.full_like(bayer, 16383))
    out["exposure_all_zero.dng"] = make(np.zeros_like(bayer))
    out["exposure_dark.dng"] = make((bayer // 64 + 500).astype("<u2"))
    out["exposure_above_adjust.dng"] = make(np.minimum(bayer, 13500))
    out["exposure_noise.dng"] = make(np.random.default_rng(20261202).integers(0, 16384, (height, width)).astype("<u2"))
    for name, values in {"red": (0.004, 1, 0.9), "blue": (1, 0.8, 0.0007), "tiny": (0.00011, 0.00012, 0.00013), "zero": (0.5, 0, 0.6)}.items():
        out[f"wb_{name}.dng"] = make(bayer, {50728: neutral(*values)})
    out["wb_missing.dng"] = make(bayer, {50728: None})
    out["wb_xy.dng"] = make(bayer, {50728: None, 50729: (5, [(3127, 10000), (3290, 10000)])})
    for name, values in {
        "identity": (1, 0, 0, 0, 1, 0, 0, 0, 1), "negative": (0.3, 0.9, -0.8, -1.2, 0.4, 1.1, 0.7, -0.9, 0.5),
        "singular": (0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.2, 0.2, 0.2), "zero": (0,) * 9, "large": (90, -70, 5, 3, 80, -60, -50, 7, 99),
    }.items():
        out[f"matrix_{name}.dng"] = make(bayer, {50721: rational(*values)})
    out["matrix_missing.dng"] = make(bayer, {50721: None})
    out["matrix_nan.dng"] = make(bayer, {50721: (11, [0.8, math.nan, -0.07, -0.42, math.inf, 0.23, -0.06, 0.14, 0.61])})
    cameras = {
        50721: rational(0.8, -0.25, -0.07, -0.42, 1.21, 0.23, -0.06, 0.14, 0.61), 50723: rational(1.01, 0.02, 0, 0, 0.98, 0.01, 0, -0.03, 1.1),
        50727: (5, [(11, 10), (1, 1), (9, 10)]),
    }
    out["matrix_calibration.dng"] = make(bayer, cameras)

    rgb = np.stack(planes, -1).astype("<u2")
    out["linear_rgb_black.dng"] = make(rgb, {50714: (5, [(100, 1), (2005, 10), (300, 1)])}, photometric=34892)
    out["linear_four.dng"] = make(
        np.dstack([rgb, rgb[..., 1] // 2]), {50721: four[50721], 50728: four[50728]}, photometric=34892)
    out["linear_aspect.dng"] = make(rgb, {50718: (5, [(4, 1), (3, 1)])}, photometric=34892)
    out["monochrome_aspect.dng"] = make(bayer, {50718: (5, [(3, 1), (4, 1)]), 50721: None, 50728: None, 50714: (5, [(512, 1)])}, photometric=34892)

    real = (bayer / 16383.0).astype("<f4")
    for bits in (16, 32):
        out[f"float_{bits}.dng"] = make(real.astype(f"<f{bits // 8}"), {50717: (4, [1]), 50714: (5, [(0, 1)])}, bits=bits, sample_format=3)
    raw24 = real.view(np.uint32)
    exponent = (raw24 >> 23).astype(np.int64) - 127 + 63
    bits24 = np.where(raw24 == 0, 0, (raw24 >> 31 << 23) | (exponent.clip(0, 127).astype(np.uint32) << 16) | (raw24 >> 7 & 0xFFFF))
    out["float_24.dng"] = make(
        bayer, {50717: (4, [1]), 50714: (5, [(0, 1)])}, bits=24, sample_format=3,
        data=bits24.astype("<u4").view(np.uint8).reshape(height, width, 4)[..., :3].tobytes())
    scaled = (bayer * 1.7).astype("<f4")
    out["float_scaled.dng"] = make(scaled, {50717: (4, [20000])}, bits=32, sample_format=3)
    out["float_large.dng"] = make(scaled * 1000, {50717: (4, [20000000]), 50714: (5, [(512000, 1)])}, bits=32, sample_format=3)
    special = scaled.copy()
    special[5:9, 5:40] = np.nan
    special[20:24, 10:50] = -1234.5
    out["float_nan_negative.dng"] = make(special, {50717: (4, [20000])}, bits=32, sample_format=3)
    special[40, 40:50] = np.inf
    out["float_infinite.dng"] = make(special, {50717: (4, [20000])}, bits=32, sample_format=3)
    out["float_rgb.dng"] = make(
        (rgb / 16383).astype("<f4"), {50717: (4, [1] * 3)}, bits=32, sample_format=3, photometric=34892)
    # The floating-point predictor: the bytes of each row, grouped by significance, as differences.
    grouped = real.astype(">f4").view(np.uint8).reshape(height, width, 4).transpose(0, 2, 1).reshape(height, -1)
    deltas = np.diff(grouped, axis=1, prepend=np.uint8(0))
    tiled = {322: (4, [width]), 323: (4, [33]), 278: None, 317: (3, [3]), 50717: (4, [1]), 50714: (5, [(0, 1)])}
    out["float_deflate.dng"] = make(real, tiled, bits=32, sample_format=3, compression=8,
                                    tiles=[zlib.compress(deltas[top:top + 33].tobytes()) for top in (0, 33)])
    out["bad_deflate_integer.dng"] = make(bayer, {317: (3, [1])}, compression=8, data=zlib.compress(bayer.tobytes()))

    out["lossy_srgb.dng"] = lossy()
    out["lossy_polynomial.dng"] = lossy([[0.0, 0.05, 0.2, 0.3, 0.45]] * 3, 90)
    out["lossy_degree_8.dng"] = lossy([[0.001, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.2]] * 3, 75)
    out["lossy_negative.dng"] = lossy([[-0.2, 1.2], [-0.05, 0.6, 0.45], [-3, 2, 2]])
    out["lossy_above_one.dng"] = lossy([[0.1, 1.3], [0, 40000], [0, 0, 90000]])
    out["lossy_pow.dng"] = lossy([[0, 0, 0, 0, sensitive_coefficient(i, 4)] for i in (144, 72, 36)])
    # The wheel uses the SIMD code of libjpeg-turbo, including for smaller colour planes of any size.
    colours = (np.stack(scene(75, 109), -1) / 64).astype(np.uint8)
    for name, subsampling in {"444": 0, "422": 1, "420": 2}.items():
        out[f"lossy_{name}.dng"] = lossy(None, 85, colours, subsampling)
    y, x = np.mgrid[0:16, 0:192]
    gray = (128 + 100 * np.sin(x / 9.0) * np.cos(y / 6.0) + 20 * ((x // 5 + y // 3) % 2)).clip(0, 255).astype(np.uint8)
    dct = {322: (4, [96]), 323: (4, [32]), 278: None, 50717: (4, [65535])}
    out["lossless_dct.dng"] = make(
        np.zeros((64, 96), "<u2"), dct, compression=7, tiles=[dct_tile(gray), dct_tile(255 - gray)])
    return out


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


def repeated(data):
    """Two postprocess() calls on one file that is open. Lumina opens the file again for each call."""
    with rawpy.imread(io.BytesIO(data)) as raw:
        return [describe(raw.postprocess(use_camera_wb=True, output_bps=8)) for _ in range(2)]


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
for name, data in (synthetic() | more_synthetic()).items():
    (RAW / name).write_bytes(data)
    results[name] = case(data)
save_json(OUT / "raw.json", {
    "generator": "tools/oracle/gen_heicraw_raw.py", "license": "AGPL-3.0-only; all files in raw/ are generated",
    "rawpy": rawpy.__version__, "libraw": list(rawpy.libraw_version), "flags": rawpy.flags, "cases": results,
    "repeated": {name: repeated((RAW / name).read_bytes()) for name in ("bayer_gbrg_large.dng", "cfa_xtrans.dng")},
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
