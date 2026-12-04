// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s10_color_recipe.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The browser has no LUMINA_COLOR_RECIPE_POLICY or LUMINA_COLOR_RECIPE_AUTO_MAX_PIXELS, so their
// defaults apply: "auto", up to 1,200,000 solid pixels.
// Upstream writes the report into its output folder with a name made from the 3MF file. Here it is written to
// the temporary storage: color_recipe_path is that path, and color_recipe_filename (only in the Web version) is
// upstream's file name for the download.

import { getLogger } from "../../api/structured_logging";
import { KeyError } from "../../engine/errors";
import { type RecipeProcessor, ColorRecipeLogger } from "../../utils/color_recipe_logger";
import { toImage, toShaped } from "./pipeline_context";

const log = getLogger("core.pipeline.s10_color_recipe");

const RECIPE_POLICY = "auto";
const RECIPE_AUTO_MAX_PIXELS = 1_200_000;

function required(ctx: Record<string, any>, key: string): any {
  if (!(key in ctx)) throw new KeyError(key);
  return ctx[key];
}

/** S10: the colour recipe report. Optional: a failure only logs a warning. */
export async function run(ctx: Record<string, any>): Promise<Record<string, any>> {
  const started = performance.now();
  // Only the LUT flow has a processor. Material archives keep their recipes in material_matrix.
  const processor: RecipeProcessor | undefined | null = ctx.processor;
  if (processor === null || processor === undefined) {
    ctx.color_recipe_path = null;
    log.debug("color recipe report skipped (no LUT processor; material-archive mode)");
    return ctx;
  }
  const matchedRgb = required(ctx, "matched_rgb");
  const materialMatrix = required(ctx, "material_matrix");
  const maskSolid = required(ctx, "mask_solid");
  const outPath: string = required(ctx, "out_path");
  const metadata = ctx.lut_metadata ?? null;

  let colorRecipePath: string | null = null;
  const mask = toImage(maskSolid);
  let solidPixels = 0;
  for (let i = 0; i < mask.data.length; i++) if (mask.data[i]) solidPixels++;
  const enableRecipe = RECIPE_POLICY === "auto" && solidPixels <= RECIPE_AUTO_MAX_PIXELS;
  if (enableRecipe) {
    try {
      const modelFilename = outPath.slice(outPath.lastIndexOf("/") + 1);
      const report = await ColorRecipeLogger.createFromProcessor(
        // Either array form (toShaped): S02 hands matched_rgb on as an ImageArray.
        processor, modelFilename, toShaped(matchedRgb) as any, toShaped(materialMatrix) as any,
        toShaped(maskSolid, { mask: true }) as any, metadata,
      );
      colorRecipePath = report.path;
      ctx.color_recipe_filename = report.filename;
    } catch (error) {
      // Upstream catches every Exception here.
      log.warning(`Warning: Failed to generate color recipe report: ${error instanceof Error ? error.message : error}`, {
        event: "s10_color_recipe_report_failed",
        error_type: error instanceof Error ? error.name : typeof error,
        error_message: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    log.debug(
      `Skipping color recipe report: policy=${RECIPE_POLICY}, solid_pixels=${solidPixels}, auto_max=${RECIPE_AUTO_MAX_PIXELS}`,
      {
        event: "s10_color_recipe_report_skipped",
        policy: RECIPE_POLICY,
        solid_pixels: solidPixels,
        auto_max_pixels: RECIPE_AUTO_MAX_PIXELS,
      },
    );
  }
  ctx.color_recipe_path = colorRecipePath;
  const elapsed = (performance.now() - started) / 1000;
  const timings = ctx._hifi_timings ?? {};
  timings.color_recipe_s = elapsed;
  ctx._hifi_timings = timings;
  log.debug(`color_recipe done: ${elapsed.toFixed(3)}s`, {
    event: "s10_color_recipe_done",
    duration_ms: Math.round(elapsed * 1e6) / 1000,
    recipe_enabled: enableRecipe,
    has_recipe_path: colorRecipePath !== null,
  });
  return ctx;
}
