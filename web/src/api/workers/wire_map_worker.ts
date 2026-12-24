// SPDX-License-Identifier: AGPL-3.0-only

// The check of an uploaded wire map, which upstream does in a thread.
import { wireMapThumbnail } from "../../core/cloisonne_wire_map";
import { readFileBytes } from "../../engine/storage";
import type { TaskContext } from "../../engine/tasks";
import { initImageCodec } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";

/** Check an uploaded wire map. Returns its thumbnail as PNG and its original size. */
export async function workerWireMapThumbnail(
  { path, suffix }: { path: string; suffix: string }, context?: TaskContext,
): Promise<{ png: Uint8Array; size: [number, number] }> {
  await initImageCodec();
  const { thumbnail, size } = await wireMapThumbnail(await readFileBytes(path), suffix, { threads: context?.threads ?? 1 });
  return { png: encodePng(thumbnail), size: [size[0], size[1]] };
}
