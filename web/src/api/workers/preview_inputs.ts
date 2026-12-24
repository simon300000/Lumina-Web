// SPDX-License-Identifier: AGPL-3.0-only

// Checks of uploaded files that upstream does in the server process or a thread. Here they are compute tasks: svg-core
// stays out of the engine Worker, and the pool runs a task again when svg-core cannot reserve its memory (WebKit).
import { svgVectorRequiresRasterCompositing } from "../../core/native_svg_adapter";
import type { TaskContext } from "../../engine/tasks";

/** `svg_vector_requires_raster_compositing(image_path, modeling_mode)` */
export async function workerSvgRequiresRaster(
  { imagePath, modelingMode }: { imagePath: string; modelingMode: string }, context?: TaskContext,
): Promise<boolean> {
  return svgVectorRequiresRasterCompositing(imagePath, modelingMode, { threads: context?.threads ?? 1 });
}
