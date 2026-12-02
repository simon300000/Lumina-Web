# SPDX-License-Identifier: AGPL-3.0-only
"""References for core/edit_projection.py, core/color_replay_scope.py and core/preview_analysis_cache.py.

All inputs are made from the formulas below. cases.json refers to arrays in arrays.npz by key.
"""
from __future__ import annotations

import base64
import hashlib
import zlib

import numpy as np

from core.color_replay_scope import capture_color_scope, decode_color_scope
from core.edit_projection import MAX_EDIT_PROJECTION_PIXELS, EditProjectionGrid
from core.preview_analysis_cache import REQUIRED_PREVIEW_ANALYSIS_REUSE, preview_analysis_reuse_is_required
from oracle_common import FIXTURES, save_json, save_npz, write_manifest

OUT = FIXTURES / "converter-projection"
arrays: dict[str, np.ndarray] = {}
by_content: dict[tuple, str] = {}


def ref(value):
    """Store an array once and return its key."""
    if value is None:
        return None
    a = np.ascontiguousarray(value)
    # ascontiguousarray turns a 0-d array into a 1-d one; no case uses 0-d arrays.
    content = (a.dtype.str, value.shape, hashlib.sha256(a.tobytes()).hexdigest())
    if content not in by_content:
        key = f"a{len(arrays)}"
        by_content[content] = key
        arrays[key] = a.reshape(value.shape)
    return by_content[content]


def outcome(call):
    try:
        return {"ok": call()}
    except Exception as exc:  # noqa: BLE001
        return {"error": type(exc).__name__, "message": str(exc)}


def values(shape, dtype, seed=0):
    """A formula that gives every dtype negative numbers, repeats and its largest and smallest values."""
    n = int(np.prod(shape))
    i = np.arange(n, dtype=np.int64)
    dtype = np.dtype(dtype)
    if dtype == np.bool_:
        return ((i * 7 + seed) % 3 == 0).reshape(shape)
    info = np.iinfo(dtype)
    low = max(int(info.min), -5)
    out = ((i * 13 + seed * 5) % 11 + low).astype(dtype)
    if n > 3:
        out[1], out[n - 1] = info.max, info.min
    return out.reshape(shape)


def disk(shape, seed=0):
    h, w = shape
    y, x = np.mgrid[0:h, 0:w]
    return (y * 3 + x * 5 + seed) % 7 != 0


INT_TYPES = ["int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64"]
GRIDS = [
    ((4, 5), (4, 5)), ((4, 5), (8, 10)), ((4, 5), (2, 3)), ((4, 5), (7, 3)), ((1, 1), (3, 4)),
    ((3, 4), (1, 1)), ((1, 7), (5, 2)), ((9, 1), (4, 6)), ((10, 10), (3, 3)), ((3, 3), (10, 11)),
]

cases: dict[str, list] = {name: [] for name in (
    "grid", "axis", "project", "mask", "sample", "change", "replay", "materials", "capture", "decode", "reuse")}

# ---- grid validation ----
for source, target, limit in [
    ((4, 5), (2, 3), None), ((4,), (2, 3), None), ((4, 5, 1), (2, 3), None), ((), (2, 3), None),
    ((4, 5), (2,), None), ((0, 5), (2, 3), None), ((4, -1), (2, 3), None), ((4, 5), (0, 3), None),
    ((4, 5), (2, -3), None), ((0, 5), (0, 3), 0), ((4, 5), (2, 3), 0), ((4, 5), (2, 3), -1),
    ((4, 5), (2, 3), 6), ((4, 5), (2, 3), 5), ((4, 5), (8000, 8000), None), ((4, 5), (8000, 8001), None),
    ((100000, 100000), (8000, 8000), None), ((4, 5), (1, 64_000_000), None), ((4, 5), (1, 64_000_001), None),
    ((4, 5), (100000, 100000), 10**10), ((4, 5), (3_000_000_000, 3_000_000_000), 2**53 - 1),
]:
    def make():
        grid = EditProjectionGrid(source, target) if limit is None else EditProjectionGrid(source, target, limit)
        return [list(grid.source_shape), list(grid.target_shape), grid.max_target_pixels]
    cases["grid"].append({"source": list(source), "target": list(target), "limit": limit, "result": outcome(make)})

# Every pair of small sizes, and large sizes where the float64 quotient is near a whole number.
for source in range(1, 41):
    for target in range(1, 41):
        cases["axis"].append([source, target, EditProjectionGrid._axis_indices(source, target).tolist()])
axis_large = []
for source, target in [(8000, 7999), (7999, 8000), (8000, 3), (3, 8000), (64000, 12345), (12345, 64000),
                       (100000, 99999), (6400, 9600), (9600, 6400), (2**31 + 11, 1000), (2**40 + 1, 777)]:
    indices = EditProjectionGrid._axis_indices(source, target)
    axis_large.append([source, target, ref(indices.astype(np.int64))])

# ---- projection of arrays ----
for number, (source, target) in enumerate(GRIDS):
    grid = EditProjectionGrid(source, target)
    for dtype in INT_TYPES + ["bool"]:
        for tail in ((), (3,), (2, 2)) if dtype in ("uint8", "int8") else ((2,),):
            array = values((*source, *tail), dtype, number)
            result = grid.project(array)
            cases["project"].append({
                "source": source, "target": target, "values": ref(array),
                "result": {"ok": ref(result)}, "same": result is array,
            })
    for dtype in ("bool", "uint8", "int32", "int64", "float32", "float64"):
        if dtype.startswith("float"):
            array = values(source, "int16", number).astype(dtype) / 4
            array.reshape(-1)[0] = np.nan
            array.reshape(-1)[-1] = -0.0
        else:
            array = values(source, dtype, number)
        for solid in (None, disk(target, number), disk(target, number).astype(np.uint8) * 3):
            cases["mask"].append({
                "source": source, "target": target, "values": ref(array), "solid": ref(solid),
                "result": {"ok": ref(grid.project_mask(array, target_solid=solid))},
            })
    for dtype, tail in (("uint8", (3,)), ("int8", (5,)), ("int64", (2,)), ("bool", ())):
        array = values((*source, *tail), dtype, number)
        for selected in (disk(target, number), np.zeros(target, bool), np.ones(target, bool),
                         disk(target, number).astype(np.uint8) * 2):
            cases["sample"].append({
                "source": source, "target": target, "values": ref(array), "mask": ref(selected),
                "result": {"ok": ref(grid.sample_target_mask(array, selected))},
            })

grid = EditProjectionGrid((4, 5), (8, 10))
for array in (values((5, 4, 3), "uint8"), values((4,), "uint8"), values((4, 6), "uint8"), values((20,), "uint8")):
    cases["project"].append({"source": (4, 5), "target": (8, 10), "values": ref(array),
                             "result": outcome(lambda: ref(grid.project(array))), "same": False})
    cases["sample"].append({"source": (4, 5), "target": (8, 10), "values": ref(array), "mask": ref(disk((8, 10))),
                            "result": outcome(lambda: ref(grid.sample_target_mask(array, disk((8, 10)))))})
for mask in (disk((4, 5)), disk((10, 8)), np.ones(80, bool), np.ones((8, 10, 1), bool)):
    cases["sample"].append({"source": (4, 5), "target": (8, 10), "values": ref(values((4, 5, 3), "uint8")),
                            "mask": ref(mask),
                            "result": outcome(lambda: ref(grid.sample_target_mask(values((4, 5, 3), "uint8"), mask)))})
    cases["mask"].append({"source": (4, 5), "target": (8, 10), "values": ref(disk((4, 5))), "solid": ref(mask),
                          "result": outcome(lambda: ref(grid.project_mask(disk((4, 5)), target_solid=mask)))})


# ---- changes ----
def edited_pair(shape, edited_type, pristine_type, seed):
    """Two arrays with small values that differ in some entries, also in the last channel only."""
    n = int(np.prod(shape))
    base = np.arange(n, dtype=np.int64) * 3 % 7
    pristine = base.astype(pristine_type).reshape(shape)
    flat = base.copy()
    flat[seed % n:: 9] += 1
    if not np.issubdtype(np.dtype(edited_type), np.unsignedinteger):
        flat[(seed + 4) % n:: 17] = -1
    return flat.astype(edited_type).reshape(shape), pristine


for number, (source, target) in enumerate(GRIDS):
    grid = EditProjectionGrid(source, target)
    for tail in ((), (3,), (2, 2)):
        edited, pristine = edited_pair((*source, *tail), "uint8", "uint8", number)
        for solids in ((None, None), (disk(source, 1), None), (disk(source, 1), disk(target, 2)),
                       (np.zeros(source, bool), np.ones(target, bool))):
            cases["change"].append({
                "source": source, "target": target, "edited": ref(edited), "pristine": ref(pristine),
                "source_solid": ref(solids[0]), "target_solid": ref(solids[1]),
                "result": {"ok": [
                    ref(grid.source_change_mask(edited, pristine, source_solid=solids[0])),
                    ref(grid.project_change_mask(edited, pristine, source_solid=solids[0], target_solid=solids[1])),
                ]},
            })
grid = EditProjectionGrid((4, 5), (8, 10))
for edited_type in INT_TYPES:
    for pristine_type in INT_TYPES:
        for edited, pristine in (
            edited_pair((4, 5, 2), edited_type, pristine_type, 3),
            (values((4, 5, 2), edited_type, 1), values((4, 5, 2), pristine_type, 1)),
        ):
            cases["change"].append({
                "source": (4, 5), "target": (8, 10), "edited": ref(edited), "pristine": ref(pristine),
                "source_solid": None, "target_solid": None,
                "result": outcome(lambda: [ref(grid.source_change_mask(edited, pristine)),
                                           ref(grid.project_change_mask(edited, pristine))]),
            })
for edited, pristine, solid in (
    (values((4, 5, 3), "uint8"), values((4, 5, 2), "uint8"), None),
    (values((5, 4, 3), "uint8"), values((5, 4, 3), "uint8"), None),
    (values((4,), "uint8"), values((4,), "uint8"), None),
    (values((4, 5, 3), "uint8"), values((4, 5, 3), "uint8"), np.ones((5, 4), bool)),
):
    cases["change"].append({
        "source": (4, 5), "target": (8, 10), "edited": ref(edited), "pristine": ref(pristine),
        "source_solid": ref(solid), "target_solid": None,
        "result": outcome(lambda: [ref(grid.source_change_mask(edited, pristine, source_solid=solid)),
                                   ref(grid.project_change_mask(edited, pristine, source_solid=solid))]),
    })


# ---- replay ----
def replay_case(source, target, edited, pristine, fresh, source_solid, target_solid):
    grid = EditProjectionGrid(source, target)
    before = [a.copy() for a in (edited, pristine, fresh)]
    result = outcome(lambda: [ref(a) for a in grid.replay(
        edited, pristine, fresh, source_solid=source_solid, target_solid=target_solid)])
    assert all(np.array_equal(a, b) for a, b in zip(before, (edited, pristine, fresh)))
    cases["replay"].append({
        "source": source, "target": target, "edited": ref(edited), "pristine": ref(pristine), "fresh": ref(fresh),
        "source_solid": ref(source_solid), "target_solid": ref(target_solid), "result": result,
    })


for number, (source, target) in enumerate(GRIDS):
    edited, pristine = edited_pair((*source, 3), "uint8", "uint8", number)
    replay_case(source, target, edited, pristine, values((*target, 3), "uint8", number),
                disk(source, 3), disk(target, number))
for edited_type in INT_TYPES:
    for fresh_type in INT_TYPES:
        # values() puts the limits of the type into edited; the assignment converts them to the type of fresh.
        edited = values((4, 5, 2), edited_type, 2)
        pristine = np.zeros_like(edited)
        replay_case((4, 5), (6, 7), edited, pristine, values((6, 7, 2), fresh_type, 4),
                    np.ones((4, 5), bool), np.ones((6, 7), bool))
edited, pristine = edited_pair((4, 5, 3), "uint8", "uint8", 0)
for fresh in (values((4, 5, 3), "uint8"), values((8, 10, 2), "uint8"), values((8, 10), "uint8")):
    replay_case((4, 5), (8, 10), edited, pristine, fresh, disk((4, 5)), disk((8, 10)))
replay_case((4, 5), (8, 10), edited, pristine, values((8, 10, 3), "uint8"), disk((5, 4)), disk((8, 10)))
replay_case((4, 5), (8, 10), edited, pristine, values((8, 10, 3), "uint8"), disk((4, 5)), disk((10, 8)))


# ---- material layers ----
def materials_case(source, target, edited, pristine, fresh, base, order, layers, solids=None):
    grid = EditProjectionGrid(source, target)
    source_solid, target_solid = solids or (disk(source, 5), disk(target, 6))
    result = outcome(lambda: [ref(a) for a in grid.replay_materials(
        edited, pristine, fresh, source_solid=source_solid, target_solid=target_solid,
        base_channel_idx=base, layer_order=order, target_layers=layers)])
    cases["materials"].append({
        "source": source, "target": target, "edited": ref(edited), "pristine": ref(pristine), "fresh": ref(fresh),
        "source_solid": ref(source_solid), "target_solid": ref(target_solid),
        "base": base, "order": order, "layers": layers, "result": result,
    })


for number, (source, target) in enumerate(GRIDS):
    for order in ("Top2Bottom", "Bottom2Top"):
        for depths, layers in (((5, 5, 5), 5), ((7, 5, 5), 5), ((5, 5, 7), 7), ((4, 6, 5), 5), ((3, 3, 3), 9),
                               ((8, 8, 8), 5)):
            edited, _ = edited_pair((*source, depths[0]), "int8", "int8", number)
            _, pristine = edited_pair((*source, depths[1]), "int8", "int8", number)
            materials_case(source, target, edited, pristine, values((*target, depths[2]), "int8", number),
                           2, order, layers)
for types in (("uint8", "uint8", "uint8"), ("int8", "int32", "int16"), ("int32", "int32", "int32"),
              ("uint16", "int8", "int32"), ("int64", "int32", "int8"), ("uint64", "uint32", "int64")):
    for depths, layers in (((5, 5, 5), 5), ((6, 5, 4), 7)):
        for order in ("Top2Bottom", "Bottom2Top", "other"):
            edited, pristine = edited_pair((4, 5, max(depths[:2])), types[0], types[1], 1)
            materials_case((4, 5), (6, 7), edited[:, :, :depths[0]], pristine[:, :, :depths[1]],
                           values((6, 7, depths[2]), types[2], 3), 1, order, layers)
small = [values((4, 5, 3), "int8"), values((4, 5, 2), "int8"), values((6, 7, 2), "int8")]
for layers in (0, 1, 2):
    for order in ("Top2Bottom", "Bottom2Top"):
        materials_case((4, 5), (6, 7), *small, 1, order, layers)
materials_case((4, 5), (6, 7), *small, 1, "Top2Bottom", 3, (disk((5, 4)), disk((6, 7))))
materials_case((4, 5), (6, 7), *small, 1, "Top2Bottom", 3, (disk((4, 5)), disk((7, 6))))
materials_case((4, 5), (6, 7), small[0], small[1], values((7, 6, 2), "int8"), 1, "Top2Bottom", 3,
               (disk((4, 5)), disk((7, 6))))


# ---- ownership of whole-colour edits ----
def packed(scope):
    return base64.b64encode(zlib.decompress(base64.b64decode(scope["bits"], validate=True))).decode("ascii")


def colors(shape):
    h, w = shape
    i = np.arange(h * w, dtype=np.int64).reshape(h, w)
    return np.stack([i % 3, i % 2, i * 0], axis=-1).astype(np.uint8)


for shape in ((1, 1), (1, 7), (1, 8), (3, 3), (5, 13), (64, 1024), (65537, 1), (300, 437)):
    for color in ((0, 0, 0), (1, 1, 0), (2, 1, 0), (9, 9, 9), (256, 0, 0)):
        for solid in (None, disk(shape, 2)):
            if np.prod(shape) > 1000 and color not in ((1, 1, 0), (9, 9, 9)):
                continue
            rgb = colors(shape)
            scope = capture_color_scope(rgb, color, solid)
            big = np.prod(shape) > 1000
            bits = packed(scope)
            cases["capture"].append({
                "shape": shape, "color": color, "solid": solid is not None,
                "result": {"ok": {"shape": scope["shape"],
                                  "packed_sha256": hashlib.sha256(base64.b64decode(bits)).hexdigest(),
                                  **({} if big else {"packed": bits})}},
            })
            if not big:
                for target in (shape, (4, 6)):
                    target_solid = disk(target, 1)
                    cases["decode"].append({"scope": scope, "solid": ref(target_solid),
                                            "result": outcome(lambda: ref(decode_color_scope(scope, target_solid)))})

valid = capture_color_scope(colors((5, 13)), (1, 1, 0), None)
raw = zlib.decompress(base64.b64decode(valid["bits"]))
stream = base64.b64decode(valid["bits"])


def encoded(data: bytes) -> dict:
    return {"shape": [5, 13], "bits": base64.b64encode(data).decode("ascii")}


bad_adler = stream[:-1] + bytes([stream[-1] ^ 1])
raw_deflate = zlib.compressobj(wbits=-15)
bad_scopes = [
    {}, {"bits": valid["bits"]}, {"shape": [5, 13]}, {"shape": [5, 13], "bits": None}, {"shape": [5, 13], "bits": 5},
    {"shape": [5, 13], "bits": []}, {"shape": [5, 13], "bits": ""}, {"shape": [5, 13], "bits": "!"},
    {"shape": [5, 13], "bits": valid["bits"][:-1]}, {"shape": [5, 13], "bits": valid["bits"] + "\n"},
    {"shape": [5, 13], "bits": " " + valid["bits"]}, {"shape": [5, 13], "bits": valid["bits"] + "="},
    {"shape": [5, 13], "bits": "===="}, {"shape": [5, 13], "bits": "A"}, {"shape": [5, 13], "bits": "AB=="},
    {"shape": [5, 13], "bits": "AB=C"}, {"shape": [5, 13], "bits": "A==="}, {"shape": [5, 13], "bits": "AAAA===="},
    {"shape": [5, 13], "bits": "=AAA"}, {"shape": [5, 13], "bits": "AA=="}, {"shape": [5, 13], "bits": "AA=A"},
    {"shape": [5, 13], "bits": "AAAAA"}, {"shape": [5, 13], "bits": "AA"}, {"shape": [5, 13], "bits": "AAA"},
    {"shape": [5, 13], "bits": "AA-_"}, {"shape": [5, 13], "bits": "é"}, {"shape": [5, 13], "bits": "AAAA\u0000"},
    *[{"shape": shape, "bits": valid["bits"]} for shape in (
        None, "ab", {}, [], [5], [5, 13, 1], [0, 13], [-5, 13], [5, "13"], [True, 13], [5, None],
        [13, 5], [5, 12], [5, 14], [1, 72], [1, 73], [8, 8], [9, 8])],
    encoded(b""), encoded(stream[:1]), encoded(stream[:2]), encoded(stream[:-1]), encoded(stream[:-4]),
    encoded(stream[:-5]), encoded(stream + b"x"), encoded(stream + stream), encoded(bad_adler),
    encoded(b"\x00" + stream[1:]), encoded(b"\x78\x9d" + stream[2:]), encoded(b"\x88\x1c" + stream[2:]),
    encoded(b"\x78\xbb" + stream[2:]), encoded(b"\x78\xbb\x00\x00\x00\x01" + stream[2:]), encoded(b"\x79\x9c" + stream[2:]),
    encoded(stream[:2] + b"\xff" + stream[3:]), encoded(raw_deflate.compress(raw) + raw_deflate.flush()),
    encoded(zlib.compress(raw[:-1])), encoded(zlib.compress(raw + b"\0")), encoded(zlib.compress(raw + b"\0\0")),
    encoded(zlib.compress(raw + b"\0" * 5000)), encoded(zlib.compress(raw + b"\0")[:-1]),
    encoded(zlib.compress(raw + b"\0\0")[:-1]), encoded(zlib.compress(raw, 0)), encoded(zlib.compress(raw, 9)),
    encoded(zlib.compress(b"\0" * 9)), encoded(zlib.compress(b"\xff" * 9)),
]
# A stream that is damaged only after more output than is needed, and one with a small window.
late = zlib.compressobj(0)
late_stream = late.compress(raw) + late.flush(zlib.Z_FULL_FLUSH) + late.compress(b"\1" * 40) + late.flush()
bad_scopes.append(encoded(late_stream[:-6] + b"\xff\xff\xff\xff\xff\xff"))
small_window = zlib.compressobj(9, zlib.DEFLATED, 9)
bad_scopes.append(encoded(small_window.compress(raw) + small_window.flush()))
for scope in bad_scopes:
    for solid in (disk((5, 13), 1), disk((4, 6), 1)):
        cases["decode"].append({"scope": scope, "solid": ref(solid),
                                "result": outcome(lambda: ref(decode_color_scope(scope, solid)))})
cases["decode"].append({"scope": valid, "solid": ref(np.zeros((0, 4), bool)),
                        "result": outcome(lambda: ref(decode_color_scope(valid, np.zeros((0, 4), bool))))})

for value in (True, False, None, "required", "Required", "required ", "", 0, 1, ["required"], {"required": True}):
    cases["reuse"].append([value, preview_analysis_reuse_is_required(value)])

# Integer types of NumPy results that JavaScript arrays cannot show are kept in the npz file itself.
save_npz(OUT / "arrays.npz", **arrays)
save_json(OUT / "cases.json", {
    "max_pixels": MAX_EDIT_PROJECTION_PIXELS, "reuse_required": REQUIRED_PREVIEW_ANALYSIS_REUSE,
    "axis_large": axis_large, **cases,
})
write_manifest(OUT, source="Made from the formulas in gen_converter_projection.py", license="AGPL-3.0-only")
print({name: len(items) for name, items in cases.items()}, len(arrays), "arrays")
