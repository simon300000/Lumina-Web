// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/coordinator.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Runs the raster pipeline (S01-S12) and the preview pipeline (P01-P06). Steps whose port is not in main
// yet throw NotPortedError, a NotImplementedError (RuntimeError): inside a step, the coordinator records it
// as "[Sxx] ..." like upstream's handled errors, so that the API answers as upstream does for a failure.
// Not ported: report_worker_stage (worker diagnostics of the API) and the vector branch.

import { getLogger } from "../../api/structured_logging";
import {
  AttributeError, IndexError, KeyError, MemoryError, ModuleNotFoundError, OSError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors";
import { Cv2Error } from "../../wasm/opencv";
import { CoreError, isAllocationError } from "../errors";
import { validateSvgCompensationScope } from "../svg_hole_compensation";
import type { TaskContext } from "../../engine/tasks";
import { run as runP04 } from "./p04_cache_building";
import { run as runP05 } from "./p05_palette_extraction";
import { run as runS06, type VoxelContext } from "./s06_voxel_building";
import { type MeshContext, run as runS07 } from "./s07_mesh_generation";
import { type AuxiliaryContext, run as runS08 } from "./s08_auxiliary_meshes";
import { run as runS09 } from "./s09_export_3mf";
import { generateModelFilename } from "../naming";
import { run as runS12 } from "./s12_result_assembly";
import { NotPortedError } from "./not_ported";
import { run as runS01 } from "./s01_input_validation";
import { run as runS02 } from "./s02_image_processing";
import { run as runP01 } from "./p01_preview_validation";
import { run as runP02 } from "./p02_lut_metadata";
import { run as runP03 } from "./p03_core_processing";
import { run as runS03 } from "./s03_color_replacement";
import { run as runS04 } from "./s04_debug_preview";
import { run as runS05 } from "./s05_preview_generation";
import { run as runS10 } from "./s10_color_recipe";
import { run as runP06 } from "./p06_bed_rendering";
import { type GlbPreviewContext, run as runS11 } from "./s11_glb_preview";
import { validateKeychainExport } from "../keychain_attachment";
import { initGeos } from "../../wasm/geos";

/** The loop of S05 uses GEOS, which has to be loaded first. */
const s05: Step = async (ctx) => {
  if (ctx.add_loop) await initGeos();
  return runS05(ctx);
};

const s06: Step = (ctx, env) => runS06(ctx as VoxelContext, {
  reserve: env.context?.reserve, threads: env.context?.threads,
});
const s07: Step = (ctx, env) => runS07(ctx as MeshContext, { context: env.context });
const s08: Step = (ctx, env) => runS08(ctx as AuxiliaryContext, { reserve: env.context?.reserve });
const s09: Step = (ctx) => runS09(ctx, {
  generateModelFilename,
  // Only called when ctx.add_loop is true; S05 and S08 have loaded GEOS then.
  validateKeychainExport: async (scene, options) => {
    await initGeos();
    validateKeychainExport(scene, options);
  },
});
const s11: Step = (ctx) => runS11(ctx as GlbPreviewContext);

const log = getLogger("core.pipeline.coordinator");

export { NotPortedError };

export type PipelineContext = Record<string, any>;
/** What the steps need from where the pipeline runs. Not part of upstream's context. */
export interface PipelineEnvironment {
  /** The compute task, for helper Workers and the memory budget. Without it, work runs in this thread. */
  context?: TaskContext;
  /**
   * Web only: convert_image_to_3d writes here the name the 3MF file has in Python (S09's `out_filename`), for
   * the download name; the storage path itself is a random name.
   */
  output?: { out_filename?: string | null };
}

export type Step = (ctx: PipelineContext, env: PipelineEnvironment) => PipelineContext | Promise<PipelineContext>;


/** The errors that upstream catches and turns into ctx["error"]. */
const isHandledError = (error: unknown): boolean =>
  [ValueError, PyTypeError, KeyError, IndexError, AttributeError, OSError, RuntimeError, ModuleNotFoundError, Cv2Error]
    .some((type) => error instanceof type);

/** Raises an allocation failure as MemoryError, like upstream; the task then ends as out of memory. */
function rethrowAllocationError(error: unknown): void {
  if (isAllocationError(error)) throw new MemoryError("Allocation failed during conversion.", { cause: error });
}

export interface StepDefinition {
  label: string;
  run: Step;
  optional: boolean;
  progressBefore: number;
  progressAfter: number;
}

const step = (label: string, run: Step, progressBefore: number, progressAfter: number, optional = false) =>
  ({ label, run, optional, progressBefore, progressAfter });

/**
 * core/pipeline/vector_branch.py: _run_vector_branch (generation, instead of S02-S12) and
 * _run_vector_preview_branch (preview, instead of P02-P06). vector_branch.ts registers them with
 * {@link setVectorBranches}; until then they throw NotPortedError.
 */
export interface VectorBranches {
  runVectorBranch: Step;
  runVectorPreviewBranch: Step;
}

const VECTOR_NOT_PORTED: VectorBranches = {
  runVectorBranch: () => {
    throw new NotPortedError("The vector branch is not ported yet");
  },
  runVectorPreviewBranch: () => {
    throw new NotPortedError("The vector preview branch is not ported yet");
  },
};
let vectorBranches: VectorBranches = VECTOR_NOT_PORTED;

/** Registers the vector branches (null restores the NotPortedError defaults). */
export function setVectorBranches(branches: VectorBranches | null): void {
  vectorBranches = branches ?? VECTOR_NOT_PORTED;
}

export const S01: Step = (ctx, env) => runS01(ctx, { context: env.context });
export const P01: Step = (ctx, env) => runP01(ctx, { context: env.context });

/** S01 runs on its own, before the check for the vector branch. */
export const RASTER_STEPS: StepDefinition[] = [
  step("S02", (ctx, env) => runS02(ctx, { context: env.context }), 0.05, 0.2),
  step("S03", (ctx) => runS03(ctx), 0.2, 0.25),
  step("S04", runS04, 0.25, 0.28, true),
  step("S05", s05, 0.28, 0.35),
  step("S06", s06, 0.35, 0.45),
  step("S07", s07, 0.45, 0.6),
  step("S08", s08, 0.6, 0.68),
  step("S09", s09, 0.68, 0.75),
  step("S10", runS10, 0.75, 0.8, true),
  step("S11", s11, 0.8, 0.9),
  step("S12", runS12, 0.9, 1.0),
];

/** P01 runs on its own, for an early error check. */
export const PREVIEW_STEPS: StepDefinition[] = [
  step("P02", (ctx) => runP02(ctx), 0.1, 0.2),
  step("P03", (ctx, env) => runP03(ctx, { context: env.context }), 0.2, 0.55),
  step("P04", runP04, 0.55, 0.7),
  step("P05", runP05, 0.7, 0.8),
  step("P06", runP06, 0.8, 1.0),
];

function reportProgress(ctx: PipelineContext, value: number, desc = ""): void {
  ctx.progress?.(value, desc);
}

const seconds = (start: number) => (performance.now() - start) / 1000;
const durationMs = (s: number) => Math.round(s * 1000 * 1000) / 1000;

function stopAfterStep(ctx: PipelineContext, label: string, started: number, timings: Record<string, number>): boolean {
  if (ctx.stop_after_step !== label) return false;
  const total = seconds(started);
  ctx._pipeline_stopped_after = label;
  ctx._pipeline_total_s = total;
  ctx._step_timings = { ...timings };
  log.debug(`Pipeline stopped after ${label} in ${total.toFixed(2)}s`, {
    event: "pipeline_stopped_after_step", step: label, duration_ms: durationMs(total),
  });
  return true;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * S01-S12 in order. S04 and S10 are optional: their errors are logged. Other handled errors end the
 * pipeline with ctx.error = "[Sxx] ...".
 */
export async function runRasterPipeline(
  ctx: PipelineContext,
  s01: Step = S01,
  steps: readonly StepDefinition[] = RASTER_STEPS,
  env: PipelineEnvironment = {},
): Promise<PipelineContext> {
  const started = performance.now();
  const timings: Record<string, number> = {};
  const exportOnly = Boolean(ctx.export_only_3mf_path);

  reportProgress(ctx, 0.0, "输入验证中... | Validating inputs...");
  let t0 = performance.now();
  try {
    validateSvgCompensationScope({
      enabled: Boolean(ctx.svg_hole_compensation_enabled),
      enableCloisonne: Boolean(ctx.enable_cloisonne),
      imagePath: ctx.image_path ?? "",
      modelingMode: ctx.modeling_mode,
    });
    ctx = await s01(ctx, env);
  } catch (error) {
    if (error instanceof CoreError || !isHandledError(error)) throw error;
    rethrowAllocationError(error);
    ctx.error = `[S01] ${message(error)}`;
    return ctx;
  }
  timings.S01 = seconds(t0);
  if (ctx.error) {
    if (exportOnly) ctx.error = `[S01] ${ctx.error}`;
    return ctx;
  }
  if (stopAfterStep(ctx, "S01", started, timings)) return ctx;
  // The vector branch replaces S02-S12; its errors are not turned into ctx.error here.
  if (ctx.is_svg_vector) return vectorBranches.runVectorBranch(ctx, env);

  for (const { label, run, optional, progressBefore, progressAfter } of steps) {
    // S05 also computes the keychain loop that S08 needs.
    if (exportOnly && (label === "S04" || (label === "S05" && !ctx.add_loop))) continue;
    reportProgress(ctx, progressBefore, `${label} 执行中...`);
    t0 = performance.now();
    try {
      ctx = await run(ctx, env);
    } catch (error) {
      if (error instanceof CoreError || !isHandledError(error)) throw error;
      rethrowAllocationError(error);
      const fields = {
        step: label, error_type: (error as Error).name, error_message: message(error),
      };
      if (optional) {
        log.warning(`Optional step ${label} failed: ${message(error)}`, { event: "pipeline_optional_step_failed", ...fields });
      } else {
        ctx.error = `[${label}] ${message(error)}`;
        log.error(`Pipeline aborted at ${label}: ${message(error)}`, { event: "pipeline_aborted", ...fields });
        return ctx;
      }
    }
    timings[label] = seconds(t0);
    if (ctx.error) {
      if (exportOnly) ctx.error = `[${label}] ${ctx.error}`;
      return ctx;
    }
    if (stopAfterStep(ctx, label, started, timings)) return ctx;
    reportProgress(ctx, progressAfter);
    if (exportOnly && label === "S09") {
      ctx.result_tuple = [ctx.out_path, null, null, "[OK] 3MF exported", null];
      reportProgress(ctx, 1.0);
      break;
    }
  }

  const total = seconds(started);
  log.debug(`Raster pipeline completed in ${total.toFixed(2)}s`, {
    event: "pipeline_completed",
    duration_ms: durationMs(total),
    step_timings_ms: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, durationMs(v)])),
    count: Object.keys(timings).length,
  });
  ctx._pipeline_total_s = total;
  ctx._step_timings = timings;
  return ctx;
}

/** P01-P06 in order. Every handled error ends the pipeline with ctx.error = "[Pxx] ...". */
export async function runPreviewPipeline(
  ctx: PipelineContext,
  p01: Step = P01,
  steps: readonly StepDefinition[] = PREVIEW_STEPS,
  env: PipelineEnvironment = {},
): Promise<PipelineContext> {
  const started = performance.now();
  const timings: Record<string, number> = {};
  reportProgress(ctx, 0.0, "预览验证中... | Validating preview inputs...");
  let t0 = performance.now();
  try {
    validateSvgCompensationScope({
      enabled: Boolean(ctx.svg_hole_compensation_enabled),
      imagePath: String(ctx.image_path ?? ""),
      modelingMode: ctx.modeling_mode,
    });
    ctx = await p01(ctx, env);
  } catch (error) {
    if (error instanceof CoreError || !isHandledError(error)) throw error;
    rethrowAllocationError(error);
    ctx.error = `[P01] ${message(error)}`;
    return ctx;
  }
  timings.P01 = seconds(t0);
  if (ctx.error) return ctx;

  if (ctx.modeling_mode === "vector" && String(ctx.image_path ?? "").toLowerCase().endsWith(".svg")) {
    reportProgress(ctx, 0.10, "SVG 矢量预览分析中... | Building vector preview...");
    t0 = performance.now();
    ctx = await vectorBranches.runVectorPreviewBranch(ctx, env);
    timings.P_VECTOR = seconds(t0);
    if (ctx.error) return ctx;
    const total = seconds(started);
    log.debug(`P01 + VectorPreview completed in ${total.toFixed(2)}s`, {
      event: "preview_pipeline_completed",
      duration_ms: durationMs(total),
      mode: "vector",
      step_timings_ms: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, durationMs(v)])),
      count: Object.keys(timings).length,
    });
    ctx._preview_total_s = total;
    ctx._preview_step_timings = timings;
    return ctx;
  }

  for (const { label, run, progressBefore, progressAfter, optional } of steps) {
    reportProgress(ctx, progressBefore, `${label} 执行中...`);
    t0 = performance.now();
    try {
      ctx = await run(ctx, env);
    } catch (error) {
      if (error instanceof CoreError || !isHandledError(error)) throw error;
      rethrowAllocationError(error);
      const fields = { step: label, error_type: (error as Error).name, error_message: message(error) };
      if (optional) {
        log.warning(`Optional step ${label} failed: ${message(error)}`, { event: "preview_optional_step_failed", ...fields });
      } else {
        ctx.error = `[${label}] ${message(error)}`;
        log.error(`Preview pipeline aborted at ${label}: ${message(error)}`, { event: "preview_pipeline_aborted", ...fields });
        return ctx;
      }
    }
    timings[label] = seconds(t0);
    if (ctx.error) return ctx;
    reportProgress(ctx, progressAfter);
  }

  const total = seconds(started);
  log.debug(`P01-P06 completed in ${total.toFixed(2)}s`, {
    event: "preview_pipeline_completed",
    duration_ms: durationMs(total),
    mode: "raster",
    step_timings_ms: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, durationMs(v)])),
    count: Object.keys(timings).length,
  });
  ctx._preview_total_s = total;
  ctx._preview_step_timings = timings;
  return ctx;
}
