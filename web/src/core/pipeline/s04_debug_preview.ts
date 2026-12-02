// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// core/pipeline/s04_debug_preview.py: saves the quantized image of the high-fidelity mode, with the outline
// of each material, as "<name>_High-Fidelity_Debug.png". This step is optional. Upstream writes it to
// OUTPUT_DIR and nothing reads it; here it goes to the temporary storage (engine/storage) and its path is
// only logged, as upstream does. No context key is added, except the timing.
import { getLogger } from "../../api/structured_logging";
import { KeyError, OSError, PyTypeError, ValueError } from "../../engine/errors";
import { Image } from "../../lib/pillow_image";
import { encodePng } from "../../lib/pillow_png";
import { basenameWithoutExtension } from "../../lib/python_path";
import type { ImageArray } from "../../lib/types";
import { writeFile } from "../../engine/storage";
import { CHAIN_APPROX_SIMPLE, Cv2Error, RETR_TREE, loadOpenCV, type OpenCV } from "../../wasm/opencv";
import { toImage } from "./pipeline_context";

const log = getLogger("core.pipeline.s04_debug_preview");

/** `ModelingMode.get_display_name()` of config.py. */
const DISPLAY_NAMES: Record<string, string> = {
  "high-fidelity": "High-Fidelity", pixel: "Pixel Art", vector: "Vector", "color-card": "Color Card",
};

let cv: OpenCV | undefined;

/** The quantized image with the contours of each material drawn in black. */
function drawMaterialContours(
  opencv: OpenCV, quantized: ImageArray, materialMatrix: unknown, maskSolid: unknown, numMaterials: number,
): ImageArray {
  const matrix = toImage(materialMatrix);
  const solid = toImage(maskSolid);
  const overlay: ImageArray = { ...quantized, data: quantized.data.slice() };
  const pixels = matrix.height * matrix.width;
  if (solid.height * solid.width !== pixels) {
    throw new ValueError(
      `operands could not be broadcast together with shapes (${matrix.height},${matrix.width}) (${solid.height},${solid.width})`,
    );
  }
  for (let matId = 0; matId < numMaterials; matId++) {
    const mask = new Uint8Array(pixels);
    let any = false;
    for (let i = 0; i < pixels; i++) {
      if (!Number(solid.data[i])) continue;
      for (let layer = 0; layer < matrix.channels; layer++) {
        if (Number(matrix.data[i * matrix.channels + layer]) === matId) {
          mask[i] = 255;
          any = true;
          break;
        }
      }
    }
    if (!any) continue;
    const [contours] = opencv.findContours(
      { data: mask, height: matrix.height, width: matrix.width, channels: 1 }, RETR_TREE, CHAIN_APPROX_SIMPLE,
    );
    opencv.drawContours(overlay, contours, -1, [0, 0, 0], 1);
  }
  return overlay;
}

/** `_save_debug_preview`. Returns the path of the saved PNG. */
export async function saveDebugPreview(
  debugData: Record<string, any>, materialMatrix: unknown, maskSolid: unknown, imagePath: string,
  modeName: string, numMaterials = 4,
): Promise<string> {
  const quantized = toImage(debugData.quantized_image) as ImageArray;
  log.debug(`Saving ${modeName} debug preview...`);
  log.debug(`Quantized to ${debugData.num_colors} colors`);

  let debugImage: ImageArray = { ...quantized, data: quantized.data.slice() };
  try {
    cv ??= await loadOpenCV();
    debugImage = drawMaterialContours(cv, debugImage, materialMatrix, maskSolid, numMaterials);
    log.debug("Contours drawn on preview");
  } catch (error) {
    if (!(error instanceof Cv2Error || error instanceof ValueError || error instanceof PyTypeError)) throw error;
    log.warning(`Could not draw contours: ${error.message}`);
  }

  const name = `${basenameWithoutExtension(imagePath)}_${modeName}_Debug.png`;
  const path = await writeFile(encodePng(Image.fromArray(debugImage)), ".png");
  log.debug(`Saved: ${name} (${path})`);
  log.debug("This is the EXACT image the vectorizer sees before meshing");
  return path;
}

export async function run(ctx: Record<string, any>): Promise<Record<string, any>> {
  const t0 = performance.now();
  const debugData = ctx.debug_data;
  if (!("mode_info" in ctx)) throw new KeyError("mode_info");
  const modeInfo = ctx.mode_info;

  if (debugData !== null && debugData !== undefined && modeInfo.mode === "high-fidelity") {
    try {
      for (const key of ["slot_names", "material_matrix", "mask_solid", "image_path"]) {
        if (!(key in ctx)) throw new KeyError(key);
      }
      const slotNames = ctx.slot_names;
      if (slotNames === null || slotNames === undefined || typeof slotNames.length !== "number") {
        throw new PyTypeError(`object of type '${slotNames === null || slotNames === undefined ? "NoneType" : typeof slotNames}' has no len()`);
      }
      await saveDebugPreview(debugData, ctx.material_matrix, ctx.mask_solid, String(ctx.image_path),
        DISPLAY_NAMES[modeInfo.mode], slotNames.length);
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError
        || error instanceof Cv2Error)) throw error;
      log.warning(`Failed to save debug preview: ${error.message}`);
    }
  }

  const elapsed = (performance.now() - t0) / 1000;
  const timings = ctx._hifi_timings ?? {};
  timings.debug_preview_s = elapsed;
  ctx._hifi_timings = timings;
  log.debug(`debug_preview done: ${elapsed.toFixed(3)}s`);
  return ctx;
}
