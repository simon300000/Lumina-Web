// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares vector_engine/mesh.ts (VectorProcessor.build_mesh) with upstream, using the
 * references of tools/oracle/gen_vector_build_mesh.py (API defaults for an SVG) and
 * gen_vector_build_mesh_options.py (relief, coating, fridge magnets, outline frame, separate backing,
 * face up, short recipes, 5-Color Extended).
 *
 * Acceptance, fixed before the first comparison (tolerances.json mesh_vertices_mm):
 * - The analysis is read from the fixture; the lumina-svg-core calls are replayed and
 *   their arguments are exactly the same; resolve_structure_plan is replayed from its
 *   recorded result for the same outline width, and each case runs again with
 *   vector_structure.resolveStructurePlan.
 * - Per material, in scene order: name, mesh name, face colour, vertex and face counts,
 *   watertight and winding flags are E; the sorted float32 vertices and the index-free
 *   sorted float32 triangles are E; bounds are E as float64.
 * - Volume and area are summed in another order: relative 1e-12.
 * - The prepared runs and the frame bands of a relief, and the print role of a mesh are E.
 * - The layered coordinate domain and errors (type and message) are E.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { loadAndValidate } from "../../src/core/heightmap_loader.ts";
import type { FrameBand } from "../../src/core/outline_backing_policy.ts";
import { SvgCoordinateDomain, type PrintGridKernel } from "../../src/core/svg_coordinate_domain.ts";
import { VectorAnalysis, type MatchedShape } from "../../src/core/vector_engine/analysis.ts";
import { type StructurePlan, buildMesh, prepareReliefRuns, reliefFrameBands } from "../../src/core/vector_engine/mesh.ts";
import { VectorProcessor } from "../../src/core/vector_engine/processor.ts";
import { ValueError } from "../../src/engine/errors.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import type { Trimesh } from "../../src/lib/trimesh.ts";
import * as ops from "../../src/lib/trimesh_ops.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import * as g from "../../src/wasm/geos.ts";
import { readJson, readNpz, readPool } from "../wasm/geos_fixtures.ts";

const SUM_TOLERANCE = 1e-12;
const root = "../vector_build_mesh/";
const optionsRoot = "../vector_build_mesh_options/";

interface Call { name: string; units: number | null; input: number[][][]; output?: [number[], number[][]][][]; error?: [string, string] }
interface Material {
  name: string; mesh_name: string; vertex_count: number; face_count: number;
  sorted_vertices_f32: string; sorted_triangles_f32: string; bounds: number[];
  watertight: boolean; winding: boolean; volume: number; area: number; face_color: number[];
  print_role: string | null;
}
interface Shape { geometry: number; recipe: number[]; print_geometry?: number; svg_print_grid_mm?: number }
interface Settings {
  svg: string; lut: string; color_mode: string; structure: string; thickness_mm: number;
  processor: Record<string, unknown>; build: Record<string, unknown>; merge: boolean;
}
interface Case {
  name: string;
  settings?: Settings;
  preview_colors_after?: Record<string, number[]>;
  analysis: {
    matched_shapes: Shape[]; clipped_shapes: number[]; silhouette: number | null; scale_factor: number;
    bbox: [number, number, number, number]; slot_names: string[]; num_channels: number; num_layers: number;
    preview_colors: Record<string, number[]>; svg_coordinate_domain: Record<string, unknown> | null;
    /** height_identity_rgb of each matched shape (option cases only; relief reads it). */
    shape_colors?: number[][];
  };
  calls: Call[];
  prepared?: { shapes: [number, number, [number, [number, number][]][]][]; frame_bands: [number, number, string][] };
  structure_plans: { outline_width_mm: number; inner_outline_width_mm: number | null; body: number; envelope: number; outline: number; mm_per_unit: number }[];
  materials?: Material[];
  scene_domain?: Record<string, unknown>;
  error?: [string, string];
}

const fixture = readJson<{ cases: Case[] }>(`${root}cases.json`);
const optionsFixture = readJson<{ cases: Case[] }>(`${optionsRoot}cases.json`);
/** Storage path of the fixture heightmap (storage paths are "directory/name"). */
const HEIGHTMAP = "heightmaps/vector_relief.png";
const COATING = { name: "Coating", materialType: "PLA", rgb: [200, 200, 200] as const };

beforeAll(async () => {
  await Promise.all([g.initGeos(), initEarcut()]);
  const writer = await openFileWriter(HEIGHTMAP);
  writer.write(new Uint8Array(readFileSync(new URL("../../../tests/fixtures/common/images/heightmap.png", import.meta.url))));
  await writer.close();
});

function replayKernel(calls: readonly Call[]): { kernel: PrintGridKernel; used: () => number } {
  let next = 0;
  const answer = (name: string, regions: readonly (readonly Float64Array[])[], units: number | null) => {
    const call = calls[next++]!;
    expect([name, units, regions.map((rings) => rings.map((ring) => [...ring]))]).toEqual([call.name, call.units, call.input]);
    if (call.error) throw new ValueError(call.error[1]);
    return call.output!.map((region) =>
      region.map(([shell, holes]) => [Float64Array.from(shell), holes.map((hole) => Float64Array.from(hole))] as [Float64Array, Float64Array[]]));
  };
  return {
    kernel: {
      projectRegionsToGrid: (regions, units) => answer("project", regions, units),
      canonicalizeGridRegions: (regions) => answer("canonicalize", regions, null),
    },
    used: () => next,
  };
}

function analysisOf(c: Case, pool: g.MaybeGeometry[]): VectorAnalysis {
  const a = c.analysis;
  const geometry = (index: number) => pool[index]!;
  const domain = a.svg_coordinate_domain;
  const matched = a.matched_shapes.map((shape, index) => ({
    ...(a.shape_colors ? { height_identity_rgb: a.shape_colors[index] } : {}),
    geometry: geometry(shape.geometry), recipe: shape.recipe, color: [0, 0, 0], draw_order: 0,
    ...(shape.print_geometry !== undefined ? { print_geometry: geometry(shape.print_geometry) } : {}),
    ...(shape.svg_print_grid_mm !== undefined ? { svg_print_grid_mm: shape.svg_print_grid_mm } : {}),
  }) as unknown as MatchedShape);
  const previewColors = new Map<number | string, number[]>(
    Object.entries(a.preview_colors).map(([key, value]) => [/^\d+$/.test(key) ? Number(key) : key, value]));
  return new VectorAnalysis({
    shape_data: [],
    clipped_shapes: a.clipped_shapes.map((index) => ({ geometry: geometry(index), color: [0, 0, 0], draw_order: 0 })),
    matched_shapes: matched,
    silhouette: a.silhouette === null ? null : geometry(a.silhouette),
    scale_factor: a.scale_factor,
    bbox: a.bbox,
    color_conf: {},
    slot_names: a.slot_names,
    num_channels: a.num_channels,
    num_layers: a.num_layers,
    preview_colors: previewColors,
    svg_coordinate_domain: domain === null ? null : new SvgCoordinateDomain({
      sourceGridSize: domain.source_grid_size as number,
      sourceMmPerUnit: domain.source_mm_per_unit as number,
      sourceBbox: domain.source_bbox as g.Bounds,
      version: domain.version as number,
      frameOriginMm: domain.frame_origin_mm as [number, number],
      frameExtentMm: domain.frame_extent_mm as [number, number] | null,
      sourceViewportBounds: domain.source_viewport_bounds as g.Bounds | null,
    }),
  });
}

/** Replays resolve_structure_plan; inUnits follows VectorStructurePlan.in_units. */
function replayStructure(c: Case, pool: g.MaybeGeometry[]) {
  let next = 0;
  const resolve = (_analysis: VectorAnalysis, outlineWidthMm: number, innerOutlineWidthMm: number | null): StructurePlan => {
    const recorded = c.structure_plans[next++]!;
    expect([outlineWidthMm, innerOutlineWidthMm]).toEqual([recorded.outline_width_mm, recorded.inner_outline_width_mm]);
    return {
      body: pool[recorded.body]!,
      // resolve_structure_plan returns the body itself as the envelope without an outline.
      envelope: recorded.outline_width_mm > 0 || (recorded.inner_outline_width_mm ?? 0) > 0 ? pool[recorded.envelope]! : pool[recorded.body]!,
      outline: pool[recorded.outline]!,
      inUnits: (geometry, mmPerUnit) => {
        if (recorded.mm_per_unit === mmPerUnit) return geometry;
        const factor = recorded.mm_per_unit / mmPerUnit;
        return g.scale(geometry, factor, factor, [0, 0]);
      },
    };
  };
  return { resolve, used: () => next };
}

function digest(dtype: string, shape: string, data: Float32Array): string {
  return createHash("sha256").update(`${dtype}|${shape}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

const compareRows = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
};

function describeMesh(name: string, mesh: Trimesh): Omit<Material, "volume" | "area"> & { volume: number; area: number } {
  const f32 = Float32Array.from(mesh.vertices, (value) => value + 0);
  const rows = Array.from({ length: mesh.vertexCount }, (_, i) => f32.subarray(3 * i, 3 * i + 3));
  const sorted = [...rows].sort(compareRows).filter((row, i, all) => i === 0 || compareRows(row, all[i - 1]!) !== 0);
  const triangles = Array.from({ length: mesh.faceCount }, (_, face) => {
    const corners = [0, 1, 2].map((k) => rows[mesh.faces[3 * face + k]!]!);
    let first = 0;
    for (let k = 1; k < 3; k += 1) if (compareRows(corners[k]!, corners[first]!) < 0) first = k;
    return [0, 1, 2].flatMap((k) => [...corners[(first + k) % 3]!]);
  }).sort(compareRows);
  const { isWatertight, isWindingConsistent } = ops.checkWatertight(mesh);
  const bounds = mesh.bounds!;
  return {
    name,
    mesh_name: String(mesh.metadata.name),
    vertex_count: mesh.vertexCount,
    face_count: mesh.faceCount,
    sorted_vertices_f32: digest("<f4", `${sorted.length},3`, Float32Array.from(sorted.flatMap((row) => [...row]))),
    sorted_triangles_f32: digest("<f4", `${triangles.length},9`, Float32Array.from(triangles.flat())),
    bounds: [...bounds],
    watertight: isWatertight,
    winding: isWindingConsistent,
    volume: ops.meshVolume(mesh),
    area: ops.meshArea(mesh),
    face_color: [...mesh.visual.faceColors.subarray(0, 4)],
    print_role: (mesh.metadata.lumina_print_role as string | undefined) ?? null,
  };
}

async function check(c: Case, directory: string, replayPlan = true): Promise<void> {
    const pool = readPool(readNpz(`${directory}${c.name}.npz`), "pool");
    const analysis = analysisOf(c, pool);
    const settings = c.settings;
    const extra = settings?.processor ?? {};
    const processor = VectorProcessor.fromImgProcessor({} as never, settings?.color_mode ?? "4-Color (RYBW)");
    const enableCoating = Boolean(extra.enable_coating);
    // _run_vector_branch: coating height resolve_coating_height_mm(0.08) when enabled, else 0.
    Object.assign(processor, {
      enable_fridge_magnet: Boolean(extra.enable_fridge_magnet), fridge_magnets: extra.fridge_magnets ?? [],
      enable_coating: enableCoating, coating_height_mm: enableCoating ? 0.08 : 0.0,
      coating_material: enableCoating ? COATING : null, enable_outline: Boolean(extra.enable_outline),
      outline_width_mm: Number(extra.outline_width_mm ?? 2.0), auto_dynamic_range: false,
      inner_outline_width_mm: extra.inner_outline_width_mm ?? null, face_orientation: extra.face_orientation ?? null,
      _merge_backing_into_material: settings?.merge ?? true,
    });
    const build = settings?.build ?? {};
    const { kernel, used } = replayKernel(c.calls);
    const structure = replayStructure(c, pool);
    let frameBands: readonly FrameBand[] | null = null;
    if (c.prepared) {
      const shapes = await prepareReliefRuns(analysis.matched_shapes, {
        numLayers: analysis.num_layers, layerH: 0.08, numChannels: analysis.num_channels,
        scaleFactor: analysis.scale_factor, defaultHeightMm: settings!.thickness_mm, heightMode: build.height_mode,
        heightmapMaxHeight: build.heightmap_max_height, bbox: analysis.bbox,
        heightmapGray: (await loadAndValidate(HEIGHTMAP)).grayscale,
      });
      analysis.matched_shapes = shapes;
      frameBands = reliefFrameBands(shapes, analysis.slot_names.length, { through: false });
      expect(shapes.map((item) => [item.relief_layers, item.relief_backing_layers, [...item.relief_runs]])).toEqual(c.prepared.shapes);
      expect(frameBands.map((band) => [band.start, band.stop, band.owner])).toEqual(c.prepared.frame_bands);
    }
    let scene;
    try {
      scene = await buildMesh(processor, analysis, settings?.thickness_mm ?? 1.2, {
        structureMode: settings?.structure ?? "Double-sided", backingColorId: 0, enableRelief: build.enable_relief ?? null,
        heightMode: build.height_mode ?? null, colorHeightMap: (build.color_height_map ?? null) as Record<string, unknown> | null,
        heightmapPath: build.heightmap_path ? HEIGHTMAP : null, heightmapMaxHeight: build.heightmap_max_height ?? null,
        separateBacking: Boolean(build.separate_backing), outlineThroughBacking: Boolean(build.outline_through_backing),
        splitBacking: Boolean(build.split_backing), frameBands,
        kernel, ...(replayPlan ? { resolveStructurePlan: structure.resolve } : {}),
      });
    } catch (error) {
      if (c.error === undefined) throw error;
      expect([(error as Error).name, (error as Error).message]).toEqual(c.error);
      return;
    }
    expect(c.error).toBeUndefined();
    expect(used()).toBe(c.calls.length);
    if (replayPlan) expect(structure.used()).toBe(c.structure_plans.length);
    expect((analysis.coordinate_domain as { toMetadata(): unknown }).toMetadata()).toEqual(c.scene_domain);
    expect(scene.metadata.layered_coordinate_domain).toEqual(c.scene_domain);
    if (c.preview_colors_after) {
      expect(Object.fromEntries([...analysis.preview_colors].map(([key, value]) => [String(key), [...value]])))
        .toEqual(c.preview_colors_after);
    }

    const actual = [...scene.geometry].map(([name, mesh]) => describeMesh(name, mesh));
    const expected = c.materials!;
    const exact = (m: Material) => {
      const { volume: _v, area: _a, ...rest } = m;
      return { ...rest, bounds: rest.bounds.map((value) => value + 0) };
    };
    const pick = (m: Material) => {
      const { name, mesh_name, vertex_count, face_count, sorted_vertices_f32, sorted_triangles_f32, bounds,
        watertight, winding, face_color, print_role } = m;
      return exact({ name, mesh_name, vertex_count, face_count, sorted_vertices_f32, sorted_triangles_f32, bounds,
        watertight, winding, face_color, print_role, volume: 0, area: 0 });
    };
    expect(actual.map(pick)).toEqual(expected.map(pick));
    actual.forEach((m, i) => {
      expect(Math.abs(m.volume - expected[i]!.volume)).toBeLessThanOrEqual(SUM_TOLERANCE * Math.abs(expected[i]!.volume));
      expect(Math.abs(m.area - expected[i]!.area)).toBeLessThanOrEqual(SUM_TOLERANCE * Math.abs(expected[i]!.area));
    });
}

describe.each(fixture.cases)("$name", (c) => {
  test("build_mesh with the API defaults", () => check(c, root));
  test("build_mesh with the API defaults and vector_structure.resolveStructurePlan", () => check(c, root, false));
});

describe.each(optionsFixture.cases)("$name", (c) => {
  test("build_mesh with these options", () => check(c, optionsRoot));
  test("build_mesh with these options and vector_structure.resolveStructurePlan", () =>
    check(c, optionsRoot, false));
});
