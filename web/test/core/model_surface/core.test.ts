// SPDX-License-Identifier: AGPL-3.0-only
// core/model_surface/{loader,cleanup,validation,selection,footprint,serialization} against upstream
// (tests/fixtures/model_surface/core, tools/oracle/gen_model_surface.py).
//
// Rules, written before the port (see rules.ts):
// - E: loader summaries, loaded vertices, faces, face normals and face areas (Object.is), selections,
//   candidate lists with their footprints, face maps, shell analyses, KD-tree pairs, serialization results, candidate ids, error classes and texts.
// - N: solids from prepare_model_surface_mesh_for_boolean and prepare_surface_base_for_export, and the
//   retriangulated seam: watertight, is_volume, volume (relative 1e-9), bounds (1e-9 mm), face components,
//   cavities and genus. Also equal: whether vertices are float32-exact, the count of zero-area faces, the
//   face colours and the scalar metadata. The retriangulated faces are compared exactly (E).
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { CKDTree } from "../../../src/lib/kdtree.ts";
import { loadNpz } from "../../../src/lib/npy.ts";
import { Trimesh } from "../../../src/lib/trimesh.ts";
import { areaFaces, checkWatertight, faceComponents, faceNormals, isVolume, meshVolume, submesh } from "../../../src/lib/trimesh_ops.ts";
import { initGeos } from "../../../src/wasm/geos.ts";
import { Manifold, initManifold } from "../../../src/wasm/manifold.ts";
import { analyzeClosedShells } from "../../../src/core/model_surface/cleanup.ts";
import { buildSurfaceFootprint, groupedSurfaceCandidate } from "../../../src/core/model_surface/footprint.ts";
import { loadModelSurfaceMesh } from "../../../src/core/model_surface/loader.ts";
import {
  faceIndexFromSurfaceCandidateId, listPlanarSurfaceCandidates, selectPlanarComponent, surfaceCandidateId,
} from "../../../src/core/model_surface/selection.ts";
import {
  surfaceFootprintFromPayload, surfacePlacementFromPayload,
} from "../../../src/core/model_surface/serialization.ts";
import {
  prepareModelSurfaceMeshForBoolean, prepareSurfaceBaseForExport, retriangulateCollinearFaces,
  validateModelSurfaceMeshForBoolean,
} from "../../../src/core/model_surface/validation.ts";
import { boundsMatch, volumeMatches } from "./rules.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;
const root = new URL("../../../../tests/fixtures/model_surface/core/", import.meta.url);
const expected: Json = JSON.parse(readFileSync(new URL("core.json", root), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(new URL("core.npz", root))));
const array = (key: string): ArrayLike<number> => {
  const data = npz.get(key).data as ArrayLike<number | bigint>;
  return Array.from(data, Number);
};
const PATH = "{path}";

/** `{"value": ...}` or `{"error": [class, text]}`, like outcome() of the generator. */
function outcome(run: () => unknown): Json {
  try {
    const value = run();
    return { value: value === undefined ? null : value };
  } catch (error) {
    if (!(error instanceof Error) || error.constructor === Error || error instanceof TypeError ||
      error instanceof RangeError || error instanceof ReferenceError) throw error;
    return { error: [error.name, error.message] };
  }
}

function solidMetrics(mesh: Trimesh): Json {
  const parts = submesh(mesh, faceComponents(mesh, 1), false);
  let genus: number | null = null;
  let status = "error";
  try {
    const solid = Manifold.fromMesh64(Float64Array.from(mesh.vertices), Uint32Array.from(mesh.faces));
    status = solid.status();
    if (status === "NoError") genus = solid.genus();
    solid.delete();
  } catch {
    status = "error";
  }
  return {
    volume: meshVolume(mesh),
    is_watertight: checkWatertight(mesh).isWatertight,
    is_volume: isVolume(mesh),
    bounds: Array.from(mesh.bounds ?? []),
    components: parts.length,
    cavities: parts.filter((part) => meshVolume(part) < 0).length,
    genus,
    manifold_status: status,
    metadata: Object.fromEntries(Object.entries(mesh.metadata).filter(([, value]) =>
      ["string", "number", "boolean"].includes(typeof value))),
  };
}

function expectMetrics(actual: Json, wanted: Json): void {
  if (wanted.error) {
    expect(actual.error).toEqual(wanted.error);
    return;
  }
  expect(actual.error).toBeUndefined();
  const a = actual.value;
  const b = wanted.value;
  expect(volumeMatches(a.volume, b.volume), `volume ${a.volume} vs ${b.volume}`).toBe(true);
  expect(boundsMatch(a.bounds, b.bounds), `bounds ${a.bounds} vs ${b.bounds}`).toBe(true);
  const strip = ({ volume: _v, bounds: _b, ...rest }: Json) => rest;
  expect(strip(a)).toEqual(strip(b));
}

function exact(actual: ArrayLike<number>, wanted: ArrayLike<number>): boolean {
  return actual.length === wanted.length && Array.from(actual).every((value, index) => Object.is(value, wanted[index]));
}

beforeAll(async () => {
  await initGeos();
  await initManifold();
});

const models = (expected.models as Json[]);

describe.each(models.map((model) => [model.name, model] as const))("%s", (name, model) => {
  const load = () => {
    const path = `${PATH}/${name}`;
    let data: Uint8Array | null = null;
    try {
      data = new Uint8Array(readFileSync(new URL(`models/${name}`, root)));
    } catch {
      data = null;
    }
    return loadModelSurfaceMesh(path, data);
  };

  it("loads", () => {
    const result = outcome(() => load().summary);
    expect(result).toEqual(model.load);
  });

  if (!model.load.value) return;
  const key = name.replace(/\./g, "_");

  it("has the same vertices, faces, normals and areas", () => {
    const { mesh } = load();
    expect(exact(mesh.vertices, array(`${key}_vertices`))).toBe(true);
    expect(exact(mesh.faces, array(`${key}_faces`))).toBe(true);
    expect(exact(faceNormals(mesh), array(`${key}_face_normals`))).toBe(true);
    expect(exact(areaFaces(mesh), array(`${key}_area_faces`))).toBe(true);
    const { originalToCleanedFaceMap: map, cleanedToOriginalFaceMap: back } = load();
    expect(exact(map, array(`${key}_face_map`))).toBe(true);
    expect(Array.from(back, (face) => map[face])).toEqual(Array.from(back, (_, index) => index));
  });

  it("analyzes the shells", () => {
    const result = outcome(() => {
      const analysis = analyzeClosedShells(load().mesh);
      return {
        status: analysis.status,
        components: analysis.components.map((component) => component.length),
        signed_volumes: analysis.signedVolumes,
        depths: analysis.depths,
        groups: analysis.groups.map((group) => ({
          shell_indices: group.shellIndices, has_partial_intersection: group.hasPartialIntersection,
          has_containment: group.hasContainment, has_failure: group.hasFailure, needs_union: group.needsUnion,
        })),
      };
    });
    expect(result).toEqual(model.shells);
  });

  it("selects planar components", () => {
    const { mesh } = load();
    for (const [seed, wanted] of Object.entries(model.select as Json)) {
      expect(outcome(() => selectPlanarComponent(mesh, Number(seed))), `seed ${seed}`).toEqual(wanted);
    }
    const last = Math.max(...Object.keys(model.select).map(Number).filter((seed) => seed < mesh.faceCount));
    expect(outcome(() => selectPlanarComponent(mesh, last, { angleToleranceDeg: 0.0, planeToleranceMm: 0.0 })))
      .toEqual(model.select_tight);
    expect(outcome(() => selectPlanarComponent(mesh, 0, { minAreaMm2: 150.0 }))).toEqual(model.select_minimum);
  });

  it("lists candidates with footprints", () => {
    const { mesh, cleanedToOriginalFaceMap } = load();
    const list = () => listPlanarSurfaceCandidates(mesh, { cleanedToOriginalFaceMap });
    expect(outcome(list)).toEqual(model.candidates);
    if (model.grouped) {
      const candidates = list();
      expect(candidates.map((candidate) => outcome(() => groupedSurfaceCandidate(candidate, candidates))))
        .toEqual(model.grouped);
    }
    expect(outcome(() => listPlanarSurfaceCandidates(mesh, { minAreaMm2: 0.0, maxCandidates: 3 })))
      .toEqual(model.candidates_small);
    expect(outcome(() => buildSurfaceFootprint(mesh, []))).toEqual(model.footprint_empty);
  });

  it.each(Object.entries((model.tolerances ?? {}) as Json))("selects with %s tolerances", (_label, item) => {
    const { mesh } = load();
    const { options: { angle_tolerance_deg: angleToleranceDeg, plane_tolerance_mm: planeToleranceMm } } = item as Json;
    const options = { angleToleranceDeg, planeToleranceMm };
    for (const [seed, wanted] of Object.entries((item as Json).select)) {
      expect(outcome(() => selectPlanarComponent(mesh, Number(seed), options)), `seed ${seed}`).toEqual(wanted);
    }
    expect(outcome(() => listPlanarSurfaceCandidates(mesh, { maxCandidates: 20, ...options }).map((candidate) => ({
      id: candidate.id, face_indices: candidate.face_indices, normal: candidate.normal,
      plane_origin: candidate.plane_origin, area_mm2: candidate.area_mm2, hole_count: candidate.footprint.hole_count,
    })))).toEqual((item as Json).candidates);
  });

  it("validates and prepares for booleans (N)", () => {
    const { mesh } = load();
    expect(outcome(() => validateModelSurfaceMeshForBoolean(mesh))).toEqual(model.validate);
    expectMetrics(outcome(() => solidMetrics(prepareModelSurfaceMeshForBoolean(mesh))), model.prepare);
    expectMetrics(outcome(() => solidMetrics(prepareModelSurfaceMeshForBoolean(load().mesh, { takeOwnership: true }))),
      model.prepare_owned);
  });

  it("prepares the base for export (N)", () => {
    const source = load().mesh.copy();
    source.metadata.name = "surface_base";
    source.metadata.bambu_material_name = "PLA Basic";
    source.visual.faceColors = Uint8Array.of(12, 34, 56, 255);
    const result = outcome(() => {
      const prepared = prepareSurfaceBaseForExport(source);
      const metrics = solidMetrics(prepared);
      metrics.float32_exact = Array.from(prepared.vertices).every((value) => Math.fround(value) === value);
      metrics.zero_area_faces = areaFaces(prepared).filter((value) => value === 0).length;
      const colors = prepared.visual.faceColors;
      const unique = new Map<string, number[]>();
      for (let index = 0; index < colors.length; index += 4) {
        const row = Array.from(colors.subarray(index, index + 4));
        unique.set(row.join(), row);
      }
      metrics.face_colors = [...unique.values()].sort((a, b) => a.join().localeCompare(b.join()));
      return metrics;
    });
    expectMetrics(result, model.export);
  });
});

describe("retriangulate collinear faces", () => {
  it("matches (N, faces E)", () => {
    const { input_vertices: vertices, input_faces: faces, metrics, faces: wantedFaces } = expected.retriangulate;
    const mesh = () => new Trimesh(Float64Array.from(vertices.flat()), Uint32Array.from(faces.flat()));
    expectMetrics(outcome(() => solidMetrics(retriangulateCollinearFaces(mesh()))), metrics);
    expect(Array.from(retriangulateCollinearFaces(mesh()).faces)).toEqual(wantedFaces.flat());
  });
});

describe("serialization", () => {
  it.each((expected.serialization as Json[]).map((item) => [item.name, item] as const))("footprint %s", (_name, item) => {
    expect(outcome(() => surfaceFootprintFromPayload(item.payload))).toEqual(item.result);
  });
  it.each((expected.placements as Json[]).map((item) => [item.name, item] as const))("placement %s", (_name, item) => {
    expect(outcome(() => surfacePlacementFromPayload(item.payload))).toEqual(item.result);
  });
});

describe("candidate ids", () => {
  it("decodes and encodes", () => {
    for (const [id, wanted] of Object.entries(expected.candidate_ids as Json)) {
      expect(outcome(() => faceIndexFromSurfaceCandidateId(id)), id).toEqual(wanted);
    }
    expect([0, 7, 254].map(surfaceCandidateId)).toEqual(expected.surface_candidate_id);
  });
});

describe("KD-tree pairs", () => {
  it.each(Object.entries(expected.pairs as Record<string, number>))("%s", (name, radius) => {
    const tree = new CKDTree(Float64Array.from(array(`pairs_${name}_points`)));
    const wanted = array(`pairs_${name}`);
    expect(exact(tree.queryPairs(radius)!, wanted)).toBe(true);
    const count = wanted.length / 2;
    expect(tree.queryPairs(radius, count)).toHaveLength(wanted.length);
    if (count > 0) expect(tree.queryPairs(radius, count - 1)).toBeNull();
  });
});
