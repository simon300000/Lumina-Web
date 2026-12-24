# SPDX-License-Identifier: AGPL-3.0-only
"""manifold3d 3.5.5 references for the 2D sections and newer solid calls of web/src/wasm/manifold.ts.

Runs upstream code (core/cloisonne_mesh.py, cloisonne_optics.py, keychain_attachment.py, through
the pipeline stages S06-S08) and direct calls with a stand-in for the manifold3d module. The
stand-in passes every call to the wheel and writes it down, with its result where the caller reads
one. web/test/wasm/manifold_sections.test.ts repeats the recorded calls.
"""
from __future__ import annotations

import math
from types import SimpleNamespace

import manifold3d as real
import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()
OUT = FIXTURES / "manifold_sections"
arrays: dict[str, np.ndarray] = {}
programs: list[dict] = []
ops: list[list] = []


def store(value: np.ndarray) -> str:
    for key, known in arrays.items():
        if known.dtype == value.dtype and np.array_equal(known, value):
            return key
    key = f"a{len(arrays)}"
    arrays[key] = value
    return key


def rings(contours) -> list[str]:
    points = [np.asarray(c, dtype=np.float64).reshape(-1, 2) for c in contours]
    ends = np.cumsum([len(p) for p in points]).astype(np.uint32) if points else np.zeros(0, np.uint32)
    return [store(np.concatenate(points) if points else np.zeros((0, 2))), store(ends)]


class Handle:
    count = 0

    def __init__(self, obj, op: str, *args) -> None:
        self.obj = obj
        self.id = Handle.count
        Handle.count += 1
        ops.append([op, self.id, *args])


class CrossSection(Handle):
    def __init__(self, contours, fillrule=real.FillRule.Positive, *, wrapped=None) -> None:
        if wrapped is not None:
            super().__init__(*wrapped)
        else:
            super().__init__(real.CrossSection(contours, fillrule), "section", *rings(contours), fillrule.name)

    @classmethod
    def of(cls, obj, op, *args):
        return cls(None, wrapped=(obj, op, *args))

    @staticmethod
    def batch_boolean(items, op):
        assert op == real.OpType.Add
        return CrossSection.of(real.CrossSection.batch_boolean([i.obj for i in items], op), "section_batch",
                               [i.id for i in items])

    @staticmethod
    def compose(items):
        return CrossSection.of(real.CrossSection.compose([i.obj for i in items]), "section_compose", [i.id for i in items])

    def __sub__(self, other):
        return CrossSection.of(self.obj - other.obj, "section_subtract", self.id, other.id)

    def __xor__(self, other):
        return CrossSection.of(self.obj ^ other.obj, "section_intersect", self.id, other.id)

    def offset(self, delta, join):
        assert join == real.JoinType.Miter
        return CrossSection.of(self.obj.offset(delta, join), "section_offset", self.id, float(delta))

    def simplify(self, epsilon=1e-6):
        return CrossSection.of(self.obj.simplify(epsilon), "section_simplify", self.id, float(epsilon))

    def extrude(self, height):
        return Manifold.of(self.obj.extrude(height), "extrude", self.id, float(height))

    def decompose(self):
        parts = self.obj.decompose()
        out = [CrossSection.of(p, "section_piece", self.id, i, len(parts)) for i, p in enumerate(parts)]
        return out

    def area(self):
        value = self.obj.area()
        ops.append(["area", self.id, value])
        return value

    def is_empty(self):
        value = self.obj.is_empty()
        ops.append(["section_is_empty", self.id, value])
        return value

    def to_polygons(self):
        value = self.obj.to_polygons()
        ops.append(["to_polygons", self.id, *rings(value)])
        return value


class Manifold(Handle):
    def __init__(self, mesh=None, *, wrapped=None) -> None:
        if wrapped is not None:
            super().__init__(*wrapped)
        elif mesh is None:
            super().__init__(real.Manifold(), "empty")
        else:
            super().__init__(real.Manifold(real.Mesh64(mesh.v, mesh.f)), "mesh64", store(mesh.v),
                             store(mesh.f.astype(np.uint32)))

    @classmethod
    def of(cls, obj, op, *args):
        return cls(wrapped=(obj, op, *args))

    @staticmethod
    def batch_boolean(items, op):
        assert op == real.OpType.Add
        return Manifold.of(real.Manifold.batch_boolean([i.obj for i in items], op), "batch", [i.id for i in items])

    def __sub__(self, other):
        return Manifold.of(self.obj - other.obj, "subtract", self.id, other.id)

    def __xor__(self, other):
        return Manifold.of(self.obj ^ other.obj, "intersect", self.id, other.id)

    def translate(self, v):
        return Manifold.of(self.obj.translate(v), "translate", self.id, [float(x) for x in v])

    def scale(self, v):
        return Manifold.of(self.obj.scale(v), "scale", self.id, [float(x) for x in v])

    def transform(self, m):
        return Manifold.of(self.obj.transform(m), "transform", self.id, [float(x) for x in np.asarray(m).ravel()])

    def simplify(self, tolerance=0.0):
        return Manifold.of(self.obj.simplify(tolerance), "simplify", self.id, float(tolerance))

    def slice(self, z):
        return CrossSection.of(self.obj.slice(z), "slice", self.id, float(z))

    def decompose(self):
        value = self.obj.decompose()
        ops.append(["components", self.id, len(value)])
        return value

    def status(self):
        value = self.obj.status()
        ops.append(["status", self.id, value.name])
        return value

    def is_empty(self):
        value = self.obj.is_empty()
        ops.append(["is_empty", self.id, value])
        return value

    def volume(self):
        value = self.obj.volume()
        ops.append(["volume", self.id, value])
        return value

    def to_mesh64(self):
        value = self.obj.to_mesh64()
        ops.append(["to_mesh64", self.id, store(np.asarray(value.vert_properties).reshape(-1, 3)),
                    store(np.asarray(value.tri_verts).reshape(-1, 3).astype(np.uint32))])
        return value


class Mesh64:
    def __init__(self, vertices, faces) -> None:
        self.v = np.array(vertices, dtype=np.float64)
        self.f = np.array(faces, dtype=np.uint64)


class Module:
    Manifold, CrossSection, Mesh64 = Manifold, CrossSection, Mesh64
    Error, FillRule, JoinType, OpType = real.Error, real.FillRule, real.JoinType, real.OpType


def program(name: str) -> None:
    global ops
    programs.append({"name": name, "ops": ops})
    counts: dict[str, int] = {}
    for op in ops:
        counts[op[0]] = counts.get(op[0], 0) + 1
    print(name, counts)
    ops = []


def look(item) -> None:
    """Reads everything the web can read from a section or solid."""
    if isinstance(item, CrossSection):
        item.is_empty(), item.area(), item.to_polygons()
    else:
        item.status(), item.is_empty(), item.volume(), item.decompose(), item.to_mesh64()


def box(size, at=(0, 0, 0), turn=0.0) -> Manifold:
    mesh = real.Manifold.cube(size).rotate([turn, 0.7 * turn, turn]).translate(at).to_mesh64()
    return Manifold(Mesh64(np.asarray(mesh.vert_properties)[:, :3], np.asarray(mesh.tri_verts)))


def circle(x, y, r, n, phase=0.0) -> np.ndarray:
    a = phase + np.arange(n) * 2 * math.pi / n
    return np.column_stack((x + r * np.cos(a), y + r * np.sin(a)))


m3d = Module

# 1. Section calls one by one.
even = m3d.CrossSection([circle(0, 0, 10, 37), circle(1, 0.5, 6, 23), circle(1, 1, 2, 5)], real.FillRule.EvenOdd)
square = np.array([[0.0, 0.0], [7.0, 0.0], [7.0, 7.0], [0.0, 7.0]])
positive = m3d.CrossSection([square, square + [3.3, 2.1], square[::-1] + [20, 0], square + [7, 14.0]],
                            real.FillRule.Positive)
spike = m3d.CrossSection([[[0, 0], [30, 1], [0, 2]], circle(0, 15, 5, 9)])
empty = m3d.CrossSection([])
for item in (even, positive, spike, empty):
    look(item)
for item in (even - positive, even ^ positive, positive ^ spike, even - empty, empty ^ even,
             m3d.CrossSection.batch_boolean([even, positive, spike], real.OpType.Add),
             m3d.CrossSection.batch_boolean([even], real.OpType.Add),
             m3d.CrossSection.batch_boolean([], real.OpType.Add), m3d.CrossSection.compose([even, spike]),
             even.offset(-0.35, real.JoinType.Miter), spike.offset(0.75, real.JoinType.Miter),
             positive.offset(-4, real.JoinType.Miter), even.simplify(0.05), even.simplify()):
    look(item)
    for piece in item.decompose():
        look(piece)
look(positive.extrude(1.25))
program("section_calls")

# 2. Solid calls, with the pairs that core/model_surface/cleanup.py intersects.
a, b, c = box([10, 9, 8], (100.1, 20.2, 3.3), 11.0), box([6, 5, 9], (103.4, 22.1, 5.7), 31.0), box([2, 2, 2], (300, 0, 0))
inner = box([1.5, 1.25, 1], (104, 23, 8.0), 5.0)
touching = box([4, 4, 4], (302, 0, 0))
for left, right in ((a, b), (b, a), (a, inner), (a, c), (c, touching), (a, m3d.Manifold())):
    look(left ^ right)
for item in (m3d.Manifold.batch_boolean([a, b, c, inner], real.OpType.Add), m3d.Manifold.batch_boolean([], real.OpType.Add),
             a.translate((1.1, -2.2, 0.3)).scale((1, 1, 0.08)), a.scale((2, 1, 1)) - b, a.simplify(0.5),
             (a - b).simplify(0.0001), m3d.Manifold()):
    look(item)
for z in (3.0, 5.5, 8.123, 11.0, 50.0):
    look((a - b).slice(z))
for z in (0.0, 1.0, 2.0):
    look(c.slice(z))
look(a.transform(np.array([[0, -1, 0, 5.5], [1, 0, 0, 2.25], [0, 0, 1, -1.0]])))
program("solid_calls")

# 3. Upstream itself. The wire source "lineart" gives pixel recipes (cloisonne_optics.pixel_fills).
import core.cloisonne_mesh as cloisonne_mesh  # noqa: E402
import core.cloisonne_optics as cloisonne_optics  # noqa: E402
import trimesh  # noqa: E402
from config import ModelingMode  # noqa: E402
from core.pipeline import s06_voxel_building, s07_mesh_generation, s08_auxiliary_meshes  # noqa: E402

cloisonne_mesh.m3d = cloisonne_optics.m3d = m3d


def scene(size=(30, 40), **options) -> dict:
    h, w = size
    yy, xx = np.indices(size)
    labels = (xx >= w // 2).astype(np.int16)
    labels[(yy > h // 2) & (xx < w // 2)] = 2
    colors = np.array([[255, 0, 0], [0, 130, 0], [0, 0, 255]], dtype=np.uint8)
    ctx = dict(material_matrix=np.repeat(labels[..., None], 3, axis=2), mask_solid=np.ones(size, dtype=bool),
               matched_rgb=colors[labels], target_w=w, target_h=h, pixel_scale=0.2, spacer_thick=1.2,
               layer_height_mm=0.08, structure_mode="Single-sided", color_mode="4-Color",
               modeling_mode=ModelingMode.HIGH_FIDELITY, backing_color_id=-2, separate_backing=True,
               separate_backing_color_id=2, slot_names=["Red", "Green", "Blue"],
               preview_colors={i: [*map(int, color), 255] for i, color in enumerate(colors)},
               enable_cloisonne=True, wire_width_mm=0.64, wire_height_mm=0.64)
    ctx.update(options)
    for stage in (s06_voxel_building, s07_mesh_generation, s08_auxiliary_meshes):
        ctx = stage.run(ctx)
        assert not ctx.get("error"), ctx.get("error")
    return ctx


scene(enable_coating=True, coating_height_mm=0.08,
      resolved_coating_material=SimpleNamespace(name="Clear", rgb=[220, 230, 240]))
program("cloisonne_palette")
y, x = np.indices((30, 40))
scene(matched_rgb=np.full((30, 40, 3), 215, dtype=np.uint8), cloisonne_wire_source="lineart", separate_backing=False, backing_color_id=0,
      material_matrix=np.stack((x % 2, y % 3, (x + y) % 3), axis=-1).astype(np.int16))
program("cloisonne_pixel_recipes")

# 4. The keychain loop against a plate, a bevelled wall and a frame.
loop_solid = (real.Manifold.cylinder(2, 4, 4, 48) - real.Manifold.cylinder(4, 1.75, 1.75, 32).translate([0, 0, -1])
              + (real.Manifold.cube([8, 4, 2]).translate([-4, -7, 0])
                 - real.Manifold.cylinder(4, 1.75, 1.75, 32).translate([0, 0, -1]))).translate([15, 25, 0])


def as_trimesh(solid) -> trimesh.Trimesh:
    mesh = solid.to_mesh64()
    return trimesh.Trimesh(np.asarray(mesh.vert_properties)[:, :3], np.asarray(mesh.tri_verts), process=False)


model = trimesh.Scene()
model.add_geometry(as_trimesh(loop_solid), geom_name="Keychain_Loop", node_name="Keychain_Loop")
model.add_geometry(as_trimesh(real.Manifold.cube([30, 20, 1.2])), geom_name="Backing", node_name="Backing")
crown = real.CrossSection([[[0, 0], [30, 0], [30, 20], [0, 20]]]).extrude(1.0, scale_top=(0.96, 0.95)).translate([0, 0, 1.2])
model.add_geometry(as_trimesh(crown), geom_name="Wire", node_name="Wire")
fitted = cloisonne_mesh.fit_keychain_loop(model)
assert fitted.is_volume
program("keychain_loop")

save_npz(OUT / "arrays.npz", **arrays)
save_json(OUT / "programs.json", programs)
write_manifest(OUT, source="generated by tools/oracle/gen_manifold_sections.py", license="AGPL-3.0-only",
               extra={"manifold3d": "3.5.5"})
