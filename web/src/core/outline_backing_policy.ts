// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/outline_backing_policy.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Ownership of the external frame in integer print layers, before coating. */

import { ValueError } from "../engine/errors.ts";

export type FrameOwner = "backing" | "outline";

export interface FrameBand {
  readonly start: number;
  readonly stop: number;
  readonly owner: FrameOwner;
}

/** Partition [0, totalLayers) using the union of actual optical runs. */
export function planFrameLayers(
  totalLayers: number,
  faceIntervals: Iterable<readonly [start: number, stop: number]>,
  { through }: { through: boolean },
): readonly FrameBand[] {
  if (!Number.isInteger(totalLayers) || totalLayers < 0) throw new ValueError("Invalid frame layer count");
  const bands: FrameBand[] = [];
  let cursor = 0;
  for (const [first, stop] of [...faceIntervals].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    let start = first;
    if (!(Number.isInteger(start) && Number.isInteger(stop) && 0 <= start && start < stop && stop <= totalLayers)) {
      throw new ValueError(`Invalid face interval [${start}, ${stop}) for ${totalLayers} layers`);
    }
    if (stop <= cursor) continue;
    if (start > cursor) bands.push({ start: cursor, stop: start, owner: "backing" });
    else if (bands.length > 0) start = bands.pop()!.start;
    bands.push({ start, stop, owner: "outline" });
    cursor = stop;
  }
  if (through && totalLayers) return [{ start: 0, stop: totalLayers, owner: "outline" }];
  if (cursor < totalLayers) bands.push({ start: cursor, stop: totalLayers, owner: "backing" });
  return bands;
}
