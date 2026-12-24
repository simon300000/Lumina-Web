# SPDX-License-Identifier: AGPL-3.0-only
"""Helpers of gen_merged_threemf.py: repeatable UUIDs, test scenes and 3MF descriptions.

They give the same results as the functions of the same name in gen_threemf.py, which the
Web tests already read (web/test/support/threemf_package.ts).
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import io
import uuid
import zipfile
from contextlib import contextmanager
from typing import Any, Iterator

import neroued_3mf as n3mf
import numpy as np
import trimesh
from PIL import Image


class FixedUuids:
    """``uuid.uuid4`` as a fixed sequence that starts again in each case."""

    def __init__(self) -> None:
        self.count = 0

    def __call__(self) -> uuid.UUID:
        self.count += 1
        return uuid.UUID(int=(0x1234 << 64) + (0x4 << 76) + (0x8 << 60) + self.count)


@contextmanager
def fixed_uuids() -> Iterator[FixedUuids]:
    original, fixed = uuid.uuid4, FixedUuids()
    uuid.uuid4 = fixed
    try:
        yield fixed
    finally:
        uuid.uuid4 = original


# web/test/support/threemf_package.ts sets the same day.
METADATA_DAY = dt.datetime(2026, 12, 2, 12, tzinfo=dt.timezone.utc)


def fix_metadata_date() -> None:
    """Every 3MF carries its creation day. Use METADATA_DAY instead of today."""
    from utils import slicer_3mf_metadata

    class FixedDatetime(dt.datetime):
        @classmethod
        def now(cls, tz: dt.tzinfo | None = None) -> dt.datetime:
            return METADATA_DAY

    slicer_3mf_metadata.datetime = FixedDatetime


BOX_FACES = np.array([
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]])


def build_scene(spec: list[dict[str, Any]]) -> trimesh.Scene:
    """Each item: name, boxes (x0, y0, z0, x1, y1, z1) and optional metadata."""
    scene = trimesh.Scene()
    for item in spec:
        vertices, faces = [], []
        for index, (x0, y0, z0, x1, y1, z1) in enumerate(item["boxes"]):
            vertices.append([
                [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
                [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]])
            faces.append(BOX_FACES + 8 * index)
        mesh = trimesh.Trimesh(np.concatenate(vertices).astype(np.float64), np.concatenate(faces), process=False)
        mesh.metadata.update(item.get("metadata", {}))
        scene.geometry[item["name"]] = mesh
        scene.graph.update(item["name"], geometry=item["name"])
    return scene


def describe(payload: bytes) -> dict[str, Any]:
    """Entry order, compression, CRC, extra fields and the exact content.

    Only PNG content (compared as decoded pixels) and the compressed bytes may differ.
    """
    entries = []
    with zipfile.ZipFile(io.BytesIO(payload)) as package:
        assert package.testzip() is None
        for info in package.infolist():
            data = package.read(info)
            entry: dict[str, Any] = {
                "name": info.filename, "method": info.compress_type,
                "time": list(info.date_time), "flags": info.flag_bits,
            }
            if data.startswith(b"\x89PNG"):
                with Image.open(io.BytesIO(data)) as image:
                    image.load()
                    entry["png"] = [image.mode, *image.size, hashlib.sha256(image.tobytes()).hexdigest()]
                # A PNG is stored or deflated depending on its compressed size.
                del entry["method"]
            elif info.filename.lower().endswith(".3mf"):
                # The outer ZIP has the current time, which the tests do not compare.
                entry["time"] = [1980, 1, 1, 0, 0, 0]
                entry["package"] = describe(data)
            else:
                entry["size"] = len(data)
                entry["sha256"] = hashlib.sha256(data).hexdigest()
            entries.append(entry)
    return {
        "entries": entries,
        "l1": base64.b64encode(n3mf.detect_watermark(payload).payload).decode(),
        "l2": bool(n3mf.has_l2_signature(payload)),
    }
