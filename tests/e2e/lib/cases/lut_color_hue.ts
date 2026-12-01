// SPDX-License-Identifier: AGPL-3.0-only
// Runs core/color_matching_hue_aware.ts on the stored inputs. Used in Node by web/test/lut_color_hue.test.ts and
// in the Worker of each browser by lut_color_hue.spec.ts.
import { HueAwareColorMatcher, type HueMatcherOptions } from "../../../../web/src/core/color_matching_hue_aware.ts";
import { serializeError } from "../../../../web/src/engine/errors.ts";
import { loadOpenCV } from "../../../../web/src/wasm/opencv.ts";

type Outcome = { value: unknown } | { error: [type: string | null, message: string] };
type Numbers = (number | string)[];

export interface WeightCase {
  options: {
    hue_weight?: number | string; preset?: string; w_L?: number; w_C?: number; w_H?: number;
  };
  weights: Numbers;
  match: number;
}

export interface HueFixture {
  directions: { equal: boolean; hues: number; nearest: Record<string, object> };
  pairs: { count: number; below: number };
  searches: { count: number; below: number };
  inputs: number;
  matches: { lut: string; k: number; gate: number; key: string; dark: number }[];
  cubes: { lut: string; blocks: string }[];
  floats: { lab: string; k: number; gate: number; key: string }[];
  weights: WeightCase[];
  switch: WeightCase[];
  errors: Record<string, Outcome>;
  error_lut: number[][];
}

export interface HueResults {
  sameDirection: boolean;
  hues: number;
  angles: Float64Array;
  pairs: Uint8Array;
  searches: Uint8Array;
  matches: { result: Int32Array; dark: number }[];
  cubes: string[];
  floats: Int32Array[];
  weights: { weights: Numbers; match: number }[];
  switch: number[];
  errors: Record<string, Outcome>;
}

function attempt(call: () => unknown): Outcome {
  try {
    return { value: call() };
  } catch (error) {
    return { error: [serializeError(error).registered, (error as Error).message] };
  }
}

const read = (value: number | string) =>
  typeof value === "number" ? value : { nan: NaN, inf: Infinity, "-inf": -Infinity }[value]!;
const write = (value: number) =>
  Number.isFinite(value) ? value : Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";

/** The first n uint8 colours of a seed, as in gen_lut_color_hue.py. */
function bytesOf(n: number, seed: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length: n * 3 }, (_, i) => {
    let x = (i + seed) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 15), 0xc2b2ae35);
    return (x ^ (x >>> 16)) >>> 24;
  });
}

function cube(size: number, value: (i: number) => number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(size ** 3 * 3);
  for (let i = 0; i < size ** 3; i++) {
    data.set([value(Math.floor(i / size / size)), value(Math.floor(i / size) % size), value(i % size)], i * 3);
  }
  return data;
}

/** `arrays` has the arrays of hue.npz. `luts` has the colours of all LUTs. */
export async function run(
  fixture: HueFixture, arrays: Record<string, Int8Array | Int32Array | Uint8Array | Uint16Array | Float64Array>,
  luts: Record<string, Uint8Array<ArrayBuffer>>,
): Promise<HueResults> {
  const cv = await loadOpenCV();
  const toLab = (rgb: Uint8Array<ArrayBuffer>) => HueAwareColorMatcher.rgbToLab(cv, rgb);
  const create = (rgb: Uint8Array<ArrayBuffer>, options: HueMatcherOptions, lab = toLab(rgb)) =>
    new HueAwareColorMatcher(cv, rgb, lab, options);

  const hueOf = (a: number, b: number) =>
    HueAwareColorMatcher.labToLch(Float64Array.of(0, a + 128, b + 128))[2]!;
  const allLab = new Float64Array(65536 * 3);
  for (let i = 0; i < 65536; i++) allLab.set([0, i >> 8, i & 255], i * 3);
  const allLch = HueAwareColorMatcher.labToLch(allLab);
  const at = (a: number, b: number) => allLch[((a + 128) * 256 + b + 128) * 3 + 2]!;
  const gcd = (a: number, b: number): number => (b === 0 ? Math.abs(a) : gcd(b, a % b));
  let sameDirection = true;
  for (let a = -128; a < 128; a++) {
    for (let b = -128; b < 128; b++) {
      const divisor = Math.max(1, gcd(a, b));
      if (at(a, b) !== at(a / divisor, b / divisor)) sameDirection = false;
    }
  }

  const pairs = arrays.pairs!;
  const below = Uint8Array.from({ length: pairs.length / 4 }, (_, i) => {
    const [a, b, c, d] = pairs.slice(i * 4, i * 4 + 4) as unknown as [number, number, number, number];
    return Number(HueAwareColorMatcher.hueDiff(hueOf(a, b), hueOf(c, d)) < 45);
  });

  const searchRgb = arrays.search_rgb as Uint8Array<ArrayBuffer>;
  const searches = Uint8Array.from({ length: searchRgb.length / 9 }, (_, i) => {
    const matcher = create(searchRgb.slice(i * 9 + 3, i * 9 + 9), { hueWeight: 0.5 });
    return matcher.matchColorsBatch(searchRgb.slice(i * 9, i * 9 + 3), 32)[0]!;
  });

  const grays = Uint8Array.from({ length: 768 }, (_, i) => Math.floor(i / 3));
  const grid = cube(17, (i) => Math.min(i * 16, 255));
  const hashed = bytesOf(2000, 1);
  const inputs = new Uint8Array(grid.length + grays.length + hashed.length);
  inputs.set(grid);
  inputs.set(grays, grid.length);
  inputs.set(hashed, grid.length + grays.length);
  if (inputs.length !== fixture.inputs * 3) throw new Error("other inputs than the generator");

  const matches = fixture.matches.map(({ lut, k, gate }) => {
    const matcher = create(luts[lut]!, { hueWeight: 0.4, chromaGate: gate });
    return { result: matcher.matchColorsBatch(inputs, k), dark: matcher.darkSubsetCount };
  });

  const colors = cube(64, (i) => i * 4 + 2);
  const cubes: string[] = [];
  for (const { lut } of fixture.cubes) {
    const result = create(luts[lut]!, { hueWeight: 1 }).matchColorsBatch(colors, 32);
    const blocks: string[] = [];
    for (let i = 0; i < result.length; i += 4096) {
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", result.slice(i, i + 4096)));
      blocks.push(Array.from(hash.subarray(0, 4), (v) => v.toString(16).padStart(2, "0")).join(""));
    }
    cubes.push(blocks.join(" "));
  }

  const floats = fixture.floats.map(({ lab, k, gate }) =>
    create(luts.random!, { hueWeight: 0.3, chromaGate: gate }, arrays[lab] as Float64Array).matchColorsBatch(hashed, k));

  const probeLut = Uint8Array.of(160, 160, 160, 255, 40, 40);
  const probe = Uint8Array.of(190, 140, 140);
  const weigh = ({ options }: WeightCase) => {
    const { hue_weight: hueWeight, preset, w_L: wL, w_C: wC, w_H: wH } = options;
    const matcher = create(probeLut, {
      ...(hueWeight === undefined ? {} : { hueWeight: read(hueWeight) }), preset, wL, wC, wH,
    });
    return { weights: [matcher.wL, matcher.wC, matcher.wH].map(write), match: matcher.matchColorsBatch(probe)[0]! };
  };

  const three = Uint8Array.from(fixture.error_lut.flat());
  const none = new Uint8Array(0);
  const withValue = (value: number) => {
    const lab = toLab(three);
    lab[4] = value;
    return lab;
  };
  const hue = { hueWeight: 0.5 };
  const errors = {
    nan: attempt(() => void create(three, hue, withValue(NaN)) ?? null),
    infinite: attempt(() => void create(three, hue, withValue(Infinity)) ?? null),
    k_0: attempt(() => [...create(three, hue).matchColorsBatch(three, 0)]),
    empty_lut: attempt(() => [...create(none, hue, new Float64Array(0)).matchColorsBatch(three)]),
    empty_lut_plain: attempt(() => [...create(none, {}, new Float64Array(0)).matchColorsBatch(three)]),
    empty_input: attempt(() => [...create(three, hue).matchColorsBatch(none)]),
    empty_input_plain: attempt(() => [...create(three, {}).matchColorsBatch(none)]),
  };

  return {
    sameDirection,
    hues: new Set(Array.from({ length: 65536 }, (_, i) => allLch[i * 3 + 2]!)).size,
    angles: Float64Array.from(arrays.angle_index as Int32Array, (i) => allLch[i * 3 + 2]!),
    pairs: below,
    searches,
    matches,
    cubes,
    floats,
    weights: fixture.weights.map(weigh),
    switch: fixture.switch.map((item) => weigh(item).match),
    errors,
  };
}
