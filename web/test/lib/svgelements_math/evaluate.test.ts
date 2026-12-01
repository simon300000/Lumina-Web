// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A one-time comparison of math functions, for the cases that fail with JavaScript's own functions. The method was
 * committed before any implementation was run:
 *
 * - The candidates replace sin, cos, tan, asin, acos, atan and atan2, and NumPy's sin and cos. log and pow are not
 *   replaced. There will be no other candidates:
 *   1. "javascript": the functions of the engine, for comparison.
 *   2. "musl": musl 1.2.6 from Emscripten 7.0.1 (MIT). These functions are FreeBSD's msun.
 *   3. "correct rounding": the nearest double to the exact result. The result is unique, so a correctly rounded
 *      library such as CORE-MATH gives the same values and is not tried separately. For sin and cos, it is the
 *      method of exactSinCos in pillow_geometry.ts with more bits.
 *   4. "repository": the functions that the port already has: correctly rounded sin and cos (pillow_geometry.ts),
 *      atan2 of numerics-color (color_diff.ts, d88b6c82), and JavaScript's for the rest.
 * - Function check: the results for all recorded arguments (libm.json.gz, read only) are compared exactly.
 * - Sample check, which decides: every sample in tests/fixtures/svgelements without text elements is compared with
 *   the original rules in svgelements.test.ts. The samples in svgelements_extra are counted separately.
 * - A candidate can only be adopted if all samples of tests/fixtures/svgelements pass. Otherwise the search ends,
 *   the functions stay as they are, and all differences stay failures. Equal results in all browsers would not
 *   change this: they are not the results of the original.
 *
 * Result (Node 24): no candidate passes all samples of tests/fixtures/svgelements, so none was adopted. Failed samples
 * there and in svgelements_extra: javascript 8 and 16, musl 8 and 17, correct rounding 5 and 11, repository 10 and 16.
 *
 * Run: web/test/lib/svgelements_math/build_musl.sh
 *      SVGELEMENTS_MATH=1 pnpm exec vitest run test/lib/svgelements_math   (in web/)
 * The counts are written to build/svgelements-report/math.json.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, it, vi } from "vitest";
import { initElementTree } from "../../../src/lib/element_tree.ts";
import { type Row, runCase } from "../svgelements_cases.ts";

type MathFunction = (...args: number[]) => number;

const active = vi.hoisted(() => ({ functions: null as Record<string, (...args: number[]) => number> | null }));
vi.mock("../../../src/lib/py_math.ts", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const replaced = Object.entries(original).map(([name, value]) => {
    const candidate = { numpySin: "sin", numpyCos: "cos" }[name] ?? name;
    if (!/^(a?sin|a?cos|a?tan|atan2)$/.test(candidate)) return [name, value];
    const own = value as MathFunction;
    return [name, (...args: number[]) => {
      // The original function also raises the errors.
      const result = own(...args);
      const replacement = active.functions?.[candidate];
      return replacement && args.every(Number.isFinite) && Number.isFinite(result) ? replacement(...args) : result;
    }];
  });
  return Object.fromEntries(replaced) as object;
});

const repository = new URL("../../../../", import.meta.url);
const load = (name: string): any =>
  JSON.parse(gunzipSync(readFileSync(new URL(`tests/fixtures/${name}.json.gz`, repository))).toString("utf8"));

// --- Correct rounding with fixed-point integers ---

const BITS = 1300n;
const ONE = 1n << BITS;
const bits = new DataView(new ArrayBuffer(8));

/** The exact value of a finite double as a fixed-point integer (values below 2^-1300 do not exist here). */
function fixed(x: number): bigint {
  bits.setFloat64(0, x);
  const raw = bits.getBigUint64(0);
  const exponent = raw >> 52n & 0x7ffn;
  const mantissa = (raw & 0xfffffffffffffn) | (exponent === 0n ? 0n : 1n << 52n);
  const shift = BITS + (exponent === 0n ? 1n : exponent) - 1075n;
  const value = mantissa << shift;
  return raw >> 63n ? -value : value;
}

/** The nearest double to a / b. */
function nearest(a: bigint, b: bigint): number {
  if (a === 0n) return 0;
  const negative = a < 0n !== b < 0n;
  let top = a < 0n ? -a : a;
  let bottom = b < 0n ? -b : b;
  // A 70-bit quotient, whose last bit records whether anything is left, is rounded once by Number().
  const shift = 70 - (top.toString(2).length - bottom.toString(2).length);
  if (shift > 0) top <<= BigInt(shift);
  else bottom <<= BigInt(-shift);
  const quotient = top / bottom | (top % bottom === 0n ? 0n : 1n);
  // All results here are normal numbers.
  const result = Number(quotient) * 2 ** Math.trunc(-shift / 2) * 2 ** (-shift - Math.trunc(-shift / 2));
  return negative ? -result : result;
}

const multiply = (a: bigint, b: bigint) => a * b >> BITS;

/** atan(a / b) for positive values: halves the angle with sqrt until the series converges quickly. */
function fixedAtan(a: bigint, b: bigint): bigint {
  if (a > b) return (PI >> 1n) - fixedAtan(b, a);
  let x = (a << BITS) / b;
  let doublings = 0n;
  while (x > ONE >> 12n) {
    x = (x << BITS) / (ONE + squareRoot(ONE + multiply(x, x)));
    doublings += 1n;
  }
  const square = multiply(x, x);
  let sum = 0n;
  for (let term = x, n = 1n; term !== 0n; n += 2n) {
    sum += term / n;
    term = -multiply(term, square);
  }
  return sum << doublings;
}

/** The square root of a fixed-point number (Newton). */
function squareRoot(value: bigint): bigint {
  const target = value << BITS;
  if (target === 0n) return 0n;
  let root = 1n << BigInt((target.toString(2).length + 1) >> 1);
  for (let next = (root + target / root) >> 1n; next < root; next = (root + target / root) >> 1n) root = next;
  return root;
}

/** Machin's formula. */
const PI = (() => {
  const inverse = (n: bigint): bigint => {
    let sum = 0n;
    for (let term = ONE / n, k = 1n; term !== 0n; k += 2n) {
      sum += term / k;
      term = -term / (n * n);
    }
    return sum;
  };
  return 16n * inverse(5n) - 4n * inverse(239n);
})();

function fixedSinCos(x: number): [bigint, bigint] {
  const value = fixed(x) % (2n * PI);
  const square = multiply(value, value);
  const series = (first: bigint, start: bigint): bigint => {
    let sum = 0n;
    for (let term = first, n = start; term !== 0n; n += 2n) {
      sum += term;
      term = -multiply(term, square) / (n * (n + 1n));
    }
    return sum;
  };
  return [series(value, 2n), series(ONE, 1n)];
}

const cache = new Map<string, number>();
const cached = (name: string, calculate: MathFunction): MathFunction => (...args) => {
  const key = `${name} ${args.join(" ")}`;
  let result = cache.get(key);
  if (result === undefined) cache.set(key, result = calculate(...args));
  return result;
};

const signed = (value: number, sign: number) => sign < 0 ? -value : value;

const correctlyRounded: Record<string, MathFunction> = {
  sin: cached("sin", (x) => x === 0 ? x : nearest(fixedSinCos(x!)[0], ONE)),
  cos: cached("cos", (x) => nearest(fixedSinCos(x!)[1], ONE)),
  tan: cached("tan", (x) => x === 0 ? x : nearest(...fixedSinCos(x!))),
  atan: cached("atan", (x) => x === 0 ? x! : signed(nearest(fixedAtan(fixed(Math.abs(x!)), ONE), ONE), x!)),
  asin: cached("asin", (x) => {
    if (x === 0) return x;
    const value = fixed(Math.abs(x!));
    const other = squareRoot(ONE - multiply(value, value));
    return signed(nearest(other === 0n ? PI >> 1n : fixedAtan(value, other), ONE), x!);
  }),
  acos: cached("acos", (x) => {
    if (x === 1) return 0;
    const value = fixed(x!);
    const other = squareRoot(ONE - multiply(value, value));
    if (value === 0n) return nearest(PI >> 1n, ONE);
    return nearest(value > 0n ? fixedAtan(other, value) : PI - fixedAtan(other, -value), ONE);
  }),
  atan2: cached("atan2", (y, x) => {
    if (y === 0 || x === 0) return Math.atan2(y!, x!);
    const angle = fixedAtan(fixed(Math.abs(y!)), fixed(Math.abs(x!)));
    return signed(nearest(x! < 0 ? PI - angle : angle, ONE), y!);
  }),
};

// --- The other candidates ---

/** From web/src/lib/color_diff.ts of numerics-color (d88b6c82). */
function numericsAtan2(y: number, x: number): number {
  if (!(x < 0) || y === 0 || !Number.isFinite(x) || !Number.isFinite(y)) return Math.atan2(y, x);
  const t = Math.atan(Math.abs(y / x));
  const hi = Math.PI - t;
  const sum = hi + ((Math.PI - hi - t) + 1.2246467991473532e-16);
  return y < 0 ? -sum : sum;
}

async function loadMusl(): Promise<Record<string, MathFunction>> {
  const bytes = readFileSync(new URL("build/svgelements-math/musl.wasm", repository));
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return Object.fromEntries(
    ["sin", "cos", "tan", "asin", "acos", "atan", "atan2"]
      .map((name) => [name, instance.exports[`m_${name}`] as MathFunction]),
  );
}

beforeAll(initElementTree);

describe.runIf(process.env.SVGELEMENTS_MATH)("evaluation of math functions", () => {
  it("counts the samples that pass", { timeout: 3_600_000 }, async () => {
    const candidates: Record<string, Record<string, MathFunction> | null> = {
      javascript: null,
      musl: await loadMusl(),
      "correct rounding": correctlyRounded,
      repository: {
        sin: correctlyRounded.sin!,
        cos: correctlyRounded.cos!,
        atan2: numericsAtan2 as MathFunction,
      },
    };
    const recorded: Record<string, number[][]> = load("svgelements/libm").functions;
    const samples = ["svgelements", "svgelements_extra"].flatMap((directory) =>
      ["paths", "transforms", "shapes", "documents"].flatMap((section) => {
        if (directory === "svgelements_extra" && (section === "transforms" || section === "shapes")) return [];
        const data = load(`${directory}/${section}`);
        return ((data.cases ?? data) as Row[])
          .map((item, index) => ({ directory, section, index, item, options: data.options }))
          .filter(({ item }) => !/<(?:[\w.-]+:)?(?:text|tspan)\b/.test(item.source ?? ""));
      })
    );

    const report: Row = {};
    for (const [candidate, functions] of Object.entries(candidates)) {
      const functionCounts: Row = {};
      for (const [name, rows] of Object.entries(recorded)) {
        const own = (Math as unknown as Record<string, MathFunction>)[name];
        const evaluate = functions?.[name] ?? own;
        if (name.startsWith("numpy") || name === "log" || !evaluate) continue;
        const finite = rows.filter((row) => row.every((value) => typeof value === "number"));
        const different = finite.filter((row) => evaluate(...row.slice(0, -1)) !== row.at(-1)).length;
        functionCounts[name] = { equal: finite.length - different, different };
      }
      const sampleCounts: Row = {};
      const failed: string[] = [];
      active.functions = functions;
      for (const { directory, section, index, item, options } of samples) {
        const count = sampleCounts[`${directory}/${section}`] ??= { passed: 0, failed: 0 };
        if (runCase(section, item, options).differences.length === 0) count.passed += 1;
        else {
          count.failed += 1;
          failed.push(`${directory}/${section} ${index}`);
        }
      }
      active.functions = null;
      report[candidate] = { functions: functionCounts, samples: sampleCounts, failed };
    }
    mkdirSync(new URL("build/svgelements-report/", repository), { recursive: true });
    writeFileSync(new URL("build/svgelements-report/math.json", repository), JSON.stringify(report, null, 1));
  });
});
