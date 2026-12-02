// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/keychain.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Read session-owned geometry and solve an artwork-space preview anchor. Runs in a compute Worker
// (task "converter.keychain_anchor"). `np.load(path)` is readFileBytes + loadNpy: a missing file raises
// FileNotFoundError, as in Python.
import { LoopProfile, solveRasterLoop, solveVectorLoop } from "../../core/keychain_attachment";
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
}

const load = async (path: string) => loadNpy(await readFileBytes(path));

/** `worker_keychain_anchor`: the anchor relative to the body centre, in artwork millimetres. */
export async function workerKeychainAnchor(payload: KeychainAnchorPayload): Promise<[number, number]> {
  await initGeos();
  const { path, backingPath, pixelScale, vectorMmPerUnit, preset } = payload;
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
    const [[x, y], [cx, cy]] = solveRasterLoop(mask, pixelScale, pixelScale, profile, preset);
    return [x - cx, y - cy];
  }
  const bytes = new Uint8Array((source.data as Uint8Array).buffer, (source.data as Uint8Array).byteOffset,
    (source.data as Uint8Array).byteLength);
  const body = scale(fromWkb(bytes), vectorMmPerUnit, -vectorMmPerUnit, [0, 0]);
  const [x, y] = solveVectorLoop(body, profile, preset);
  const [x0, y0, x1, y1] = body.bounds;
  const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
  return [x - cx, y - cy];
}
