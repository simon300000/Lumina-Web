// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p02_lut_metadata.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// P02: the colour system and the LUT metadata (None when it cannot be loaded, as upstream's except Exception).
import { getLogger } from "../../api/structured_logging";
import { ColorSystem } from "../../config/color_system";
import type { LUTMetadata } from "../../config/lut_metadata";
import { KeyError } from "../../engine/errors";
import { LUTManager } from "../../utils/lut_manager";
import { rethrowSiteErrors } from "../native_reference";

const log = getLogger("core.pipeline.p02_lut_metadata");

function required(ctx: Record<string, any>, key: string): any {
  if (!(key in ctx)) throw new KeyError(key);
  return ctx[key];
}

export async function run(ctx: Record<string, any>): Promise<Record<string, any>> {
  const t0 = performance.now();
  const actualLutPath = required(ctx, "actual_lut_path");
  const colorMode = required(ctx, "color_mode");

  if (ctx.material_source === "material_archive") {
    if (!("color_conf" in ctx)) ctx.color_conf = ColorSystem.get(colorMode);
    ctx.lut_metadata = null;
    (ctx._preview_timings ??= {}).p02_s = (performance.now() - t0) / 1000;
    return ctx;
  }

  const colorConf = ColorSystem.get(colorMode);
  let metadata: LUTMetadata | null = null;
  try {
    ({ metadata } = await LUTManager.loadLutWithMetadata(actualLutPath));
  } catch (error) {
    // A site file that could not be loaded is not a damaged LUT (lutcore's rule).
    rethrowSiteErrors(error);
    const text = error instanceof Error ? error.message : String(error);
    log.warning(`Warning: Failed to load LUT metadata: ${text}`, {
      event: "p02_lut_metadata_load_failed", error_type: error instanceof Error ? error.name : typeof error,
      error_message: text, path: String(actualLutPath),
    });
  }
  ctx.color_conf = colorConf;
  ctx.lut_metadata = metadata;
  const elapsed = (performance.now() - t0) / 1000;
  (ctx._preview_timings ??= {}).p02_s = elapsed;
  log.debug(`lut_metadata done: ${elapsed.toFixed(3)}s`, {
    event: "p02_lut_metadata_done", duration_ms: Math.round(elapsed * 1e6) / 1e3, mode: String(colorMode),
    has_metadata: metadata !== null,
  });
  return ctx;
}
