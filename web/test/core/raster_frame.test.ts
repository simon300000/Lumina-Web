// SPDX-License-Identifier: AGPL-3.0-only
// Raster frames and the backing with its frame bands against upstream (frames.json of gen_rastermesh.py).
// The rules are in rastermesh.test.ts. These tests need build/wasm/geos and build/wasm/opencv.
import { beforeAll, describe, expect, it } from "vitest";
import type { NdArray, SurfaceMesh } from "../../src/core/layered_meshing.ts";
import { HighFidelityMesher, VoxelMesher } from "../../src/core/mesh_generators.ts";
import type { RasterMask } from "../../src/core/outline_geometry.ts";
import {
  type FrameContext, prepareRasterFrame, reliefFrameSchedule, tileFrameMask,
} from "../../src/core/raster_frame.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { saveNpy } from "../../src/lib/npy.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import { initGeos, shape as toGeometry } from "../../src/wasm/geos.ts";
import { Fixture, type Json, MemoryTracker } from "./rastermesh_support.ts";

const frames = new Fixture("frames");
const mask = ({ data, shape }: NdArray): RasterMask =>
  ({ data: data as Uint8Array, height: shape[0], width: shape[1] });
const expectMask = ({ data, height, width }: RasterMask, entry: Json): void =>
  frames.expectArray(data, [height, width], entry, "bool");

async function store(path: string, { data, height, width }: RasterMask): Promise<string> {
  const writer = await openFileWriter(path);
  await writer.write(saveNpy({ dtype: "bool", shape: [height, width], data }));
  await writer.close();
  return path;
}

beforeAll(() => initGeos());

describe("prepareRasterFrame", () => {
  it.each(Object.keys(frames.index.prepare))("prepares %s", async (name) => {
    const entry = frames.index.prepare[name];
    const { crop, boundary, z_edges: edges, outline_ring: ring, ...input } = frames.value(entry.input);
    const zEdges = edges ? BigInt64Array.from(edges as number[], BigInt) : null;
    const volume = frames.array(frames.index.volumes[entry.volume]);
    const ctx: FrameContext = {
      ...input, full_matrix: volume, voxel_z_edges: zEdges,
      boundary_geometry: boundary ? toGeometry(frames.index.shapes[boundary]) : null,
    };
    if (ring) ctx.outline_ring = mask(ring);
    if (crop) {
      const { source, holes, ...rest } = crop;
      ctx.frame_crop = {
        ...rest, path: await store(`frames/${name}.npy`, mask(source ?? frames.array(frames.index.whole))),
      };
      if (holes) {
        const kept = mask(holes === true ? frames.array(frames.index.holes) : holes);
        ctx.frame_crop!.holes_path = await store(`frames/${name}_holes.npy`, kept);
      }
    }
    const before = (ctx.mask_solid.data as Uint8Array).slice();
    if (entry.error) {
      await expect(prepareRasterFrame(ctx)).rejects.toMatchObject({ name: entry.error, message: entry.message });
      return;
    }
    const frame = await prepareRasterFrame(ctx);
    expect(ctx.mask_solid.data).toEqual(before);
    // A ring is only taken out of the context when it is used.
    if (ring) expect("outline_ring" in ctx).toBe(boundary !== undefined);
    expectMask(frame.body, entry.result.body);
    expectMask(frame.ring, entry.result.ring);
    expect(frame.pad).toBe(entry.result.pad);
    expect(frame.bands.map(({ owner, start, stop }) => [owner, start, stop])).toEqual(entry.result.bands);

    const tracker = new MemoryTracker();
    const transform = (frames.index.transform as number[][]).flat() as never;
    for (const owner of ["backing", "outline"] as const) {
      const mesh = frame.mesh(owner, transform, tracker.reserve);
      if (entry.meshes[owner] === null) expect(mesh).toBeNull();
      else {
        frames.expectTrimesh(mesh!, entry.meshes[owner]);
        tracker.reserve(-(mesh!.vertices.byteLength + mesh!.faces.byteLength));
      }
      expect(tracker.used).toBe(0);
    }
    const meshers = {
      voxel: new VoxelMesher(), plain: new HighFidelityMesher(true), dilated: new HighFidelityMesher(false),
    };
    for (const [label, mesher] of Object.entries(meshers)) {
      const mesh: SurfaceMesh | null = mesher.generateBackingMesh(volume, 40, { zEdges, frame, reserve: tracker.reserve });
      frames.expectMesh(mesh, entry.backing[label]);
      if (mesh) tracker.reserve(-(mesh.vertices.byteLength + mesh.faces.byteLength + mesh.exportPartRanges.byteLength));
      expect(tracker.used).toBe(0);
    }
  });
});

it("dilates tiles with the neighbours of the whole image", () => {
  const whole = mask(frames.array(frames.index.whole));
  const holes = mask(frames.array(frames.index.holes));
  for (const entry of frames.index.tile) {
    const ring = tileFrameMask(mask(frames.array(entry.body)), entry.radius, whole, entry.bounds, entry.exterior, {
      innerRadius: entry.inner_radius, holes: entry.holes ? holes : null, pixelBounds: entry.pixel_bounds,
    });
    expectMask(ring, entry.result);
  }
});

it("finds the optical layers of a relief without its voxels", async () => {
  const image = (value: NdArray | undefined): ImageArray | null => value === undefined ? null : {
    data: value.data as Uint8Array, height: value.shape[0], width: value.shape[1], channels: value.shape[2] ?? 1,
  };
  for (const entry of frames.index.schedule) {
    const cache = frames.value(entry.cache);
    const options = frames.value(entry.options);
    const schedule = await reliefFrameSchedule({
      ...cache, matched_rgb: image(cache.matched_rgb)!, height_identity_rgb: image(cache.height_identity_rgb),
    }, {
      thickness: options.thickness, pitch: options.pitch, heights: options.heights, grayscale: image(options.grayscale),
      maximum: options.maximum, globalMaxHeight: options.global_max_height,
    });
    expect(schedule).toEqual(entry.result);
  }
});
