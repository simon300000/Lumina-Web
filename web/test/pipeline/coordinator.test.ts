// SPDX-License-Identifier: AGPL-3.0-only
// Tests of coordinator.ts with stand-in steps. The expected behaviour comes from reading
// core/pipeline/coordinator.py of upstream e31d78c8 (no reference run): which errors become ctx.error and
// with which prefix, optional steps, early returns, the export-only path, stop_after_step and the progress
// values. Each step's own results are tested in its own file.
import { describe, expect, test } from "vitest";
import {
  NotPortedError, type PipelineContext, type PipelineEnvironment, RASTER_STEPS, type Step, type StepDefinition,
  runPreviewPipeline, runRasterPipeline, setVectorBranches,
} from "../../src/core/pipeline/coordinator.ts";
import {
  CachedPreviewAnalysisError, CloisonneHoleCompensationError, LoopMaterialError,
} from "../../src/core/errors.ts";
import { Cv2Error } from "../../src/wasm/opencv.ts";
import { KeyError, MemoryError, NotImplementedError, OSError, RuntimeError, ValueError } from "../../src/engine/errors.ts";

const LABELS = ["S02", "S03", "S04", "S05", "S06", "S07", "S08", "S09", "S10", "S11", "S12"];

function steps(overrides: Record<string, Step> = {}): { list: StepDefinition[]; ran: string[] } {
  const ran: string[] = [];
  const list = RASTER_STEPS.map((definition) => ({
    ...definition,
    run: (ctx: PipelineContext, env: PipelineEnvironment) => {
      ran.push(definition.label);
      return overrides[definition.label] ? overrides[definition.label](ctx, env) : ctx;
    },
  }));
  return { list, ran };
}

const s01: Step = (ctx) => ctx;

describe("raster", () => {
  test("the steps are those of upstream, with S04 and S10 optional", () => {
    expect(RASTER_STEPS.map((s) => s.label)).toEqual(LABELS);
    expect(RASTER_STEPS.filter((s) => s.optional).map((s) => s.label)).toEqual(["S04", "S10"]);
  });

  test("all steps run in order and report progress", async () => {
    const progress: [number, string][] = [];
    const { list, ran } = steps();
    const ctx = await runRasterPipeline({ progress: (v: number, d = "") => progress.push([v, d]) }, s01, list);
    expect(ran).toEqual(LABELS);
    expect(progress[0]).toEqual([0.0, "输入验证中... | Validating inputs..."]);
    expect(progress[1]).toEqual([0.05, "S02 执行中..."]);
    expect(progress.at(-1)).toEqual([1.0, ""]);
    expect(Object.keys(ctx._step_timings)).toEqual(["S01", ...LABELS]);
  });

  test("a handled error stops the pipeline with its step", async () => {
    const { list, ran } = steps({ S06: () => { throw new ValueError("bad voxels"); } });
    const ctx = await runRasterPipeline({}, s01, list);
    expect(ctx.error).toBe("[S06] bad voxels");
    expect(ran.at(-1)).toBe("S06");
    const key = await runRasterPipeline({}, s01, steps({ S02: () => { throw new KeyError("lut_rgb"); } }).list);
    expect(key.error).toBe("[S02] 'lut_rgb'");
  });

  test("optional steps only log their errors", async () => {
    const { list, ran } = steps({
      S04: () => { throw new RuntimeError("preview"); },
      S10: () => { throw new ValueError("recipe"); },
    });
    const ctx = await runRasterPipeline({}, s01, list);
    expect(ctx.error).toBeUndefined();
    expect(ran).toEqual(LABELS);
  });

  test("other errors are thrown", async () => {
    await expect(runRasterPipeline({}, s01, steps({ S03: () => { throw new TypeError("bug"); } }).list))
      .rejects.toThrow(TypeError);
    await expect(runRasterPipeline({}, s01, steps({
      S02: () => { throw new CachedPreviewAnalysisError("stale"); },
    }).list)).rejects.toThrow(CachedPreviewAnalysisError);
  });

  test("typed core errors are thrown from every step, also from S01 and optional steps", async () => {
    // LoopMaterialError is also a ValueError, which would otherwise become ctx.error.
    const fail: Step = () => { throw LoopMaterialError.unresolved(3, "unresolved_color"); };
    for (const label of ["S04", "S05"]) {
      await expect(runRasterPipeline({}, s01, steps({ [label]: fail }).list)).rejects.toThrow(LoopMaterialError);
    }
    await expect(runRasterPipeline({}, fail, steps().list)).rejects.toThrow(LoopMaterialError);
    await expect(runPreviewPipeline({}, fail, [])).rejects.toThrow(LoopMaterialError);
    const step = { label: "P03", run: fail, optional: false, progressBefore: 0, progressAfter: 1 };
    await expect(runPreviewPipeline({}, s01, [step])).rejects.toThrow(LoopMaterialError);
    await expect(runRasterPipeline(
      { svg_hole_compensation_enabled: true, enable_cloisonne: true, image_path: "a.svg", modeling_mode: "vector" },
      s01, steps().list)).rejects.toThrow(CloisonneHoleCompensationError);
  });

  test("a failed allocation is a MemoryError, also in optional steps", async () => {
    const failures = [
      new OSError(12, "Cannot allocate memory"),
      new Cv2Error("OpenCV(4.13.0) alloc.cpp:73: error: (-4:Insufficient memory) Failed to allocate 1 bytes"),
    ];
    for (const error of failures) {
      for (const label of ["S04", "S06"]) {
        await expect(runRasterPipeline({}, s01, steps({ [label]: () => { throw error; } }).list))
          .rejects.toThrow(MemoryError);
      }
      await expect(runPreviewPipeline({}, () => { throw error; }, [])).rejects.toThrow(MemoryError);
    }
  });

  test("S01", async () => {
    const failing: Step = () => { throw new ValueError("no LUT"); };
    expect((await runRasterPipeline({}, failing, steps().list)).error).toBe("[S01] no LUT");
    const { list, ran } = steps();
    const withError = await runRasterPipeline({}, (ctx) => ({ ...ctx, error: "plain" }), list);
    expect([withError.error, ran]).toEqual(["plain", []]);
    const exportOnly = await runRasterPipeline({ export_only_3mf_path: "x.3mf" }, (ctx) => ({ ...ctx, error: "e" }), list);
    expect(exportOnly.error).toBe("[S01] e");
    const compensation = await runRasterPipeline(
      { svg_hole_compensation_enabled: true, image_path: "a.png", modeling_mode: "vector" }, s01, list);
    expect(compensation.error).toMatch(/^\[S01\] SVG hole compensation requires an SVG in vector mode/);
    await expect(runRasterPipeline({ is_svg_vector: true }, s01, list)).rejects.toThrow(NotPortedError);
  });

  test("an error that a step returns", async () => {
    const { list } = steps({ S07: (ctx) => ({ ...ctx, error: "[ERROR] Mesh generation failed" }) });
    expect((await runRasterPipeline({}, s01, list)).error).toBe("[ERROR] Mesh generation failed");
    const exportOnly = await runRasterPipeline({ export_only_3mf_path: "x.3mf" }, s01, list);
    expect(exportOnly.error).toBe("[S07] [ERROR] Mesh generation failed");
  });

  test("export only skips S04, S05 without a loop, and everything after S09", async () => {
    const { list, ran } = steps({ S09: (ctx) => ({ ...ctx, out_path: "x.3mf" }) });
    const ctx = await runRasterPipeline({ export_only_3mf_path: "x.3mf" }, s01, list);
    expect(ran).toEqual(["S02", "S03", "S06", "S07", "S08", "S09"]);
    expect(ctx.result_tuple).toEqual(["x.3mf", null, null, "[OK] 3MF exported", null]);
    const withLoop = steps();
    await runRasterPipeline({ export_only_3mf_path: "x.3mf", add_loop: true }, s01, withLoop.list);
    expect(withLoop.ran.slice(0, 3)).toEqual(["S02", "S03", "S05"]);
  });

  test("stop_after_step", async () => {
    const { list, ran } = steps();
    const ctx = await runRasterPipeline({ stop_after_step: "S08" }, s01, list);
    expect([ran.at(-1), ctx._pipeline_stopped_after]).toEqual(["S08", "S08"]);
    expect((await runRasterPipeline({ stop_after_step: "S01" }, s01, list))._pipeline_stopped_after).toBe("S01");
  });

  test("every step gets the environment", async () => {
    const env = { context: { threads: 3 } } as unknown as PipelineEnvironment;
    const seen: unknown[] = [];
    const { list } = steps(Object.fromEntries(LABELS.map((label) => [label, (ctx: PipelineContext, e: PipelineEnvironment) => {
      seen.push(e);
      return ctx;
    }])));
    await runRasterPipeline({}, (ctx, e) => (seen.push(e), ctx), list, env);
    expect(seen).toHaveLength(LABELS.length + 1);
    expect(seen.every((e) => e === env)).toBe(true);
  });

  test("unported steps are NotImplementedErrors, which are handled like upstream's errors", async () => {
    expect(new NotPortedError("x")).toBeInstanceOf(NotImplementedError);
    expect((await runRasterPipeline({}, s01, steps({ S03: () => { throw new NotPortedError("x"); } }).list)).error)
      .toBe("[S03] x");
    const optional = await runRasterPipeline({}, s01, steps({ S04: () => { throw new NotPortedError("x"); } }).list);
    expect(optional.error).toBeUndefined();
    // The default S01 is ported: a missing key is upstream's KeyError.
    expect((await runRasterPipeline({})).error).toBe("[S01] 'image_path'");
  });
});

describe("preview", () => {
  test("the default P01 is ported: a missing key is upstream's KeyError", async () => {
    expect((await runPreviewPipeline({})).error).toBe("[P01] 'image_path'");
  });

  test("errors and the vector branch", async () => {
    const list = ["P02", "P03"].map((label, i) => ({
      label, optional: false, progressBefore: i, progressAfter: i,
      run: label === "P03" ? () => { throw new ValueError("bad image"); } : (ctx: PipelineContext) => ctx,
    }));
    expect((await runPreviewPipeline({}, s01, list)).error).toBe("[P03] bad image");
    await expect(runPreviewPipeline({ modeling_mode: "vector", image_path: "a.SVG" }, s01, list))
      .rejects.toThrow(NotPortedError);
    const done = await runPreviewPipeline({}, s01, [list[0]]);
    expect(Object.keys(done._preview_step_timings)).toEqual(["P01", "P02"]);
  });
});

describe("registered vector branches", () => {
  test("replace S02-S12 and P02-P06, without error handling of their own", async () => {
    const calls: string[] = [];
    const env = { context: undefined };
    setVectorBranches({
      runVectorBranch: (ctx, e) => { calls.push("generate"); expect(e).toBe(env); return { ...ctx, done: true }; },
      runVectorPreviewBranch: (ctx) => {
        calls.push("preview");
        if (ctx.fail) throw new ValueError("bad svg");
        return { ...ctx, error: ctx.stop ? "[ERROR] stopped" : undefined };
      },
    });
    try {
      const { list, ran } = steps();
      expect((await runRasterPipeline({ is_svg_vector: true }, s01, list, env)).done).toBe(true);
      expect(ran).toEqual([]);
      const progress: number[] = [];
      const preview = await runPreviewPipeline(
        { modeling_mode: "vector", image_path: "a.svg", progress: (v: number) => progress.push(v) }, s01, []);
      expect(progress).toEqual([0, 0.1]);
      expect(Object.keys(preview._preview_step_timings)).toEqual(["P01", "P_VECTOR"]);
      expect(typeof preview._preview_total_s).toBe("number");
      const stopped = await runPreviewPipeline({ modeling_mode: "vector", image_path: "a.svg", stop: true }, s01, []);
      expect([stopped.error, stopped._preview_total_s]).toEqual(["[ERROR] stopped", undefined]);
      await expect(runPreviewPipeline({ modeling_mode: "vector", image_path: "a.svg", fail: true }, s01, []))
        .rejects.toThrow(ValueError);
      expect(calls).toEqual(["generate", "preview", "preview", "preview"]);
    } finally {
      setVectorBranches(null);
    }
    await expect(runRasterPipeline({ is_svg_vector: true }, s01, [])).rejects.toThrow(NotPortedError);
  });
});
