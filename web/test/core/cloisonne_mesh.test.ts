// SPDX-License-Identifier: AGPL-3.0-only
// The print parts of cloisonné designs against upstream e31d78c8: tools/oracle/gen_cloisonne.py.
// Needs build/wasm/geos, opencv and manifold.
import { beforeAll, describe, expect, test } from "vitest";
import { type WireLineExtractors, buildDesign } from "../../src/core/cloisonne.ts";
import { type CloisonneMeshContext, makePrintParts, wireSolid } from "../../src/core/cloisonne_mesh.ts";
import { CloisonneSolidError } from "../../src/core/errors.ts";
import { cloisonneWireMaterialName } from "../../src/core/export_materials.ts";
import { meshFromSolid, solidFromMesh } from "../../src/core/keychain_fit.ts";
import { getMesher } from "../../src/core/mesh_generators.ts";
import { diagonalMatrix } from "../../src/core/pipeline/mesh_transforms.ts";
import type { Trimesh } from "../../src/lib/trimesh.ts";
import { initGeos, setPrecision } from "../../src/wasm/geos.ts";
import { initManifold } from "../../src/wasm/manifold.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";
import { cloisonneJson, load, loadGeometry, loadImage, loadMask, maskDigest } from "./cloisonne_support.ts";

const cv = await loadOpenCV();
const parts: any[] = cloisonneJson("parts.json");
beforeAll(() => Promise.all([initGeos(), initManifold()]));

async function contextOf({ build, ctx }: any): Promise<CloisonneMeshContext> {
  const wireLines: WireLineExtractors = {
    structuralLines: () => loadGeometry(build.lines),
    lineartLines: () => loadGeometry(build.lines),
    nativeLines: async () => ({ lines: loadGeometry(build.lines), body: loadGeometry(build.body) }),
  };
  const design = await buildDesign({
    rgb: loadImage(build.rgb), solid: loadMask(build.solid), stacks: loadImage(build.stacks), pitch: build.pitch,
    requestedWidth: build.requested_width, nozzle: build.nozzle, colors: build.colors,
    clip: build.clip && loadGeometry(build.clip), recipeMask: build.recipe_mask && loadMask(build.recipe_mask),
    sourceRgb: build.source_rgb && loadImage(build.source_rgb), wireSource: build.wire_source,
    enamelMode: build.enamel_mode, svgPath: build.svg_path, sampledBacking: build.sampled_backing,
    printedFill: build.printed_fill,
  }, { cv, wireLines });
  const { data, shape } = load(ctx.full_matrix);
  return {
    ...ctx, cloisonne_design: design, full_matrix: { data, shape, dtype: "int8" },
    voxel_z_edges: ctx.voxel_z_edges && BigInt64Array.from(ctx.voxel_z_edges, BigInt),
    mask_solid: loadMask(ctx.mask_solid), backing_mask: ctx.backing_mask && loadMask(ctx.backing_mask),
    material_matrix: { shape: [shape[1], shape[2], ctx.layers] }, preview_colors: new Map(ctx.preview_colors),
    boundary_geometry: ctx.boundary_geometry && loadGeometry(ctx.boundary_geometry),
  } as CloisonneMeshContext;
}

/** Whether every edge has two faces, in opposite directions. */
function isClosed({ faces }: Trimesh): boolean {
  const edges = new Map<string, number>();
  for (let at = 0; at < faces.length; at += 3) {
    for (let side = 0; side < 3; side++) {
      const [a, b] = [faces[at + side]!, faces[at + ((side + 1) % 3)]!];
      const [key, direction] = a < b ? [`${a},${b}`, 1] : [`${b},${a}`, 1000];
      edges.set(key, (edges.get(key) ?? 0) + direction);
    }
  }
  return [...edges.values()].every((uses) => uses === 1001);
}

/** Triangles and their order must be the same. Returns the largest difference of a coordinate and of the volume. */
function expectMesh(mesh: Trimesh, expected: any): { coordinates: number; volume: number } {
  expect(mesh.metadata).toEqual(expected.metadata);
  expect(new Set(Array.from({ length: mesh.visual.kind ? mesh.faceCount : 0 }, (_, face) =>
    mesh.visual.faceColors.subarray(face * 4, face * 4 + 4).join())).size).toBeLessThanOrEqual(1);
  if (expected.colors.length > 0) expect([Array.from(mesh.visual.faceColors.subarray(0, 4))]).toEqual(expected.colors);
  const vertices = load(expected.vertices).data;
  expect(mesh.vertices.length).toBe(vertices.length);
  expect(Array.from(mesh.faces)).toEqual(Array.from(load(expected.faces).data));
  expect([expected.is_volume, expected.is_manifold, isClosed(mesh)]).toEqual([true, true, true]);
  const solid = solidFromMesh(mesh);
  expect(solid.status()).toBe("NoError");
  const volume = Math.abs(solid.volume() - expected.volume);
  solid.delete();
  let coordinates = 0;
  mesh.vertices.forEach((value, at) => (coordinates = Math.max(coordinates, Math.abs(value - vertices[at]))));
  return { coordinates, volume };
}

describe("print parts", () => {
  test.each(parts)("$name", { timeout: 60_000 }, async (entry) => {
    const ctx = await contextOf(entry);
    expect([ctx.cloisonne_design.cells.length, ctx.cloisonne_design.fills.length])
      .toEqual([entry.design.cells, entry.design.fills]);
    const { shape } = ctx.full_matrix;
    const boundary = ctx.boundary_geometry ?? null;
    const mesher = getMesher("high-fidelity", true, boundary, { boundaryShape: boundary && [shape[1]!, shape[2]!] });
    const meshes = await makePrintParts(
      ctx, mesher, diagonalMatrix([ctx.pixel_scale, ctx.pixel_scale, ctx.layer_height_mm as number]),
    );
    expect([...meshes.keys()]).toEqual(entry.parts.map((part: any) => part.name));
    const { ring, preview_colors: colors, ...others } = entry.results;
    const all: [Trimesh, any][] = entry.parts.map((part: any) => [meshes.get(part.name)!, part]);
    for (const [key, expected] of Object.entries<any>(others)) {
      const mesh = (ctx as any)[key];
      if (expected === null) expect(mesh).toBeNull();
      else all.push([mesh, expected]);
    }
    for (const [mesh, expected] of all) {
      const { coordinates, volume } = expectMesh(mesh, expected);
      expect([expected.name, coordinates]).toEqual([expected.name, 0]);
      expect(volume).toBeLessThan(1e-9);
    }
    expect([...ctx.preview_colors]).toEqual(colors);
    expect(ctx.raster_frame ? maskDigest(ctx.raster_frame.ring) : null).toBe(ring);
    for (const key of ["cloisonne_outline_mesh", "cloisonne_vector_backing_mesh", "cloisonne_coating_mesh"]) {
      expect(key in ctx).toBe(key in others);
    }
  });

  test("rejects unknown options", async () => {
    const ctx = await contextOf(parts[0]);
    ctx.cloisonne_fill_mode = "typo";
    await expect(makePrintParts(ctx, getMesher("high-fidelity"), diagonalMatrix([1, 1, 1])))
      .rejects.toThrow("Unsupported cloisonné fill mode or wire profile");
  });
});

describe("wires", () => {
  test.each(cloisonneJson("steps.json").wires as any[])("$name", (entry) => {
    let shape = loadGeometry(entry.shape);
    if (entry.grid) shape = setPrecision(shape, entry.grid);
    if (entry.error) {
      const build = () => wireSolid(shape, entry.height, entry.bevel);
      expect(build).toThrow(CloisonneSolidError);
      expect(build).toThrow(entry.error.message);
      return;
    }
    const solid = wireSolid(shape, entry.height, entry.bevel);
    const simple = solid.simplify(0.0002);
    const { coordinates, volume } = expectMesh(meshFromSolid(simple), entry.mesh);
    solid.delete();
    simple.delete();
    expect(coordinates).toBe(0);
    expect(volume).toBeLessThan(1e-9);
  });
});

test("names of the wire", () => {
  expect(cloisonneWireMaterialName(["Red"])).toBe("Wire");
  expect(cloisonneWireMaterialName(["Wire"])).toBe("Cloisonne Wire");
  expect(cloisonneWireMaterialName(["Wire", "Cloisonne Wire", "Cloisonne Wire (2)"])).toBe("Cloisonne Wire (3)");
});
