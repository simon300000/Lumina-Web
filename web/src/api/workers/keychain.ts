// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/keychain.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Read session-owned geometry and solve an artwork-space preview anchor. Runs in a compute Worker
// (task "converter.keychain_anchor"). `np.load(path)` is readFileBytes + loadNpy: a missing file raises
// FileNotFoundError, as in Python.
import { LoopProfile, solveRasterLoop, solveVectorLoop } from "../../core/keychain_attachment";
import { outlineEnvelope } from "../../core/vector_structure";
import { readFileBytes } from "../../engine/storage";
import { loadNpy } from "../../lib/npy";
import type { ImageArray } from "../../lib/types";
import { fromWkb, initGeos, scale } from "../../wasm/geos";

export interface KeychainAnchorPayload {
  path: string;
  backingPath: string | null;
  pixelScale: number;
  vectorMmPerUnit: number | null;
  /** LoopProfile(width, length, hole, angle) as plain data. */
  profile: { width: number; length: number; hole: number; angle: number };
  preset: string;
  /** The session's visible pixels, for the centre of a segmented preview of a vector body. */
  previewMaskPath?: string | null;
  useRasterPreviewCenter?: boolean;
  /** Width of the outline in mm; the loop sits on its outer edge. */
  outlineWidth?: number;
}

const load = async (path: string) => loadNpy(await readFileBytes(path));

/** `_raster_mask_artwork_center`: the centre of the visible pixels of the segmented GLB, in vector artwork mm. */
async function rasterMaskArtworkCenter(
  maskPath: string | null, backingPath: string | null, pixelScale: number,
): Promise<[number, number] | null> {
  let shape: readonly number[] | null = null;
  const layers: ArrayLike<number>[] = [];
  for (const path of [maskPath, backingPath]) {
    if (path === null) continue;
    const { data, shape: size } = await load(path);
    if (shape !== null && (size.length !== shape.length || size.some((value, axis) => value !== shape![axis]))) continue;
    shape = size;
    layers.push(data as ArrayLike<number>);
  }
  if (shape === null || shape.length !== 2 || pixelScale <= 0) return null;
  const [height, width] = shape as [number, number];
  let [top, bottom, left, right] = [height, -1, width, -1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!layers.some((layer) => layer[y * width + x])) continue;
      top = Math.min(top, y);
      bottom = y;
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
  }
  if (bottom < 0) return null;
  return [((left + right + 1) * pixelScale) / 2, (-(top + bottom + 1) * pixelScale) / 2];
}

/** `worker_keychain_anchor`: the anchor relative to the body centre, in artwork millimetres. */
export async function workerKeychainAnchor(payload: KeychainAnchorPayload): Promise<[number, number]> {
  await initGeos();
  const { path, backingPath, pixelScale, vectorMmPerUnit, preset, outlineWidth = 0 } = payload;
  const profile = new LoopProfile(payload.profile.width, payload.profile.length, payload.profile.hole,
    payload.profile.angle);
  const source = await load(path);
  if (vectorMmPerUnit === null) {
    const data = Uint8Array.from(source.data as ArrayLike<number>, (value) => (value ? 1 : 0));
    if (backingPath !== null) {
      // `source | np.load(backing_path)`
      const backing = (await load(backingPath)).data as ArrayLike<number>;
      for (let i = 0; i < data.length; i++) data[i] = data[i] || backing[i] ? 1 : 0;
    }
    const [height, width] = source.shape as [number, number];
    const mask: ImageArray = { data, height, width, channels: 1 };
    const [[x, y], [cx, cy]] = solveRasterLoop(mask, pixelScale, pixelScale, profile, preset, {
      outlineWidth,
    });
    return [x - cx, y - cy];
  }
  const bytes = new Uint8Array((source.data as Uint8Array).buffer, (source.data as Uint8Array).byteOffset,
    (source.data as Uint8Array).byteLength);
  const body = scale(fromWkb(bytes), vectorMmPerUnit, -vectorMmPerUnit, [0, 0]);
  const [x, y] = solveVectorLoop(outlineEnvelope(body, outlineWidth), profile, preset);
  const [x0, y0, x1, y1] = body.bounds;
  const previewCenter = payload.useRasterPreviewCenter
    ? await rasterMaskArtworkCenter(payload.previewMaskPath ?? null, backingPath, pixelScale) : null;
  const [cx, cy] = previewCenter ?? [(x0 + x1) / 2, (y0 + y1) / 2];
  return [x - cx, y - cy];
}
