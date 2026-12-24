# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for utils/bambu_3mf_cover.py (Pillow 13.0.0) from upstream at e31d78c8.

Run: tools/oracle/run.sh python tools/oracle/gen_cover.py
Writes tests/fixtures/cover/: small PNG sources and the expected decoded-pixel hashes of every output.
PNG output is compared on decoded mode, size and pixels, never on compressed bytes.
"""
from __future__ import annotations

import hashlib
import io
import os
import struct
import tempfile
import zlib
from pathlib import Path

import numpy as np
from PIL import Image

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()
OUT = FIXTURES / "cover"
(OUT / "png").mkdir(parents=True, exist_ok=True)
(OUT / "sources").mkdir(parents=True, exist_ok=True)

from utils import bambu_3mf_cover as cover  # noqa: E402


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def noise(seed: int, count: int) -> bytes:
    """xorshift32 bytes; the TypeScript test implements the same generator."""
    x = seed & 0xFFFFFFFF
    out = bytearray(count)
    for index in range(count):
        x ^= (x << 13) & 0xFFFFFFFF
        x ^= x >> 17
        x ^= (x << 5) & 0xFFFFFFFF
        out[index] = x & 255
    return bytes(out)


def gradient(width: int, height: int, bands: int) -> bytes:
    """Smooth content: band b of pixel (x, y)."""
    out = bytearray(width * height * bands)
    index = 0
    for y in range(height):
        for x in range(width):
            for band in range(bands):
                out[index] = (x * (3 + band) + y * (5 + 2 * band) + band * 40) & 255
                index += 1
    return bytes(out)


MODE_BANDS = {"1": 1, "L": 1, "LA": 2, "P": 1, "RGB": 3, "RGBA": 4, "I;16": 2, "CMYK": 4}


def make_image(mode: str, width: int, height: int, kind: str, seed: int, transparency: str = "none") -> Image.Image:
    bands = MODE_BANDS[mode]
    count = width * height * bands
    data = noise(seed, count) if kind == "noise" else gradient(width, height, bands)
    if mode == "1":
        # frombytes("1") expects bit-packed rows, so build "L" (0 or 255) and threshold it.
        data = bytes(255 if b & 1 else 0 for b in data)
        return Image.frombytes("L", (width, height), data).convert("1", dither=Image.Dither.NONE)
    if mode == "RGBA" and kind == "noise":
        data = bytearray(data)
        # make alpha vary: a third fully transparent, a third opaque
        for i in range(3, len(data), 4):
            third = (i // 4) % 3
            data[i] = 0 if third == 0 else 255 if third == 1 else data[i]
        data = bytes(data)
    if mode == "I;16":
        image = Image.frombytes("I;16", (width, height), data)
    else:
        image = Image.frombytes(mode, (width, height), data)
    if mode == "P":
        palette = noise(seed + 1, 768)
        image.putpalette(palette)
        if transparency == "int":
            image.info["transparency"] = seed % 7
        elif transparency == "bytes":
            image.info["transparency"] = bytes(noise(seed + 2, 40))
    return image


def pixel_info(image: Image.Image) -> dict:
    return {"mode": image.mode, "size": list(image.size), "sha256": sha(image.tobytes())}


def bundle_info(bundle) -> dict:
    result = {"isPlaceholder": bundle.is_placeholder, "warning": bundle.warning, "outputs": {}}
    for name in ("thumbnail_3mf", "thumbnail_middle", "thumbnail_small", "plate_main", "plate_no_light"):
        data = getattr(bundle, name)
        with Image.open(io.BytesIO(data)) as image:
            image.verify()
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            result["outputs"][name] = pixel_info(image)
    return result


# ---------------------------------------------------------------- ops-level hashes
ops = {"alphaComposite": [], "resize": []}
# every (value, alpha) pair composited on white: x = value, y = alpha
rgba = bytearray()
for alpha in range(256):
    for value in range(256):
        rgba += bytes((value, (value * 7 + alpha * 3) & 255, 255 - value, alpha))
rgba_image = Image.frombytes("RGBA", (256, 256), bytes(rgba))
white = Image.new("RGBA", (256, 256), (255, 255, 255, 255))
ops["alphaComposite"].append({"name": "value-alpha-grid", "sha256": sha(Image.alpha_composite(white, rgba_image).tobytes())})
# a non-opaque destination too
dest = Image.frombytes("RGBA", (256, 256), noise(99, 256 * 256 * 4))
ops["alphaComposite"].append({"name": "noise-over-noise", "sha256": sha(Image.alpha_composite(dest, rgba_image).tobytes())})

RESIZES = [
    ((1, 1), (240, 180)), ((2, 2), (251, 188)), ((17, 13), (240, 180)), ((240, 180), (240, 180)), ((240, 180), (120, 90)),
    ((1000, 3), (240, 1)), ((3, 1000), (1, 188)), ((1000, 1), (240, 1)), ((1, 1000), (1, 180)), ((1000, 7), (240, 2)),
    ((680, 510), (251, 188)), ((512, 512), (128, 128)), ((513, 511), (128, 128)), ((1200, 900), (680, 510)), ((181, 137), (240, 182)),
    ((64, 48), (680, 510)), ((7, 5), (512, 366)), ((2000, 100), (512, 26)), ((100, 2000), (26, 512)), ((333, 222), (333, 100)),
    ((333, 222), (100, 222)), ((5, 5), (1, 1)), ((1, 5), (7, 5)),
]
for index, ((sw, sh), (dw, dh)) in enumerate(RESIZES):
    for mode in ("RGB", "RGBA"):
        for kind in ("noise", "grad"):
            image = make_image(mode, sw, sh, kind, 1000 + index)
            resized = image.resize((dw, dh), Image.Resampling.LANCZOS)
            ops["resize"].append({
                "mode": mode, "kind": kind, "seed": 1000 + index, "source": [sw, sh], "target": [dw, dh],
                "sha256": sha(resized.tobytes()),
            })

# ---------------------------------------------------------------- PNG decode
png_cases = []


def write_png(path: Path, width, height, depth, color, interlace, raw_rows_by_pass, plte=None, trns=None):
    def chunk(kind, body):
        crc = zlib.crc32(kind + body) & 0xFFFFFFFF
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", crc)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, depth, color, 0, 0, interlace))
    if plte is not None:
        data += chunk(b"PLTE", plte)
    if trns is not None:
        data += chunk(b"tRNS", trns)
    data += chunk(b"IDAT", zlib.compress(raw_rows_by_pass, 6)) + chunk(b"IEND", b"")
    path.write_bytes(data)


def filtered(rows, bpp, seed):
    """Apply a pseudo-random PNG filter per row (rows: list of bytes)."""
    out = bytearray()
    prev = bytes(len(rows[0])) if rows else b""
    selector = noise(seed, len(rows))
    for row, pick in zip(rows, selector):
        f = pick % 5
        line = bytearray(len(row))
        for i, value in enumerate(row):
            a = row[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if f == 0:
                p = 0
            elif f == 1:
                p = a
            elif f == 2:
                p = b
            elif f == 3:
                p = (a + b) >> 1
            else:
                pp = a + b - c
                pa, pb, pc = abs(pp - a), abs(pp - b), abs(pp - c)
                p = a if pa <= pb and pa <= pc else b if pb <= pc else c
            line[i] = (value - p) & 255
        out.append(f)
        out += line
        prev = row
    return bytes(out)


CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
COMBOS = [(0, 1), (0, 2), (0, 4), (0, 8), (0, 16), (2, 8), (2, 16), (3, 1), (3, 2), (3, 4), (3, 8), (4, 8), (4, 16), (6, 8), (6, 16)]
ADAM7 = [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
seed = 5000
for color, depth in COMBOS:
    for interlace in (0, 1):
        for width, height in ((1, 1), (7, 5), (17, 13)):
            seed += 1
            channels = CHANNELS[color]
            bits = channels * depth
            # random samples
            samples = []
            maxv = (1 << depth) - 1
            stream = noise(seed, width * height * channels * 2)
            for i in range(width * height * channels):
                v = (stream[i * 2] << 8 | stream[i * 2 + 1])
                samples.append(v % (maxv + 1))
            if color == 3:
                palette = noise(seed + 7, 3 * (1 << depth))
            passes = ADAM7 if interlace else [(0, 0, 1, 1)]
            body = bytearray()
            for pass_index, (x0, y0, dx, dy) in enumerate(passes):
                pw = -(-(width - x0) // dx)
                ph = -(-(height - y0) // dy)
                if pw <= 0 or ph <= 0:
                    continue
                rows = []
                for row in range(ph):
                    bitstring = []
                    for col in range(pw):
                        base = ((y0 + row * dy) * width + (x0 + col * dx)) * channels
                        for band in range(channels):
                            bitstring.append(samples[base + band])
                    # pack
                    packed = bytearray()
                    if depth == 8:
                        packed = bytearray(bitstring)
                    elif depth == 16:
                        for v in bitstring:
                            packed += struct.pack(">H", v)
                    else:
                        acc, nbits = 0, 0
                        for v in bitstring:
                            acc = (acc << depth) | v
                            nbits += depth
                            if nbits == 8:
                                packed.append(acc)
                                acc, nbits = 0, 0
                        if nbits:
                            packed.append(acc << (8 - nbits))
                    rows.append(bytes(packed))
                body += filtered(rows, max(1, bits // 8), seed + pass_index)
            trns = None
            if color == 3 and seed % 3 == 0:
                trns = bytes([255] * (seed % 5) + [0] + [255] * 2)  # simple palette: becomes an index
            elif color == 3 and seed % 3 == 1:
                trns = noise(seed + 3, 1 + seed % 6)  # per-index alpha bytes
            elif color == 0 and depth != 16:
                trns = struct.pack(">H", 1)
            elif color == 2:
                trns = struct.pack(">HHH", 1, 2, 3)
            name = f"c{color}d{depth}i{interlace}_{width}x{height}"
            path = OUT / "png" / f"{name}.png"
            write_png(path, width, height, depth, color, interlace, bytes(body),
                      plte=palette[: 3 * (1 << depth)] if color == 3 else None, trns=trns)
            with Image.open(path) as image:
                image.load()
                entry = {"file": f"png/{name}.png", **pixel_info(image)}
                entry["transparency"] = (
                    image.info["transparency"].hex() if isinstance(image.info.get("transparency"), bytes)
                    else image.info.get("transparency") if isinstance(image.info.get("transparency"), int) else None
                )
                if image.mode == "P":
                    entry["palette"] = sha(bytes(image.getpalette() or []))
                    entry["paletteLength"] = len(image.getpalette() or [])
            png_cases.append(entry)

# ---------------------------------------------------------------- builder on decoded images
builder = cover.CoverThumbnailBuilder()
SIZES = [(1, 1), (2, 3), (17, 13), (240, 180), (180, 240), (251, 188), (512, 512), (513, 511), (400, 10), (10, 400),
         (3, 1000), (1000, 3), (1, 500), (500, 1), (600, 450), (97, 131), (1500, 1100)]
image_cases = []
seed = 9000
for width, height in SIZES:
    for mode in ("RGB", "RGBA", "L", "LA", "P", "1", "I;16", "CMYK"):
        variants = ["none"]
        if mode == "P":
            variants = ["none", "int", "bytes"]
        for transparency in variants:
            seed += 1
            large = width * height > 200_000
            kind = "grad" if (large or seed % 2) else "noise"
            if large and mode != "RGB":
                continue
            image = make_image(mode, width, height, kind, seed, transparency)
            cover.clear_cover_thumbnail_cache()
            image_cases.append({
                "mode": mode, "size": [width, height], "kind": kind, "seed": seed, "transparency": transparency,
                **bundle_info(builder.build(image)),
            })

# ---------------------------------------------------------------- builder on PNG bytes
bytes_cases = []
seed = 12000
for mode, transparency in (("RGB", "none"), ("RGBA", "none"), ("L", "none"), ("LA", "none"), ("P", "none"), ("P", "int"),
                           ("P", "bytes"), ("1", "none"), ("I;16", "none")):
    for width, height in ((64, 48), (100, 30), (33, 91)):
        seed += 1
        image = make_image(mode, width, height, "noise" if seed % 2 else "grad", seed, transparency)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        data = buffer.getvalue()
        name = f"sources/{mode.replace(';', '_')}_{transparency}_{width}x{height}.png"
        (OUT / name).write_bytes(data)
        with Image.open(io.BytesIO(data)) as reopened:
            reopened.load()
            decoded = pixel_info(reopened)
        bytes_cases.append({"file": name, "decoded": decoded, **bundle_info(builder.build(data))})

# ---------------------------------------------------------------- failures and placeholders
failure_cases = []


def failure(name, source, tmp_files=None):
    cover.clear_cover_thumbnail_cache()
    bundle = builder.build(source)
    entry = {"name": name, "isPlaceholder": bundle.is_placeholder, "warning": bundle.warning}
    if bundle.is_placeholder:
        entry["outputs"] = bundle_info(bundle)["outputs"]
    failure_cases.append(entry)


failure("none", None)
failure("empty-bytes", b"")
failure("garbage-bytes", b"not an image at all")
failure("truncated-png", (OUT / "sources" / "RGB_none_64x48.png").read_bytes()[:200])
failure("bad-crc-png", (lambda d: d[:40] + bytes([d[40] ^ 255]) + d[41:])((OUT / "sources" / "RGB_none_64x48.png").read_bytes()))
failure("int", 5)
failure("float", 1.5)
failure("list", [1, 2])
failure("dict", {})
failure("bool", True)
failure("missing-path", "/nonexistent/dir/cover.png")
with tempfile.TemporaryDirectory() as directory:
    empty = os.path.join(directory, "empty.png")
    open(empty, "wb").close()
    failure("zero-byte-path", empty)
    failure_cases[-1]["warning"]["error_message"] = failure_cases[-1]["warning"]["error_message"].replace(directory, "<DIR>")
    bad = os.path.join(directory, "bad.png")
    open(bad, "wb").write(b"junk" * 10)
    failure("corrupt-path", bad)
    failure_cases[-1]["warning"]["error_message"] = failure_cases[-1]["warning"]["error_message"].replace(directory, "<DIR>")

# ---------------------------------------------------------------- truncation and plate preview
truncate_cases = [{"value": value, "limit": limit, "output": cover._truncate(value, limit)} for value, limit in (
    ("short", 10), ("exact", 5), ("0123456789", 8), ("0123456789", 3), ("0123456789", 2), ("0123456789", 4), ("", 0), ("é中" * 10, 7),
    ("\U0001f600" * 6, 5), ("\U0001f600" * 6, 4), ("x" * 3000, 2048), ("y" * 300, 256),
)]
specs = {
    "thumbnails": [[s.logical_name, s.width, s.height, s.zip_path, s.relationship_type] for s in cover.COVER_THUMBNAIL_SPECS],
    "plates": [[s.logical_name, s.width, s.height, s.zip_path, s.relationship_type] for s in cover.COVER_PLATE_SPECS],
}

plate_cases = []
for name, mode, size, kind, seed in (("rgb-plate", "RGB", (512, 512), "grad", 20001), ("rgba-plate", "RGBA", (300, 200), "noise", 20002),
                                     ("rgba-grad", "RGBA", (130, 90), "grad", 20003), ("tiny", "RGBA", (3, 2), "noise", 20004),
                                     ("l-plate", "L", (50, 70), "noise", 20005), ("p-plate", "P", (60, 40), "grad", 20006)):
    image = make_image(mode, size[0], size[1], kind, seed, "int" if mode == "P" else "none")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    (OUT / "sources" / f"plate_{name}.png").write_bytes(buffer.getvalue())
    small = cover.build_plate_small_preview(buffer.getvalue())
    with Image.open(io.BytesIO(small)) as result:
        result.verify()
    with Image.open(io.BytesIO(small)) as result:
        result.load()
        plate_cases.append({"file": f"sources/plate_{name}.png", **pixel_info(result)})

# ---------------------------------------------------------------- cover from the 2D preview
preview_cases = []
for seed, (width, height, bands, mask, edge) in enumerate((
    (40, 30, 3, "same", 1024), (40, 30, 3, None, 1024), (40, 30, 4, "same", 1024), (40, 30, 3, "wrong", 1024), (1, 1, 3, "same", 1024),
    (300, 200, 3, "same", 128), (200, 300, 3, None, 128), (257, 129, 4, None, 128), (129, 3, 3, "same", 128), (3, 129, 3, "same", 128),
    (333, 100, 3, "same", 100), (100, 333, 3, "same", 100), (40, 30, 3, "same", 0), (1500, 1100, 3, "same", 1024),
), 30001):
    rgb = np.frombuffer(gradient(width, height, bands), dtype=np.uint8).reshape(height, width, bands)
    solid = None if mask is None else np.frombuffer(noise(seed, width * height), dtype=np.uint8).reshape(height, width) % 3 > 0
    if mask == "wrong":
        solid = solid[:, 1:]
    image = cover.build_preview_cover_image(rgb, solid, max_edge=edge)
    preview_cases.append({
        "size": [width, height], "bands": bands, "seed": seed, "mask": mask, "maxEdge": edge,
        "mode": image.mode, "outSize": list(image.size), "sha256": sha(image.tobytes()),
    })
preview_none = [cover.build_preview_cover_image(value) is None for value in (None, np.zeros((0, 4, 3)), np.zeros((4, 4)), np.zeros((4, 4, 2)))]

# ---------------------------------------------------------------- SVG covers (by path)
svg_cases = []
for name in ("common/svg/basic_shapes.svg", "common/svg/gradient.svg", "common/svg/bad_not_svg.svg",
             "rasterpipe/svg_raster/inputs/tall.svg", "rasterpipe/svg_raster/inputs/wide.svg"):
    cover.clear_cover_thumbnail_cache()
    svg_cases.append({"file": name, **bundle_info(builder.build(str(FIXTURES / name)))})

# ---------------------------------------------------------------- plate preview and picking image
RING = [[-20, -20, 1], [20, -20, 1], [20, 20, 1], [-20, 20, 1], [-8, -8, 1], [8, -8, 1], [8, 8, 1], [-8, 8, 1]]
RING_FACES = [[0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]]
SLOPE = [[-30.3, -10.1, 0], [25.7, -3.3, 6], [2.1, 31.9, 3], [0, 0, 9]]
SLOPE_FACES = [[0, 1, 2], [0, 1, 3], [1, 2, 3], [2, 0, 3], [0, 0, 1]]
TURN = [0.6, 0.8, 0.0, -0.8, 0.6, 0.0, 0.0, 0.0, 1.0, 130.25, 121.5, 0.4]
renderer_cases = []
for name, area, meshes in (
    ("empty", [[0, 0], [256, 0], [256, 256], [0, 256]], []),
    ("ring", [[0, 0], [256, 0], [256, 256], [0, 256]], [[RING, RING_FACES, [10, 20, 30], 66051, [1, 0, 0, 0, 1, 0, 0, 0, 1, 128, 128, 0]]]),
    ("occlusion", [[0, 0], [350, 0], [350, 320], [0, 320]], [
        [SLOPE, SLOPE_FACES, [200, 100, 50], 1, TURN], [RING, RING_FACES, [0, 255, 7], 0xFFFFFF, [2, 0, 0, 0, 2, 0, 0, 0, 1, 140, 130, 3]],
        [RING, RING_FACES, [9, 9, 9], 7, [1, 0, 0, 0, 1, 0, 0, 0, 1, 340, 10, 0]]]),
    ("round bed no transform", [[-50, 0], [0, 50], [50, 0], [0, -50]], [[SLOPE, SLOPE_FACES, [1, 2, 3], 5, None]]),
):
    renderer = cover.PlatePreviewRenderer(area)
    for vertices, faces, color, identify_id, transform in meshes:
        renderer.add_mesh(np.array(vertices, dtype=np.float64), np.array(faces, dtype=np.int64), tuple(color), identify_id, transform)
    renderer_cases.append({"name": name, "area": area, "meshes": meshes, "images": [pixel_info(image) for image in renderer.images()]})
with Image.open(io.BytesIO(cover.build_empty_plate_preview())) as image:
    empty_plate = pixel_info(image)
renderer_errors = []
for area in ([[0, 0], [1, 1]], [[0, 0], [5, 0], [9, 0]], [[0, 0], [5, 0], [5, 5, 5]]):
    try:
        cover.PlatePreviewRenderer(area)
        renderer_errors.append({"area": area})
    except ValueError as error:
        renderer_errors.append({"area": area, "message": str(error)})

save_json(OUT / "cover_cases.json", {
    "svg": svg_cases, "preview": preview_cases, "previewNone": preview_none, "renderer": renderer_cases, "rendererErrors": renderer_errors, "emptyPlate": empty_plate,
    "ops": ops, "png": png_cases, "images": image_cases, "bytes": bytes_cases, "failures": failure_cases,
    "truncate": truncate_cases, "specs": specs, "platePreview": plate_cases,
})
write_manifest(OUT, source="Pillow 13.0.0 on upstream utils/bambu_3mf_cover.py @ e31d78c8; sources generated by tools/oracle/gen_cover.py",
               license="generated test data (AGPL-3.0-only repository)")
total = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file())
print("ok", total, "bytes")
