// SPDX-License-Identifier: AGPL-3.0-only
// core/model_surface/{assembly,pipeline} against upstream (tests/fixtures/model_surface/assembly,
// tools/oracle/gen_model_surface_assembly.py).
//
// Rules, written before the port (see rules.ts):
// - N, for every part of every overlay scene: watertight, is_volume, volume (relative 1e-9), bounds
//   (1e-9 mm), face components, cavities and the Manifold genus and status.
// - Exact: part names and their order, slot names, preview colours, project slot names, material types,
//   the scalar scene and part metadata, face colours, the footprints used, identity results, error classes
//   and error texts. Also exact: available depths and embedment errors.
// - Cutter reaches: 1e-12 mm. Upstream limits the exact height by the same height from a second formula
//   (einsum), which changes the last bits; the reach is only how far the cutter extends into the air.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { openFileWriter } from "../../../src/engine/storage.ts";
import { Scene, Trimesh } from "../../../src/lib/trimesh.ts";
import { checkWatertight, faceComponents, isVolume, meshVolume, submesh } from "../../../src/lib/trimesh_ops.ts";
import { Polygon, fromWkb, initGeos } from "../../../src/wasm/geos.ts";
import { initImageCodec } from "../../../src/wasm/imagecodec.ts";
import { Manifold, initManifold } from "../../../src/wasm/manifold.ts";
import {
  type OverlaySceneResult, applyModelTransformToOverlayScene, buildEmbeddedOverlayScene, cutSurfacePocket,
  orientOverlaySceneForPrint,
} from "../../../src/core/model_surface/assembly.ts";
import { loadModelSurfaceMesh } from "../../../src/core/model_surface/loader.ts";
import { buildSurfaceOverlayScene } from "../../../src/core/model_surface/pipeline.ts";
import { listPlanarSurfaceCandidates } from "../../../src/core/model_surface/selection.ts";
import {
  availableSurfaceDepthMm, cutterOutwardReachMm, validatePatternComponentEmbedment,
} from "../../../src/core/model_surface/surface_depth.ts";
import type { SurfaceFootprint } from "../../../src/core/model_surface/types.ts";
import { installMachineRegistry } from "../../support/threemf_package.ts";
import { boundsMatch, volumeMatches } from "./rules.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;
const fixtures = new URL("../../../../tests/fixtures/", import.meta.url);
const expected: Json = JSON.parse(readFileSync(new URL("model_surface/assembly/assembly.json", fixtures), "utf8"));

function outcome<T>(run: () => T): Json {
  try {
    return { value: run() };
  } catch (error) {
    if (!(error instanceof Error) || error.constructor === Error || error instanceof TypeError ||
      error instanceof RangeError || error instanceof ReferenceError) throw error;
    return { error: [error.name, error.message] };
  }
}

async function outcomeAsync<T>(run: () => Promise<T>): Promise<Json> {
  try {
    return { value: await run() };
  } catch (error) {
    if (!(error instanceof Error) || error.constructor === Error || error instanceof TypeError ||
      error instanceof RangeError || error instanceof ReferenceError) throw error;
    return { error: [error.name, error.message] };
  }
}

const isScalar = (value: unknown): boolean => ["string", "number", "boolean"].includes(typeof value);
function scalarMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(metadata).filter(([, value]) =>
    isScalar(value) || (Array.isArray(value) && value.every((item) => typeof item === "string" || typeof item === "number"))));
}

function partMetrics(mesh: Trimesh): Json {
  const parts = submesh(mesh, faceComponents(mesh, 1), false);
  const solid = Manifold.fromMesh64(Float64Array.from(mesh.vertices), Uint32Array.from(mesh.faces));
  const status = solid.status();
  const genus = status === "NoError" ? solid.genus() : null;
  solid.delete();
  const colors = mesh.visual.faceColors;
  const unique = new Map<string, number[]>();
  for (let index = 0; index < colors.length; index += 4) {
    const row = Array.from(colors.subarray(index, index + 4));
    unique.set(row.join(), row);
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
    face_colors: [...unique.values()].sort((a, b) => {
      for (let i = 0; i < 4; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
      return 0;
    }),
    metadata: scalarMetadata(mesh.metadata),
  };
}

function overlaySummary(result: OverlaySceneResult): Json {
  return {
    slot_names: [...result.slotNames],
    preview_colors: [...result.previewColors].map(([name, rgb]) => [name, [...rgb]]),
    project_slot_names: result.projectSlotNames,
    geometry_names: [...result.scene.geometry.keys()],
    metadata: scalarMetadata(result.scene.metadata),
    material_types: Object.fromEntries((result.scene.metadata.material_types as Map<string, unknown> | undefined) ?? []),
    parts: Object.fromEntries([...result.scene.geometry].map(([name, mesh]) => [name, partMetrics(mesh)])),
  };
}

function expectPart(actual: Json, wanted: Json, label: string): void {
  expect(volumeMatches(actual.volume, wanted.volume), `${label} volume ${actual.volume} vs ${wanted.volume}`).toBe(true);
  expect(boundsMatch(actual.bounds, wanted.bounds), `${label} bounds ${actual.bounds} vs ${wanted.bounds}`).toBe(true);
  const strip = ({ volume: _v, bounds: _b, ...rest }: Json) => rest;
  expect(strip(actual), label).toEqual(strip(wanted));
}

function expectSummary(actual: Json, wanted: Json, label: string): void {
  const { parts: actualParts, ...actualRest } = actual;
  const { parts: wantedParts, ...wantedRest } = wanted;
  expect(actualRest, label).toEqual(wantedRest);
  expect(Object.keys(actualParts)).toEqual(Object.keys(wantedParts));
  for (const name of Object.keys(wantedParts)) expectPart(actualParts[name], wantedParts[name], `${label}/${name}`);
}

function expectOutcome(actual: Json, wanted: Json, compare: (a: Json, b: Json) => void): void {
  if (wanted.error) {
    expect(actual.error).toEqual(wanted.error);
    return;
  }
  expect(actual.error).toBeUndefined();
  compare(actual.value, wanted.value);
}

const load = (path: string): Trimesh =>
  loadModelSurfaceMesh(path, new Uint8Array(readFileSync(new URL(path, fixtures)))).mesh;

function topFootprint(mesh: Trimesh): SurfaceFootprint {
  const found = listPlanarSurfaceCandidates(mesh).find((candidate) => candidate.normal[2] > 0.99);
  if (!found) throw new Error("no upward candidate");
  return found.footprint;
}

function sideFootprint(mesh: Trimesh): SurfaceFootprint {
  const found = listPlanarSurfaceCandidates(mesh).find((candidate) => Math.abs(candidate.normal[2]) < 0.01);
  if (!found) throw new Error("no side candidate");
  return found.footprint;
}

/** `trimesh.creation.box(bounds=...)` with face colours and a name (its metadata has shape "box"). */
function boxMesh(lo: number[], hi: number[], color: number[], name: string): Trimesh {
  const [x0, y0, z0] = lo as [number, number, number];
  const [x1, y1, z1] = hi as [number, number, number];
  const vertices = Float64Array.of(
    x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
  );
  const faces = Uint32Array.of(0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7);
  const mesh = new Trimesh(vertices, faces, { shape: "box", name });
  mesh.visual.faceColors = Uint8Array.from(color);
  return mesh;
}

function patternScene(withMetadata = true): Scene {
  const scene = new Scene();
  scene.addGeometry(boxMesh([0, 0, 0], [6.0, 4.0, 0.24], [200, 30, 40, 255], "Red"), "Red", "Red");
  scene.addGeometry(boxMesh([6.0, 0, 0], [10.0, 5.0, 0.4], [20, 40, 210, 255], "Blue"), "Blue", "Blue");
  if (withMetadata) {
    scene.metadata.model_surface_display_z_bounds_mm = [0.0, 0.4];
    scene.metadata.model_surface_display_layer_heights_mm = [0.08, 0.08, 0.08, 0.08, 0.08];
    scene.metadata.model_surface_logical_xy_bounds_mm = [0.0, 0.0, 10.0, 5.0];
  }
  return scene;
}

const CORE = "model_surface/core/models/";
/** Storage paths are one directory and a name: the fixture directory becomes a flat directory name. */
const storagePath = (path: string): string => {
  const cut = path.lastIndexOf("/");
  return `${path.slice(0, cut).replace(/[^\w.-]/g, "_")}/${path.slice(cut + 1)}`;
};

beforeAll(async () => {
  await initGeos();
  await initManifold();
  await initImageCodec();
  installMachineRegistry();
  for (const directory of ["common/luts/", "common/images/", "common/svg/", CORE, "model_surface/assembly/models/"]) {
    const url = new URL(directory, fixtures);
    for (const file of readdirSync(url)) {
      const writer = await openFileWriter(storagePath(`${directory}${file}`));
      writer.write(new Uint8Array(readFileSync(new URL(file, url))));
      await writer.close();
    }
  }
});

const assemblyCase = (name: string): Json => (expected.assembly as Json[]).find((item) => item.name === name);
const SPECS: [string, string, (mesh: Trimesh) => SurfaceFootprint, Json][] = [
  ["cube_top", "cube_binary.stl", topFootprint, {}],
  ["cube_side", "cube_binary.stl", sideFootprint, {}],
  ["frame_hole_top", "frame_hole.stl", topFootprint, {}],
  ["cavity_top", "cavity.stl", topFootprint, {}],
  ["cube_uncut", "cube_binary.stl", topFootprint, { allowUncutBase: true }],
  ["cube_plain_scene", "cube_binary.stl", topFootprint, { plain: true }],
  ["cube_zero_depth", "cube_binary.stl", topFootprint, { pocket: 0.0 }],
];

describe("assembly", () => {
  it.each(SPECS)("%s", (name, model, pick, options) => {
    const actual = outcome(() => {
      const mesh = load(CORE + model);
      const footprint = pick(mesh);
      const result = buildEmbeddedOverlayScene({
        baseMesh: mesh, patternScene: patternScene(!options.plain), footprint, pocketDepthMm: options.pocket ?? 0.4,
        baseSlotName: "surface_base", baseColor: [245, 245, 245], allowUncutBase: options.allowUncutBase ?? false,
      });
      const embedded = overlaySummary(result);
      const rotated = applyModelTransformToOverlayScene(result, { rotation_deg: { x: 15.0, y: "-20", z: 33.5 } });
      return {
        footprint,
        embedded,
        rotated: overlaySummary(rotated),
        oriented_down: overlaySummary(orientOverlaySceneForPrint(rotated, "Down")),
        oriented_up_same: orientOverlaySceneForPrint(rotated, "up") === rotated,
        identity_same: applyModelTransformToOverlayScene(result, { rotation_deg: { x: 0, y: 1e-10 } }) === result,
      };
    });
    expectOutcome(actual, assemblyCase(name).result, (a, b) => {
      expect(a.footprint).toEqual(b.footprint);
      for (const key of ["embedded", "rotated", "oriented_down"]) expectSummary(a[key], b[key], `${name}/${key}`);
      expect([a.oriented_up_same, a.identity_same]).toEqual([b.oriented_up_same, b.identity_same]);
    });
  });

  it("transform errors", () => {
    const mesh = load(`${CORE}cube_binary.stl`);
    const result = buildEmbeddedOverlayScene({
      baseMesh: mesh, patternScene: patternScene(), footprint: topFootprint(mesh), pocketDepthMm: 0.4,
      baseSlotName: "surface_base", baseColor: [1, 2, 3],
    });
    const actual = {
      not_object: outcome(() => applyModelTransformToOverlayScene(result, { rotation_deg: [1] })),
      not_number: outcome(() => applyModelTransformToOverlayScene(result, { rotation_deg: { x: "abc" } })),
      none_value: outcome(() => applyModelTransformToOverlayScene(result, { rotation_deg: { x: null } })),
      bad_face: outcome(() => orientOverlaySceneForPrint(result, "sideways")),
    };
    expect(actual).toEqual(assemblyCase("transform_errors").result.value);
  });

  it("thin plate", () => {
    const actual = outcome(() => {
      const mesh = load("model_surface/assembly/models/thin_plate.stl");
      return overlaySummary(buildEmbeddedOverlayScene({
        baseMesh: mesh, patternScene: patternScene(), footprint: topFootprint(mesh), pocketDepthMm: 0.4,
        baseSlotName: "surface_base", baseColor: [1, 2, 3],
      }));
    });
    expectOutcome(actual, assemblyCase("thin_plate").result, (a, b) => expectSummary(a, b, "thin_plate"));
  });

  it("cut_surface_pocket", () => {
    const actual = outcome(() => {
      const mesh = load(`${CORE}frame_hole.stl`);
      return partMetrics(cutSurfacePocket(mesh, topFootprint(mesh), { pocketDepthMm: 0.6 }));
    });
    expectOutcome(actual, assemblyCase("cut_surface_pocket").result, (a, b) => expectPart(a, b, "pocket"));
  });
});

describe("available depth", () => {
  const candidatesOf = (mesh: Trimesh, { tolerances }: Json) => listPlanarSurfaceCandidates(mesh, {
    angleToleranceDeg: tolerances.angle_tolerance_deg, planeToleranceMm: tolerances.plane_tolerance_mm,
  });

  it.each((expected.depth as Json[]).map((item) => [item.name, item] as const))("%s", (_name, item) => {
    const mesh = load(item.model);
    const candidates = candidatesOf(mesh, item);
    item.results.forEach((wanted: Json, index: number) => {
      const { footprint } = candidates.find(({ id }) => id === wanted.id)!;
      const polygon = wanted.polygon === null ? null : fromWkb(wanted.polygon as string);
      const target = polygon ?? new Polygon(footprint.outer, footprint.holes);
      expect(Math.abs(cutterOutwardReachMm(mesh, footprint, target, 0.4) - wanted.reach.value)).toBeLessThan(1e-12);
      expect({
        embedment: outcome(() => validatePatternComponentEmbedment(mesh, footprint, target, 0.4) ?? null),
        depth: outcome(() => availableSurfaceDepthMm(mesh, footprint, { pocketDepthMm: 0.4, polygon })),
      }, `${wanted.id} ${index}`).toEqual({ embedment: wanted.embedment, depth: wanted.depth });
    });
  });

  it.each((expected.depth as Json[]).map((item) => [item.name, item] as const))("%s: embedded scene (N)", (name, item) => {
    const mesh = load(item.model);
    const actual = outcome(() => overlaySummary(buildEmbeddedOverlayScene({
      baseMesh: mesh, patternScene: patternScene(), footprint: candidatesOf(mesh, item)[0]!.footprint,
      pocketDepthMm: 0.4, baseSlotName: "surface_base", baseColor: [1, 2, 3],
    })));
    expectOutcome(actual, item.result, (a, b) => expectSummary(a, b, name));
  });
});

describe("pipeline", () => {
  it.each((expected.pipeline as Json[]).map((item) => [item.name, item] as const))("%s", async (name, item) => {
    const actual = await outcomeAsync(async () => {
      const footprint = topFootprint(load(item.model));
      return overlaySummary(await buildSurfaceOverlayScene({
        modelPath: storagePath(item.model),
        artworkImagePath: storagePath(item.image),
        lutPath: storagePath(item.lut),
        converterParams: item.converter_params,
        footprint,
        pocketDepthMm: 0.4,
        modelTransform: item.model_transform,
      }));
    });
    expectOutcome(actual, item.result, (a, b) => expectSummary(a, b, name));
  }, 300_000);
});
