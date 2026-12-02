// SPDX-License-Identifier: AGPL-3.0-only
// Runs core/color_analyzer.ts on the stored inputs. Used in Node by web/test/lut_color_analyzer.test.ts and in
// the Worker of each browser by lut_color_analyzer.spec.ts.
import { setLogSink } from "../../../../web/src/api/structured_logging.ts";
import { ColorAnalyzer, analyzeRecommendedColors } from "../../../../web/src/core/color_analyzer.ts";
import { serializeError } from "../../../../web/src/engine/errors.ts";
import { initImageCodec } from "../../../../web/src/lib/pillow_open.ts";
import type { ImageArray } from "../../../../web/src/lib/types.ts";
import { type OpenCV, loadOpenCV } from "../../../../web/src/wasm/opencv.ts";

interface ImageSpec {
  kind: "noise" | "gradient" | "blocks" | "runs" | "unique";
  w: number;
  h: number;
  seed?: number;
  colors?: number;
  block?: number;
  noise?: number;
  runs?: [count: number, r: number, g: number, b: number][];
}

export interface Outcome {
  value?: Record<string, number>;
  error?: [type: string | null, message: string];
  steps: Record<string, unknown>;
  logs: [level: string, message: string][];
}

export interface AnalyzerFixture {
  formulas: ({ spec: ImageSpec; width: number | string } & Outcome)[];
  files: ({ name: string; data?: string; width: number } & Outcome)[];
  missing: { default: Record<string, number>; missing_file: Record<string, number>; dict: Record<string, number> };
  quiet: Outcome;
  scores: {
    ratios: number[]; hue: string[]; concentration: number[]; edge: number[]; unique: string;
    colors: [number, number][]; align: string;
  };
  factors: [width: number, factor: number][];
  rounding: Record<string, string>;
}

const limit = (value: number | string) =>
  typeof value === "number" ? value : { nan: NaN, inf: Infinity, "-inf": -Infinity }[value]!;

/** uint32 values, as in gen_lut_color_analyzer.py. */
function hashed(n: number, seed: number): Uint32Array {
  return Uint32Array.from({ length: n }, (_, i) => {
    let x = (i + seed) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 15), 0xc2b2ae35);
    return x ^ (x >>> 16);
  });
}

function makeImage(spec: ImageSpec): ImageArray {
  const { kind, w, h, seed = 0, colors = 0, block = 1 } = spec;
  const data = new Uint8Array(w * h * 3);
  const each = (color: (i: number, x: number, y: number) => readonly number[]) => {
    for (let i = 0; i < w * h; i++) data.set(color(i, i % w, Math.floor(i / w)), i * 3);
  };
  if (kind === "noise") {
    data.set(hashed(w * h * 3, seed).map((v) => v >>> 24));
  } else if (kind === "gradient") {
    each((_, x, y) => [
      Math.floor((x * 255) / Math.max(1, w - 1)), Math.floor((y * 255) / Math.max(1, h - 1)), (x + y) % 256,
    ]);
  } else if (kind === "blocks") {
    const palette = hashed(colors * 3, seed).map((v) => v >>> 24);
    const noise = hashed(w * h * 3, seed + 1000).map((v) => v % (spec.noise! + 1));
    each((i, x, y) => {
      const c = ((Math.floor(x / block) + Math.floor(y / block) * 7) % colors) * 3;
      return [0, 1, 2].map((k) => Math.min(255, palette[c + k]! + noise[i * 3 + k]!));
    });
  } else if (kind === "runs") {
    const pixels = spec.runs!.flatMap(([count, ...rgb]) => new Array<number[]>(count).fill(rgb));
    each((i) => pixels[i]!);
  } else {
    each((pixel) => {
      const i = Math.min(pixel, colors - 1);
      return [(i % 32) * 8, (Math.floor(i / 32) % 32) * 8, Math.floor(i / 1024) * 8 + (i % 8)];
    });
  }
  return { data, height: h, width: w, channels: 3 };
}

/** The same value as array_digest() for a uint8 image. */
async function digest({ data, height, width, channels }: ImageArray) {
  const shape = [height, width, channels];
  const head = new TextEncoder().encode(`|u1|${shape.join(",")}|`);
  const bytes = new Uint8Array(head.length + data.length);
  bytes.set(head);
  bytes.set(data, head.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return { shape, sha256: Array.from(hash, (v) => v.toString(16).padStart(2, "0")).join("") };
}

let logs: [string, string][] = [];

async function outcome(
  cv: OpenCV, file: Uint8Array | null, width: number, image?: ImageArray, verbose = true, extension?: string,
): Promise<Outcome> {
  const steps: Record<string, unknown> = {};
  let resized: ImageArray | undefined;
  // Records the result of each step, as the generator does.
  class Recorder extends ColorAnalyzer {
    static override async loadImage(...args: Parameters<typeof ColorAnalyzer.loadImage>) {
      return image ?? (await super.loadImage(...args));
    }
    static override resizeForAnalysis(...args: Parameters<typeof ColorAnalyzer.resizeForAnalysis>) {
      return (resized = super.resizeForAnalysis(...args));
    }
    static override calcUniqueColors(...args: Parameters<typeof ColorAnalyzer.calcUniqueColors>) {
      return (steps._calc_unique_colors = super.calcUniqueColors(...args));
    }
    static override calcHueDistribution(...args: Parameters<typeof ColorAnalyzer.calcHueDistribution>) {
      return (steps._calc_hue_distribution = super.calcHueDistribution(...args));
    }
    static override calcColorConcentration(...args: Parameters<typeof ColorAnalyzer.calcColorConcentration>) {
      return (steps._calc_color_concentration = super.calcColorConcentration(...args));
    }
    static override calcEdgeComplexity(...args: Parameters<typeof ColorAnalyzer.calcEdgeComplexity>) {
      return (steps._calc_edge_complexity = super.calcEdgeComplexity(...args));
    }
  }
  logs = [];
  const before = image && (await digest(image)).sha256;
  let result: Pick<Outcome, "value" | "error">;
  try {
    result = { value: { ...(await Recorder.analyze(cv, file, width, verbose, extension)) } };
  } catch (error) {
    result = { error: [serializeError(error).registered, (error as Error).message] };
  }
  const recorded = logs;
  if (image && (await digest(image)).sha256 !== before) throw new Error("the image was changed");
  if (resized) steps._resize_for_analysis = await digest(resized);
  return { ...result, steps, logs: recorded };
}

/** The results, in the same form as the fixture. `common` has the files of tests/fixtures/common/images. */
export async function run(fixture: AnalyzerFixture, common: Record<string, Uint8Array>): Promise<unknown> {
  const cv = await loadOpenCV();
  await initImageCodec();
  setLogSink((text) => {
    const { level, message } = JSON.parse(text) as Record<string, string>;
    logs.push([level!, message!.replace(/\d+\.\d\ds/g, "#s")]);
  });
  const formulas: unknown[] = [];
  for (const { spec, width } of fixture.formulas) {
    formulas.push({ spec, width, ...(await outcome(cv, new Uint8Array(1), limit(width), makeImage(spec))) });
  }
  const files: unknown[] = [];
  for (const { name, data, width } of fixture.files) {
    const bytes = data === undefined ? common[name]! : Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")) : undefined;
    files.push({ name, ...(data === undefined ? {} : { data }), width, ...(await outcome(cv, bytes, width, undefined, true, extension)) });
  }
  const missing = { ...(await ColorAnalyzer.analyze(cv, null)) };
  const { ratios } = fixture.scores;
  const range = (n: number, call: (v: number) => unknown) => Array.from({ length: n }, (_, v) => call(v));
  return {
    formulas,
    files,
    missing: { default: missing, missing_file: missing, dict: await analyzeRecommendedColors(cv, null) },
    quiet: await outcome(cv, common["gray8.png"]!, 60, undefined, false),
    scores: {
      ratios,
      hue: range(13, (bins) => ratios.map((ratio) => ColorAnalyzer.scoreHue(bins, ratio)).join(" ")),
      concentration: ratios.map((ratio) => ColorAnalyzer.scoreConcentration(ratio)),
      edge: ratios.map((ratio) => ColorAnalyzer.scoreEdge(ratio)),
      unique: range(1101, (v) => ColorAnalyzer.scoreUniqueColors(v)).join(" "),
      colors: range(101, (v) => ColorAnalyzer.complexityToColors(v)),
      align: range(701, (v) => ColorAnalyzer.alignToCommon(v)).join(" "),
    },
    factors: fixture.factors.map(([width]) => [width, ColorAnalyzer.calcWidthFactor(width)]),
    rounding: Object.fromEntries(Object.keys(fixture.rounding).map((key) => {
      const base = Number(key);
      let text = "";
      for (let k = base; k <= Math.floor((base * 5) / 2); k++) {
        for (let j = -2; j <= 2; j++) {
          const width = 60 * (k / base) * (k / base) * (1 + j * 2 ** -52);
          text += Number(Math.trunc(base * ColorAnalyzer.calcWidthFactor(width)) >= k);
        }
      }
      return [key, text];
    })),
  };
}
