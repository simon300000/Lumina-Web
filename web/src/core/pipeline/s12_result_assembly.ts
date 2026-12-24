// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s12_result_assembly.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Not ported: the GLB of the print library (`managed_download`, core/pipeline/library_preview.py).

import { getLogger } from "../../api/structured_logging";
import { KeyError, PyTypeError, ValueError } from "../../engine/errors";
import { formatFixed, pyIntNumber, pyStr, pyStrip } from "../../lib/py_builtins";
import { Stats } from "../../utils/stats";
import type { PipelineContext } from "./coordinator";

const log = getLogger("core.pipeline.s12_result_assembly");

const DISPLAY_NAMES: Record<string, string> = {
  "high-fidelity": "High-Fidelity", pixel: "Pixel Art", vector: "Vector", "color-card": "Color Card",
};

/** The name of the loop material for the message, or "Material <id>". */
function loopMaterialLabel(loopInfo: Record<string, unknown>, slotNames: readonly unknown[]): string {
  const resolved = pyStrip(pyStr(loopInfo.material_name || ""));
  if (resolved) return resolved;
  const raw = "color_id" in loopInfo ? loopInfo.color_id : "unknown";
  let id: number;
  try {
    id = pyIntNumber(raw);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return `Material ${pyStr(raw)}`;
    throw error;
  }
  return id >= 0 && id < slotNames.length ? pyStr(slotNames[id]) : `Material ${id}`;
}

const TIMING_KEYS: [string, string][] = [
  ["input_val_s", "input_val"], ["image_proc_s", "image_proc"], ["color_replace_s", "color_replace"],
  ["debug_preview_s", "debug_preview"], ["preview_gen_s", "preview_gen"], ["voxel_build_s", "voxel_build"],
  ["mesh_gen_s", "mesh_gen"], ["aux_meshes_s", "aux_meshes"], ["color_recipe_s", "color_recipe"],
  ["export_3mf_s", "export_3mf"], ["glb_preview_s", "glb_preview"],
];

function required(ctx: PipelineContext, key: string): any {
  if (!(key in ctx)) throw new KeyError(key);
  return ctx[key];
}

/** S12: result_tuple = [3mf path, glb path, preview image, message, recipe path]. Counts the conversion. */
export async function run(ctx: PipelineContext): Promise<PipelineContext> {
  const outPath = required(ctx, "out_path");
  const glbPath = ctx.glb_path ?? null;
  const previewImg = ctx.preview_img ?? null;
  const modeInfo = required(ctx, "mode_info");
  const targetW = required(ctx, "target_w");
  const targetH = required(ctx, "target_h");
  const loopInfo = ctx.loop_info ?? null;
  const loopAdded = ctx.loop_added ?? false;
  const slotNames = required(ctx, "slot_names");
  const heightmapStats = ctx.heightmap_stats ?? null;
  const colorRecipePath = ctx.color_recipe_path ?? null;
  const timings: Record<string, number> = ctx._hifi_timings ?? {};

  await Stats.increment("conversions");

  if (Object.keys(timings).length) {
    let total = 0.0;
    const timingsMs: Record<string, number> = {};
    for (const [key, label] of TIMING_KEYS) {
      const value = timings[key] ?? 0.0;
      if (value > 0) {
        timingsMs[label] = Math.round(value * 1000 * 1000) / 1000;
        total += value;
      }
    }
    log.debug(`timing summary: ${formatFixed(total, 3)}s`, {
      event: "s12_timing_summary",
      duration_ms: Math.round(total * 1000 * 1000) / 1000,
      step_timings_ms: timingsMs,
      count: Object.keys(timingsMs).length,
    });
  }

  const mode = String(modeInfo.mode);
  let msg = `Conversion complete (${DISPLAY_NAMES[mode] ?? mode})! Resolution: ${targetW}x${targetH}px`;
  if (heightmapStats !== null) {
    msg += ` | Heightmap: ${formatFixed(heightmapStats.min_mm, 1)}mm ~ ${formatFixed(heightmapStats.max_mm, 1)}mm` +
      ` (avg ${formatFixed(heightmapStats.avg_mm, 1)}mm)`;
  }
  if (loopAdded && loopInfo) msg += ` | Loop: ${loopMaterialLabel(loopInfo, slotNames)}`;
  if (glbPath && targetW * targetH > 500_000 && !ctx.cloisonne_parts_built) msg += " | 3D preview simplified";

  ctx.result_tuple = [outPath, glbPath, previewImg, msg, colorRecipePath];
  return ctx;
}
