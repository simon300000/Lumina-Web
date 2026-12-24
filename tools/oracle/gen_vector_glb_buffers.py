# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/core/pipeline/vector_glb_buffers.ts (_optimize_v2_glb_buffers).

    tools/oracle/run.sh python tools/oracle/gen_vector_glb_buffers.py

Small glTF trees made by hand and at random (seeded). They share, overlap, stride and misuse buffers in the ways that
core/pipeline/vector_glb_preview.py checks for. Each case has the tree and the buffers before and after the
postprocessor; every buffer is a list of bytes. A NaN or infinity never occurs. Dicts with integer keys are
stored as lists, because the keys are 0, 1, 2, ...
"""
from __future__ import annotations

import copy

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

from core.pipeline.s11_glb_preview import PREVIEW_CANVAS_BOUNDS_NODE_NAME
from core.pipeline.vector_glb_preview import _optimize_v2_glb_buffers

OUT = FIXTURES / "vector_glb_buffers"
DTYPES = {5121: "<u1", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
QUADS = [[0, 2, 1], [0, 3, 2]]


def padded(data: bytes) -> bytes:
    return data + b"\0" * (-len(data) % 4)


class Tree:
    def __init__(self) -> None:
        self.buffers: list[bytes] = []
        self.accessors: list[dict] = []
        self.meshes: list[dict] = []
        self.nodes: list[dict] = []
        self.views: list[dict] | None = None

    def buffer(self, data: bytes) -> int:
        self.buffers.append(padded(data))
        return len(self.buffers) - 1

    def accessor(self, values, component: int, buffer: int | None = None, **extra) -> int:
        """An accessor on a new buffer, or on part of an existing one with byteOffset."""
        array = np.asarray(values, dtype=DTYPES[component])
        rows = array.reshape(len(array), -1)
        item = {"componentType": component, "type": {1: "SCALAR", 2: "VEC2", 3: "VEC3", 4: "VEC4"}[rows.shape[1]],
                "count": len(array), "bufferView": self.buffer(array.tobytes()) if buffer is None else buffer,
                "min": rows.min(axis=0).tolist(), "max": rows.max(axis=0).tolist(), **extra}
        self.accessors.append(item)
        return len(self.accessors) - 1

    def mesh(self, *primitives: dict, name: str = "part", node: dict | None = None) -> None:
        self.meshes.append({"name": name, "primitives": [{"mode": 4, **p} for p in primitives]})
        self.nodes.append({"name": name, "mesh": len(self.meshes) - 1, **(node or {})})


rng = np.random.default_rng(20261224)


def positions(count: int = 4) -> np.ndarray:
    return rng.integers(-6, 7, (count, 3)) / 2.0


def triangles(count: int = 4, rows: int = 2) -> np.ndarray:
    return rng.integers(0, count, 3 * rows)


def by_hand() -> dict[str, Tree]:
    cases: dict[str, Tree] = {}

    def new(name: str) -> Tree:
        cases[name] = Tree()
        return cases[name]

    t = new("one mesh")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125)})
    t = new("normals and colours")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126), "NORMAL": t.accessor(positions(), 5126),
                           "COLOR_0": t.accessor(rng.integers(0, 256, (4, 4)), 5121, normalized=True)},
            "indices": t.accessor(triangles(), 5125)})
    t = new("two meshes share the index accessor")
    index = t.accessor(np.ravel(QUADS), 5125)
    for _ in range(2):
        t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": index})
    t = new("two index accessors share a buffer")
    first = t.accessor(np.ravel(QUADS), 5125)
    second = t.accessor(np.ravel(QUADS), 5125, buffer=0)
    for index in (first, second):
        t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": index})
    t = new("index accessors with different counts share a buffer")
    first = t.accessor(np.ravel(QUADS), 5125)
    second = t.accessor(QUADS[0], 5125, buffer=0)
    for index in (first, second):
        t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": index})
    t = new("two meshes share the positions")
    position = t.accessor(positions(), 5126)
    for _ in range(2):
        t.mesh({"attributes": {"POSITION": position}, "indices": t.accessor(triangles(), 5125)})
    t = new("two meshes share the normals")
    normal = t.accessor(positions(), 5126)
    for _ in range(2):
        t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126), "NORMAL": normal},
                "indices": t.accessor(triangles(), 5125)})
    t = new("quantized positions shared by two primitives")
    position = t.accessor(rng.integers(0, 9, (5, 3)), 5123, normalized=True)
    t.mesh(*({"attributes": {"POSITION": position}, "indices": t.accessor(triangles(5, 3), 5123)} for _ in range(2)))
    t = new("uint8 indices")
    t.mesh({"attributes": {"POSITION": t.accessor(rng.integers(0, 9, (4, 3)), 5123, normalized=True)},
            "indices": t.accessor([2, 0, 3, 2, 3, 1], 5121)})
    t = new("separate index views in one buffer")
    buffer = t.buffer(np.asarray([3, 1, 2, 0, 1, 3, 2, 1, 0, 0, 3, 1], dtype="<u2").tobytes())
    position = t.accessor(rng.integers(0, 9, (4, 3)), 5123, normalized=True)
    t.mesh({"attributes": {"POSITION": position}, "indices": t.accessor([3, 1, 2, 0, 1, 3], 5123, buffer=buffer)},
           {"attributes": {"POSITION": position}, "indices": t.accessor([2, 1, 0, 0, 3, 1], 5123, buffer=buffer, byteOffset=12)})
    t = new("overlapping index views")
    buffer = t.buffer(np.asarray([3, 1, 2, 0, 1, 3, 2, 1, 0], dtype="<u2").tobytes())
    position = t.accessor(rng.integers(0, 9, (4, 3)), 5123, normalized=True)
    t.mesh({"attributes": {"POSITION": position}, "indices": t.accessor([3, 1, 2, 0, 1, 3], 5123, buffer=buffer)},
           {"attributes": {"POSITION": position}, "indices": t.accessor([0, 1, 3, 2, 1, 0], 5123, buffer=buffer, byteOffset=6)})
    for name, key in (("byteStride of the positions", 0), ("byteStride of the indices", 1)):
        t = new(name)
        t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125)})
        t.views = [{"byteStride": 12} if index == key else {} for index in range(2)]
    t = new("sparse positions")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126, sparse={"count": 1})}, "indices": t.accessor(triangles(), 5125)})
    t = new("sparse indices")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125, sparse={"count": 1})})
    t = new("morph targets")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125),
            "targets": [{"POSITION": t.accessor(positions(), 5126)}]})
    t = new("lines")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125), "mode": 1})
    t = new("negative accessor numbers")
    t.accessor(positions(), 5126)
    t.accessor(triangles(), 5125)
    t.mesh({"attributes": {"POSITION": -2}, "indices": -1})
    t = new("an accessor that nothing uses")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125)})
    t.accessor(triangles(), 5125, buffer=1)
    t = new("an index past the last vertex")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor([0, 1, 2, 3, 2, 9], 5125)})
    t = new("indices above 65535")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor([0, 1, 2, 3, 2, 70000], 5125)})
    t = new("the canvas anchor and a node with a transform")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125)}, name=PREVIEW_CANVAS_BOUNDS_NODE_NAME)
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}, "indices": t.accessor(triangles(), 5125)}, node={"scale": [1.0, 2.0, 1.0]})
    t = new("no indices, and too short a buffer")
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126)}})
    t.mesh({"attributes": {"POSITION": t.accessor(positions(), 5126, buffer=t.buffer(b"\1\2\3\4"))}, "indices": t.accessor(triangles(), 5125)})
    return cases


def at_random(number: int) -> Tree:
    """Up to four meshes that take their accessors from a small common stock."""
    t = Tree()
    count = int(rng.integers(3, 6))
    stock: dict[str, list[int]] = {"position": [], "index": [], "attribute": []}
    for _ in range(int(rng.integers(1, 4))):
        if rng.random() < 0.6:
            stock["position"].append(t.accessor(positions(count), 5126))
        else:
            stock["position"].append(t.accessor(rng.integers(0, 5, (count, 3)), 5123, normalized=True))
        component = int(rng.choice([5121, 5123, 5125, 5125]))
        values = triangles(count, int(rng.integers(1, 4)))
        stock["index"].append(t.accessor(values, component))
        if rng.random() < 0.3:  # another view of the same buffer
            size = np.dtype(DTYPES[component]).itemsize
            skip = int(rng.choice([0, 0, 3])) if len(values) > 3 else 0
            stock["index"].append(t.accessor(values[skip:], component, buffer=len(t.buffers) - 1,
                                             **({"byteOffset": skip * size} if skip else {})))
        if rng.random() < 0.6:
            stock["attribute"].append(t.accessor(rng.integers(0, 9, (count, int(rng.integers(2, 5)))),
                                                 int(rng.choice([5121, 5123, 5126]))))
    for index in range(int(rng.integers(1, 5))):
        primitives = []
        for _ in range(1 if rng.random() < 0.8 else 2):
            primitive = {"attributes": {"POSITION": int(rng.choice(stock["position"]))}, "indices": int(rng.choice(stock["index"]))}
            if stock["attribute"] and rng.random() < 0.5:
                primitive["attributes"]["NORMAL"] = int(rng.choice(stock["attribute"]))
            if rng.random() < 0.05:
                primitive["mode"] = 1
            primitives.append(primitive)
        t.mesh(*primitives, name=f"part {index}")
    return t


def run_case(name: str, source: Tree) -> dict:
    tree = {"accessors": dict(enumerate(copy.deepcopy(source.accessors))), "meshes": copy.deepcopy(source.meshes),
            "nodes": copy.deepcopy(source.nodes)}
    if source.views is not None:
        tree["bufferViews"] = copy.deepcopy(source.views)
    buffers = dict(enumerate(source.buffers))

    def record() -> dict:
        return copy.deepcopy({"tree": {**tree, "accessors": list(tree["accessors"].values())},
                              "buffers": [list(data) for data in buffers.values()]})

    before = record()
    _optimize_v2_glb_buffers(buffers, tree)
    return {"name": name, "before": before, "after": record()}


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=True)
    cases = [run_case(name, tree) for name, tree in by_hand().items()]
    cases += [run_case(f"random {number}", at_random(number)) for number in range(200)]
    changed = sum(case["before"] != case["after"] for case in cases)
    print(len(cases), "cases,", changed, "changed by the postprocessor")
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="synthetic (made by the generator)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
