// SPDX-License-Identifier: AGPL-3.0-only
// S06 (voxels) and S07 (raster meshes). References: tools/oracle/gen_rastermesh.py and gen_raster.py.
//
// Rules, written before any of the ported code existed. Everything is level E: there is no tolerance,
// and nothing may be loosened. tests/fixtures/tolerances.json allows 1e-9 mm for vertices after the mm
// transform; these tests are stricter. Reference data is never changed to make a test pass.
//
// Stages. Each function gets the saved reference input, so differences cannot add up. The complete
//   S06 -> S07 flow is an additional test and does not replace them.
// Values. Shape, order and every value must be equal; NaN must be at the same positions and -0 equals 0.
//   An array may use a smaller storage type, but the recorded NumPy dtype is part of the result: label
//   volumes carry their dtype, and it is never derived from the type of the JavaScript array. Digests
//   are calculated after converting the values back to NumPy's dtype.
// Voxels. full_matrix, voxel_z_edges, backing_metadata (including both maps), total_layers, structure_mode,
//   spacer_thick and all bambu_* values. Missing keys must be missing.
// Meshes. Vertices, faces and their order, metadata and export ranges. The reference was identical with
//   1 and 6 native threads, three hash seeds, with and without Numba, and with serial and parallel
//   materials, so face indices are E. It was also identical in 1,809 builds with equal segment keys in a
//   random order, and in every order of 2 and 4 equal keys ("tie_order"), so the order of equal keys is
//   not part of the result. This does not prove anything about other uses of argsort.
// Additional checks, which do not replace the comparison: every directed edge occurs once and its
//   reverse once (closed, consistently oriented), the volume is exactly the number of voxels, and no
//   two faces of one export range are the same.
// Integers. Segment keys are below 3 * base**4 (the largest is 3 * base**4 - 1), and are uint64 keys in
//   upstream. Float64Array is exact while 3 * base**4 <= 2**53 (base <= 7402); above that, keys use
//   BigUint64Array. The limit of base is 49796, decided with exact integers. Upstream e31d78c8 has no such
//   limit: larger grids use WideGridKeys, which gives the same order (strip_24898). Layer boundaries up to
//   2**62 - 1 are exact. int32 reduceat and sum give int64; int64 prod wraps around.
// Errors. The Python class and the message must be equal. Errors that S06 catches end up in ctx.error;
//   OverflowError is not caught. S07 tries every material, reports the failed ones, returns no partial
//   scene, and does not catch MemoryError, KeyError, cancellation or JavaScript errors. A JavaScript
//   error is never reported as a Python error, except for a failed allocation: only the `new` of
//   that array is converted, to MemoryError. File paths in messages are replaced by a fixed name.
// Workers. Serial and parallel runs, any order of completion and any number of threads give the same
//   result. The number of workers follows upstream's rule for the same memory ("plans"). Unknown
//   memory means one worker. Memory estimates never reject a job.
// Memory accounting. reserve(bytes) gets a non-zero safe integer: positive before an allocation, and the
//   same amount negative, exactly once, after the last reference is gone, on success, error and
//   cancellation alike. If reserve() throws, nothing is allocated and the same error is passed on, but
//   earlier temporary arrays are still released. Afterwards only returned arrays may remain.
// Size limits (2**31, 2**32) are only tested with small simulations. No test creates a huge array.
//
// Numbers as text, written after the first port but before it read any text with the shared functions
//   (text.json): heights use float(), relief colors int(text, 16) of two code points, and repeated
//   scene names int() of the part after the last underscore. White space, Unicode digits, underscores,
//   signs, prefixes, NUL characters and error texts are E. The limit of 4300 digits only applies to
//   int() in base 10: a longer suffix is not a number, so the whole name gets a new suffix. float()
//   and base 16 have no limit. Only the shared functions parse text.
//
// validate_output=True (validation.json), written before its port. Everything is E: meshes, metadata,
//   errors, the split into blocks of 65,536 faces, and whether the mesh is closed. An open first mesh is
//   built again with the contact normalization. cross, norm, einsum, the pairwise sum and fsum are the
//   shared functions. The comparison is np.isclose(volume, expected, rtol=0, atol=limit), and the
//   expected volumes on both sides of the limit must give upstream's result.
// Height maps (images.json), unchanged rules for the part that was missing: results, thumbnails,
//   warnings and errors of both functions are E, with std() and mean() of np_reduce and the decoders.
//   An error text of OpenCV can contain the path of its build; only that path may differ.
//   formats.json (written before the port of loading) adds other formats, depths, damaged files,
//   files that OpenCV rejects but Pillow reads, and targets of size 0. All of these are E, too,
//   including lossy JPEG files. Failed files stay E failures. HEIC/HEIF is not covered (no plugin).
//
// Boundaries (boundary.json, and the runs with a boundary in s07.json), written before their port.
//   Everything is E: masks (also where cell centers are exactly on an edge), the kind of the normalized
//   geometry, meshes, metadata, files, errors and their texts. Only GEOS decides what is inside. The
//   parallel materials must give the same meshes and use one mask that was sampled before they start.
// np.isclose() in validate_output gets Python floats, but `atol` is an np.float64 for large volumes
//   (boundary.json, "isclose"). The Web call must use the same type: number or Float64Array.
//
// Negative and zero pixel scales (negative_scale.json), written before the shared applyTransform was used:
//   S07 and S08 meshes are E, including faces that trimesh reverses for a negative determinant, and the
//   ZeroDivisionError that S08 does not catch.
//
// A 1600 x 1600 image (large.json), written before its first Web run: S06 and S07 are E, like the small
//   cases. Both sides make the input with the same integer formulas; only digests of outputs are in Git.
//
// S08 (s08.json), written before its port. Meshes, face colors, names, the order of the scene, preview
//   colors, loop data and flags are E, like S07. Its helpers are compared on their own. S08 runs on
//   upstream's S07 input, so S07 is tested again. Errors that S08 logs and skips must be skipped the same way.
//   Parts that need modules that are not in main fail explicitly and are reported as unfinished.
//
// Not covered until other modules are in main, and to be reported as unfinished: source_kind (config.ts)
// and HEIC/HEIF height maps (a Pillow plugin). hifi_large has references, but its arrays are not in Git.
import { describe, expect, it, vi } from "vitest";
import { ReservedArrays } from "../../src/lib/reserve.ts";
import {
  GridKeys, LatticeFloat32Audit, WideGridKeys, buildLabeledSurfaceMesh, countSourceContacts, groupIdenticalMaterialLayers,
  indexedFaceEdgesArePaired, mergeBooleanRectangles, rectangleRingTriangleOffsets, splitPatchEdges,
  validateComponentArrays, weightedExposedFaceCount,
} from "../../src/core/layered_meshing.ts";
import { mapDoubledLayerZ, validateLayerZEdges } from "../../src/core/layered_z.ts";
import { buildReliefVoxelMatrix } from "../../src/core/pipeline/s06_voxel_building.ts";
import { uniqueName } from "../../src/lib/trimesh.ts";
import { resolveCoatingHeightMm, resolveLayerHeightMm } from "../../src/core/print_layers.ts";
import { MemoryError } from "../../src/engine/errors.ts";
import { label } from "../../src/lib/label.ts";
import * as npMath from "../../src/lib/np_math.ts";
import { argsort } from "../../src/lib/np_sort.ts";
import { Fixture, type Json, MemoryTracker, digest, expectClosed, expectResult } from "./rastermesh_support.ts";

vi.mock("../../src/lib/np_math.ts", { spy: true });

const kernels = new Fixture("kernels");
const layers = new Fixture("layers");
const meshes = new Fixture("mesh");
const text = new Fixture("text");
const validation = new Fixture("validation");

describe("kernels", () => {
  it("merges rectangles", () => {
    const { exhaustive, masks, errors } = kernels.index.rectangles;
    const all = kernels.array(exhaustive.masks);
    const counts: number[] = [];
    const rectangles: number[] = [];
    for (let mask = 0; mask < 512; mask++) {
      const data = all.data.subarray(mask * 9, mask * 9 + 9);
      const result = mergeBooleanRectangles({ data, shape: [3, 3], dtype: "bool" });
      counts.push(result.length / 4);
      rectangles.push(...result);
    }
    kernels.expectArray(counts, [512], exhaustive.counts);
    kernels.expectArray(rectangles, [rectangles.length / 4, 4], exhaustive.rectangles);
    for (const entry of masks) {
      expectResult(entry, () => mergeBooleanRectangles(kernels.array(entry.mask)), (result) => {
        kernels.expectArray(result, [result.length / 4, 4], entry.result);
      });
    }
    errors.forEach((entry: Json, index: number) => {
      const shape = index === 0 ? [2] : [2, 2, 2];
      const data = new Uint8Array(shape.length === 1 ? 2 : 8);
      expectResult(entry, () => mergeBooleanRectangles({ data, shape, dtype: "bool" }), () => undefined);
    });
  });

  it("splits edges", () => {
    for (const entry of kernels.index.split) {
      const [first, second, axis] = [entry.first, entry.second, entry.axis].map((item) => kernels.array(item).data);
      expectResult(entry, () => splitPatchEdges(first as Int32Array, second as Int32Array, axis as Int32Array), (result) => {
        const [start, end, counts] = entry.result;
        kernels.expectArray(result.start, [result.start.length / 3, 3], start);
        kernels.expectArray(result.end, [result.end.length / 3, 3], end);
        kernels.expectArray(result.counts, [result.counts.length], counts);
      });
    }
  });

  it("triangulates split rectangles", () => {
    for (const entry of kernels.index.rings) {
      expectResult(entry, () => rectangleRingTriangleOffsets(entry.counts), (result) => {
        kernels.expectArray(result, [result.length / 3, 3], entry.result);
      });
    }
  });

  it("packs segment keys", () => {
    for (const entry of kernels.index.keys) {
      const fields = kernels.array(entry.fields);
      const [, count] = fields.shape;
      const at = (field: number, index: number) => Number(fields.data[field * count + index]);
      let keys: GridKeys | undefined;
      expectResult(entry, () => {
        keys = new GridKeys(entry.base, count);
        for (let i = 0; i < count; i++) keys.set(i, at(0, i), at(1, i), at(2, i), at(3, i), at(4, i));
        return keys.values;
      }, (values) => {
        kernels.expectArray(values, [count], entry.result);
        expect(values instanceof Float64Array).toBe(entry.base <= 7402);
        for (let i = 0; i < count; i++) expect(keys!.isEqual(0, i)).toBe(values[0] === values[i]);
      });
    }
    for (const { base, largest, guard } of kernels.index.key_bounds) {
      expect(BigInt(largest)).toBe(BigInt(guard) - 1n);
      if (base > 49796) continue;
      const keys = new GridKeys(base, 1);
      keys.set(0, 2, base - 1, base - 1, base - 1, base - 1);
      expect(BigInt(keys.values[0])).toBe(BigInt(largest));
    }
  });

  it("keeps the order of the keys for larger grids", () => {
    const sizes: [number, number, number] = [7, 6, 5];
    const fields: [number, number, number, number, number][] = [];
    for (const [axis, first, second] of [[0, 1, 2], [1, 0, 2], [2, 0, 1]] as const) {
      for (let a = 0; a < sizes[first]; a++) {
        for (let b = 0; b < sizes[second]; b++) {
          for (let low = 0; low < sizes[axis]; low++) {
            for (let high = low; high < sizes[axis]; high++) fields.push([axis, a, b, low, high]);
          }
        }
      }
    }
    const keys = new GridKeys(7, fields.length);
    const wide = new WideGridKeys(sizes, fields.length);
    fields.forEach((field, index) => {
      keys.set(index, ...field);
      wide.set(index, ...field);
    });
    const sorted = (values: Float64Array | BigUint64Array) => values.every((value, i) => i === 0 || values[i - 1]! < value);
    expect([sorted(keys.values), sorted(wide.values)]).toEqual([true, true]);

    const large = new WideGridKeys([280_001, 280_001, 401], 1);
    large.set(0, 2, 280_000, 280_000, 399, 400);
    expect(large.values[0]).toBe(280_001n ** 2n * 401n * 560_403n - 402n);
    expect(() => new WideGridKeys([2 ** 17, 2 ** 17, 2 ** 17], 1)).toThrow("grid is too large");
  });

  it("sorts equal keys like upstream", () => {
    for (const entry of kernels.index.ranks) {
      const keys = kernels.array(entry.keys).data;
      kernels.expectArray(argsort(keys), [keys.length], entry.result[3]);
    }
  });

  it("uses the integer types of upstream", () => {
    const { reductions } = kernels.index;
    expect(reductions.reduceat_int32).toEqual({ dtype: "int64", values: ["1", "1", "1"] });
    expect(reductions.reduceat_int32_large).toEqual({ dtype: "int64", values: ["4294967294", "2147483647"] });
    // A box volume cannot wrap around, because it is never larger than the volume.
    expect(reductions.prod_int64.values[1]).toBe(String(-(2n ** 63n)));
  });

  it("groups equal layers", () => {
    for (const entry of kernels.index.layer_groups) {
      const volume = kernels.array(entry.volume);
      expectResult(entry, () => groupIdenticalMaterialLayers(volume, entry.material), (groups) => {
        expect(groups.length).toBe(entry.result.length);
        groups.forEach(({ startZ, endZ, mask }: Json, index: number) => {
          const [start, end, expected] = entry.result[index];
          expect([startZ, endZ]).toEqual([start, end]);
          kernels.expectArray(mask, volume.shape.slice(1), expected);
        });
      });
    }
  });

  it("counts contacts and exposed faces", () => {
    for (const entry of kernels.index.contacts) {
      const selected = kernels.array(entry.selected);
      const shape = selected.shape as [number, number, number];
      const widths = entry.widths === null ? null : kernels.array(entry.widths).data as BigInt64Array;
      const { labels } = label(selected.data as Uint8Array, shape);
      const { edges, points } = countSourceContacts(labels, shape, widths);
      expect([edges, points]).toEqual(kernels.value(entry.contacts.result));
      if (widths !== null) {
        const exposed = weightedExposedFaceCount(selected.data as Uint8Array, shape, widths);
        expect(exposed).toEqual(kernels.value(entry.exposed.result));
      }
    }
  });
});

describe("layer heights", () => {
  it("validates boundaries", () => {
    for (const entry of layers.index.edges) {
      const { data, dtype } = layers.array(entry.edges);
      const edges = dtype === "bool" ? Array.from(data, Boolean) : data as ArrayLike<number | bigint>;
      expectResult(entry, () => validateLayerZEdges(edges, entry.planes), (result) => {
        layers.expectArray(result, [result.length], entry.result);
      });
    }
  });

  it("maps doubled positions", () => {
    for (const entry of layers.index.doubled) {
      const positions = Array.from(layers.array(entry.positions).data as ArrayLike<number | bigint>, Number);
      const edges = layers.array(entry.edges).data as BigInt64Array;
      expectResult(entry, () => mapDoubledLayerZ(positions, edges), (result) => {
        layers.expectArray(result, [result.length], entry.result);
      });
    }
  });

  it("resolves layer and coating heights", () => {
    for (const entry of layers.index.layer_height) {
      expect(resolveLayerHeightMm(layers.value(entry.ctx))).toBe(entry.result);
    }
    for (const entry of layers.index.coating_height) {
      expect(resolveCoatingHeightMm(layers.value(entry.value))).toBe(entry.result);
    }
  });

  it("reads heights from text", () => {
    for (const { value, result } of text.index.layer_height) {
      expect([value, resolveLayerHeightMm({ layer_height_mm: value })]).toEqual([value, result]);
    }
    for (const { value, result } of text.index.coating_height) {
      expect([value, resolveCoatingHeightMm(value)]).toEqual([value, result]);
    }
    for (const { value, result } of text.index.archive_height) {
      const ctx = { layer_height_mm: "x", material_source: "material_archive", material_layer_height_mm: value };
      expect([value, resolveLayerHeightMm(ctx)]).toEqual([value, result]);
    }
  });
});

describe("numbers as text", () => {
  it("reads relief colors", () => {
    const rgb = text.array(text.index.colors.rgb);
    const [height, width] = rgb.shape;
    for (const entry of text.index.colors.cases) {
      expectResult(entry, () => buildReliefVoxelMatrix({
        matchedRgb: { data: rgb.data as Uint8Array, height, width, channels: 3 },
        material: { data: new Int8Array(width * 2), shape: [height, width, 2], dtype: "int64" },
        solid: { data: new Uint8Array(width).fill(1), shape: [height, width], dtype: "bool" },
        colorHeightMap: { [entry.color]: 0.8 },
        defaultHeight: 0.4,
        backingColorId: 1,
      }), ({ volume, metadata }) => {
        text.expectArray(volume.data, volume.shape, entry.result[0], volume.dtype);
        text.expectArray(metadata.backing_z_max_map.data, [height, width], entry.result[1].backing_z_max_map);
        expect(metadata.max_height_mm).toBe(entry.result[1].max_height_mm);
      });
    }
  });

  it("reads the numbers of repeated scene names", () => {
    for (const entry of text.index.unique_names) {
      expectResult(entry, () => uniqueName(entry.start, new Set(entry.contains)), (name) => {
        expect(name === entry.result, JSON.stringify(entry.start.slice(0, 40))).toBe(true);
      });
    }
  });
});

function surfaceOptions(entry: Json) {
  return {
    materialId: meshes.value(entry.material_id),
    heightPx: Number(meshes.value(entry.height_px)),
    zEdges: entry.z_edges ? meshes.array(entry.z_edges).data as BigInt64Array : null,
  };
}

describe("surfaces", () => {
  it.each(Object.keys(meshes.index.cases))("builds %s", (name) => {
    const entry = meshes.index.cases[name];
    const volume = meshes.array(entry.volume);
    const tracker = new MemoryTracker();
    expectResult(entry, () => buildLabeledSurfaceMesh(volume, { ...surfaceOptions(entry), reserve: tracker.reserve }), (mesh) => {
      meshes.expectMesh(mesh, entry.mesh);
      const bytes = mesh === null ? 0
        : mesh.vertices.byteLength + mesh.faces.byteLength + mesh.exportPartRanges.byteLength;
      expect(tracker.used).toBe(bytes);
    });
    if ("error" in entry) expect(tracker.used).toBe(0);
  });

  it("builds every 2x2x2 volume and small random volumes", () => {
    for (const { volumes, results } of [meshes.index.all_2x2x2, meshes.index.random_3x4x4]) {
      const all = meshes.array(volumes);
      const shape = all.shape.slice(1);
      const size = shape[0] * shape[1] * shape[2];
      results.forEach((expected: Json, index: number) => {
        const data = all.data.slice(index * size, (index + 1) * size) as Int8Array;
        const mesh = buildLabeledSurfaceMesh({ data, shape, dtype: "int8" }, { materialId: 1, heightPx: shape[1] });
        if (expected === null) {
          expect(mesh).toBeNull();
          return;
        }
        const { vertices, faces, exportPartRanges: ranges } = mesh!;
        expect([
          digest(vertices, [vertices.length / 3, 3], "float64"), digest(faces, [faces.length / 3, 3], "int64"),
          digest(ranges, [ranges.length / 4, 4], "int64"), mesh!.metadata.layered_mesh_stats,
        ]).toEqual(expected);
      });
    }
  });

  it.each(["at", "over"])("uses the size limit of templates (%s)", (name) => {
    const entry = meshes.index.signature[`signature_${name}`];
    const [, height, width] = entry.shape;
    const data = new Int8Array(height * width);
    for (const top of [0, 2050]) {
      data.fill(1, top * width, (top + 1) * width);
      for (let row = top; row < top + 2048; row++) data[row * width] = 1;
    }
    expect(digest(data, entry.shape, "int8")).toBe(entry.sha256);
    const mesh = buildLabeledSurfaceMesh({ data, shape: entry.shape, dtype: "int8" }, surfaceOptions(entry));
    meshes.expectMesh(mesh, entry.mesh);
  }, 60_000);

  // Not all outputs of upstream are closed: an edge where two voxels touch can keep four faces.
  it("is closed, oriented and has the right volume", () => {
    for (const name of ["ring_1", "checker_3d", "relief_contacts", "spiral", "templates", "one_voxel", "filled"]) {
      const entry = meshes.index.cases[name];
      const mesh = buildLabeledSurfaceMesh(meshes.array(entry.volume), surfaceOptions(entry))!;
      expectClosed(mesh, entry.mesh.metadata.layered_mesh_stats.source_voxel_count);
    }
  });

  it("keeps the orders of equal keys out of the result", () => {
    expect(meshes.index.tie_order).toMatchObject({ changed: 0, groups: { two: { changed: 0 }, four: { changed: 0 } } });
  });
});

describe("validateOutput", () => {
  it.each(Object.keys(validation.index.cases))("builds %s", (name) => {
    const source = meshes.index.cases[name];
    // validation.json is from ec3df716, which had a size limit. e31d78c8 gives the mesh of mesh.json here, too.
    const isAboveOldLimit = name === "strip_24898";
    const entry = isAboveOldLimit ? { mesh: source.mesh } : validation.index.cases[name];
    const tracker = new MemoryTracker();
    expectResult(entry, () => buildLabeledSurfaceMesh(meshes.array(source.volume),
      { ...surfaceOptions(source), validateOutput: true, reserve: tracker.reserve }), (mesh) => {
      (isAboveOldLimit ? meshes : validation).expectMesh(mesh, entry.mesh);
      expect(tracker.used).toBe(mesh === null ? 0
        : mesh.vertices.byteLength + mesh.faces.byteLength + mesh.exportPartRanges.byteLength);
    });
    if ("error" in entry) expect(tracker.used).toBe(0);
  });

  it.each(["all_2x2x2", "random_3x4x4"])("builds %s", (name) => {
    const all = meshes.array(meshes.index[name].volumes);
    const shape = all.shape.slice(1);
    const size = shape[0] * shape[1] * shape[2];
    expect(validation.index[name]).toHaveLength(all.shape[0]);
    validation.index[name].forEach((expected: Json, index: number) => {
      const data = all.data.slice(index * size, (index + 1) * size) as Int8Array;
      let result: Json;
      try {
        const mesh = buildLabeledSurfaceMesh({ data, shape, dtype: "int8" },
          { materialId: 1, heightPx: shape[1], validateOutput: true });
        result = mesh && [
          digest(mesh.vertices, [mesh.vertices.length / 3, 3], "float64"),
          digest(mesh.faces, [mesh.faces.length / 3, 3], "int64"), mesh.metadata.layered_mesh_stats,
        ];
      } catch (error) {
        result = [(error as Error).name, (error as Error).message];
      }
      expect([index, result]).toEqual([index, expected]);
    });
  });

  it.each(Object.keys(validation.index.large))("checks more than one block of faces (%s)", (name) => {
    const entry = validation.index.large[name];
    const volume = validation.array(entry.volume);
    const tracker = new MemoryTracker();
    expectResult(entry, () => buildLabeledSurfaceMesh(volume,
      { materialId: true, heightPx: volume.shape[1], validateOutput: true, reserve: tracker.reserve }), (mesh) => {
      validation.expectMesh(mesh, entry.mesh);
    });
    if ("error" in entry) expect(tracker.used).toBe(0);
  });

  it.each(validation.index.checks as Json[])("checks arrays: $name", (entry) => {
    const vertices = validation.array(entry.vertices).data as Float32Array;
    const faces = validation.array(entry.faces).data as Uint32Array;
    expectResult(entry, () => validateComponentArrays(vertices, faces, Number(validation.value(entry.expected))),
      (result) => expect(result).toBeUndefined());
  });

  it("passes the same types to isclose() as upstream", () => {
    const { vertices, faces } = buildLabeledSurfaceMesh({ data: Uint8Array.of(1), shape: [1, 1, 1], dtype: "int64" },
      { materialId: 1, heightPx: 1 })!;
    const typeOf = (value: unknown) => [value instanceof Float64Array ? "float64" : "float", Number(value)];
    for (const { scale, arguments: types, options } of new Fixture("boundary").index.isclose) {
      vi.mocked(npMath.isclose).mockClear();
      validateComponentArrays(Float32Array.from(vertices, (value) => value * scale), faces, scale ** 3);
      const [[a, b, { rtol, atol } = {}]] = vi.mocked(npMath.isclose).mock.calls;
      expect([typeOf(a)[0], typeOf(b)[0]]).toEqual(types);
      expect({ rtol: typeOf(rtol), atol: typeOf(atol) }).toEqual(options);
    }
  });

  it("checks whether edges are paired", () => {
    for (const { name, faces, result } of validation.index.paired) {
      expect([name, indexedFaceEdgesArePaired(validation.array(faces).data as Uint32Array)]).toEqual([name, result]);
    }
  });

  it("finds collisions between the audits of components", () => {
    const limit = LatticeFloat32Audit.MAX_EXACT_DOUBLED_COORDINATE;
    const audits = [0, 1, 2].map(() => new LatticeFloat32Audit());
    audits[0].observe(limit, 0, 0);
    audits[1].observe(limit, 0, 0);
    audits[2].observe(limit + 1, 0, 0); // the same float32 value
    audits[1].sourceContactNormalizedEdgeCount = 3;
    audits[0].merge(audits[1]);
    expect(audits[0].sourceContactNormalizedEdgeCount).toBe(3);
    expect(() => audits[0].merge(audits[2])).toThrow("collide in the float32");
  });

  it("releases everything when reserve() fails", () => {
    const entry = meshes.index.cases.noise_8_materials;
    const build = (reserve: (bytes: number) => void) => buildLabeledSurfaceMesh(meshes.array(entry.volume),
      { ...surfaceOptions(entry), validateOutput: true, reserve });
    let calls = 0;
    const isValid = !("error" in validation.index.cases.noise_8_materials);
    try {
      build((bytes) => {
        if (bytes > 0) calls++;
      });
    } catch (error) {
      if (isValid) throw error;
    }
    expect(calls).toBeGreaterThan(5);
    for (let failing = 1; failing <= calls; failing += Math.ceil(calls / 40)) {
      const failure = new MemoryError("reserve");
      let used = 0;
      let call = 0;
      expect(() => build((bytes) => {
        if (bytes > 0 && ++call === failing) throw failure;
        used += bytes;
      })).toThrow(failure);
      expect(used).toBe(0);
    }
  });
});

describe("memory accounting", () => {
  it("passes on every reserve() error and releases everything", () => {
    const entry = meshes.index.cases.noise_8_materials;
    const volume = meshes.array(entry.volume);
    const before = digest(volume.data as Int8Array, volume.shape, "int8");
    let calls = 0;
    buildLabeledSurfaceMesh(volume, { ...surfaceOptions(entry), reserve: (bytes) => {
      expect(Number.isSafeInteger(bytes) && bytes !== 0).toBe(true);
      if (bytes > 0) calls++;
    } });
    expect(calls).toBeGreaterThan(50);
    for (let failing = 1; failing <= calls; failing += Math.ceil(calls / 60)) {
      const failure = new MemoryError("reserve");
      let used = 0;
      let call = 0;
      let error: unknown = null;
      try {
        buildLabeledSurfaceMesh(volume, { ...surfaceOptions(entry), reserve: (bytes) => {
          if (bytes > 0 && ++call === failing) throw failure;
          used += bytes;
        } });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBe(failure);
      expect(call).toBe(failing);
      expect(used).toBe(0);
    }
    expect(digest(volume.data as Int8Array, volume.shape, "int8")).toBe(before);
  });

  it("only converts failed allocations, and releases each array once", () => {
    const tracker = new MemoryTracker();
    const allocations = new ReservedArrays(tracker.reserve);
    const array = allocations.create(Int32Array, 10);
    expect(tracker.used).toBe(40);
    const larger = allocations.create(Int32Array, 20);
    allocations.release(array);
    expect([tracker.used, tracker.peak]).toEqual([80, 120]);
    class Failing extends Uint8Array {
      constructor(_length: number) {
        super(0);
        throw new RangeError("Array buffer allocation failed");
      }
    }
    class Broken extends Uint8Array {
      constructor(_length: number) {
        super(0);
        throw new TypeError("bug");
      }
    }
    expect(() => allocations.create(Failing as unknown as Uint8ArrayConstructor, 7)).toThrow(MemoryError);
    expect(() => allocations.create(Broken as unknown as Uint8ArrayConstructor, 7)).toThrow(TypeError);
    expect(() => allocations.create(Float64Array, Number.MAX_SAFE_INTEGER)).toThrow(MemoryError);
    expect(tracker.used).toBe(80);
    allocations.release(larger);
    allocations.release(larger);
    allocations.release(new Uint8Array(3));
    allocations.releaseAll();
    expect(tracker.used).toBe(0);
    const first = new ReservedArrays(tracker.reserve);
    const second = new ReservedArrays(tracker.reserve);
    const handed = first.create(Uint8Array, 5);
    first.keep(handed);
    second.adopt(handed);
    second.adopt(handed);
    first.releaseAll();
    expect(tracker.used).toBe(5);
    second.releaseAll();
    expect(tracker.used).toBe(0);
  });

  it("keeps the original error when reserve() wrongly throws for a release", () => {
    const reserve = (bytes: number): void => {
      if (bytes < 0) throw new Error("not allowed");
    };
    const arrays = new ReservedArrays(reserve);
    arrays.create(Uint8Array, 4);
    arrays.create(Uint8Array, 4);
    expect(() => arrays.releaseAll()).not.toThrow();
  });
});
