// SPDX-License-Identifier: AGPL-3.0-only
// Compares web/src/lib/color_diff.ts with colormath 3.0.0 (NumPy 2.5.5) for the calls Lumina-Layers makes:
//   convert_color(sRGBColor(r, g, b), LabColor)   -> srgbToLab
//   convert_color(LabColor(l, a, b), sRGBColor)   -> labToSrgb, clampRgb
//   delta_e_cie2000(LabColor, LabColor)           -> deltaE2000
// Reference data: tests/fixtures/numerics/color/, made by tools/oracle/gen_numerics_color.py.
//
// Pass criteria, fixed before any result of the TypeScript code was seen (limits from tests/fixtures/tolerances.json):
//  - Colour conversions use pow, cbrt-like powers and a 3x3 matrix whose summation order NumPy does not
//    expose: class float64_math_functions, |diff| <= 1e-12 or relative diff <= 1e-12 (either one passes).
//  - delta_e_cie2000: class delta_e00, |diff| <= 1e-9.
//  - NaN must be at the same positions, and an infinity must have the same sign. -0 equals 0.
//  - Choices made from a result are class E: int(round(clamped_rgb * 255)) clamped to 0..255, the nearest
//    candidate (first index on a tie) and the number of candidates under a threshold.
//  - Rows on which colormath raises must raise the same class (OverflowError "math range error" from
//    math.pow, registered name, not a JavaScript RangeError) with the same message.
//  - A failing value is a failure of the implementation; the limits are not changed to make it pass.
import { describe, expect, it } from 'vitest';
import { serializeError } from '../../src/engine/errors.ts';
import { clampRgb, deltaE2000, labToSrgb, srgbToLab } from '../../src/lib/color_diff.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

const npz = fixtureNpz('color/cases.npz');
const errors = fixtureJson('color/errors.json') as Record<string, Record<string, [string, string]>>;
const table = (name: string) => {
  const entry = npz[name];
  return { data: entry.data as Float64Array, rows: entry.shape[0], width: entry.shape[1] };
};

const MATH = { abs: 1e-12, rel: 1e-12 };
const DELTA_E00 = { abs: 1e-9, rel: 0 };

interface Worst {
  diff: number;
  row: number;
}
const worst: Record<string, Worst> = {};

/** Throws a readable message when `actual` is not within the limits of `expected`. */
function close(name: string, row: number, column: number, actual: number, expected: number, limit: { abs: number; rel: number }) {
  if (Number.isNaN(expected)) {
    expect(actual, `${name} row ${row} column ${column}`).toBeNaN();
    return;
  }
  if (!Number.isFinite(expected)) {
    expect(actual, `${name} row ${row} column ${column}`).toBe(expected);
    return;
  }
  const diff = Math.abs(actual - expected);
  const entry = (worst[name] ??= { diff: 0, row });
  if (diff > entry.diff) Object.assign(entry, { diff, row });
  const ok = diff <= limit.abs || diff <= limit.rel * Math.abs(expected);
  expect(ok, `${name} row ${row} column ${column}: ${actual} vs ${expected} (diff ${diff})`).toBe(true);
}

function expectError(name: string, row: number, run: () => unknown) {
  const [cls, message] = errors[name][String(row)];
  let error: unknown;
  try {
    run();
  } catch (e) {
    error = e;
  }
  expect(error, `${name} row ${row} must throw`).toBeInstanceOf(Error);
  expect(serializeError(error).registered, `${name} row ${row}`).toBe(cls);
  expect((error as Error).message, `${name} row ${row}`).toBe(message);
}

/** Python's round(): halves go to the even integer. */
function pyRound(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

describe('srgbToLab', () => {
  it('matches convert_color(sRGBColor, LabColor)', () => {
    const input = table('rgb_to_lab_in');
    const output = table('rgb_to_lab_out');
    expect(input.rows).toBeGreaterThan(5000);
    for (let row = 0; row < input.rows; row++) {
      const [r, g, b] = input.data.subarray(row * 3, row * 3 + 3);
      if (errors.rgb_to_lab[String(row)]) {
        expectError('rgb_to_lab', row, () => srgbToLab(r, g, b));
        continue;
      }
      const lab = srgbToLab(r, g, b);
      for (let c = 0; c < 3; c++) close('rgb_to_lab', row, c, lab[c], output.data[row * 3 + c], MATH);
    }
  });
});

describe('labToSrgb', () => {
  it('matches convert_color(LabColor, sRGBColor), also clamped and rounded as lut_manager does', () => {
    const input = table('lab_to_rgb_in');
    const output = table('lab_to_rgb_out');
    const eight = table('lab_to_rgb8_out');
    expect(input.rows).toBeGreaterThan(3000);
    for (let row = 0; row < input.rows; row++) {
      const [l, a, b] = input.data.subarray(row * 3, row * 3 + 3);
      if (errors.lab_to_rgb[String(row)]) {
        expectError('lab_to_rgb', row, () => labToSrgb(l, a, b));
      } else {
        const rgb = labToSrgb(l, a, b);
        for (let c = 0; c < 3; c++) {
          close('lab_to_rgb', row, c, rgb[c], output.data[row * 6 + c], MATH);
          close('lab_to_rgb clamped', row, c, clampRgb(rgb[c]), output.data[row * 6 + 3 + c], MATH);
        }
      }
      // upstream: max(0, min(255, int(round(srgb.clamped_rgb_r * 255)))), after the conversion
      const rounded = () => {
        const rgb = labToSrgb(l, a, b);
        return rgb.map((v) => {
          const scaled = clampRgb(v) * 255;
          if (Number.isNaN(scaled)) throw new RangeError('cannot convert float NaN to integer');
          return Math.max(0, Math.min(255, pyRound(scaled)));
        });
      };
      const failure = errors.lab_to_rgb8[String(row)];
      if (failure && failure[0] === 'OverflowError') {
        expectError('lab_to_rgb8', row, rounded);
      } else if (failure) {
        expect(() => rounded(), `lab_to_rgb8 row ${row}`).toThrow('cannot convert float NaN to integer');
      } else {
        expect(rounded(), `lab_to_rgb8 row ${row}`).toEqual([...eight.data.subarray(row * 3, row * 3 + 3)]);
      }
    }
  });
});

describe('deltaE2000', () => {
  it('matches delta_e_cie2000 within 1e-9', () => {
    const input = table('delta_e_in');
    const output = table('delta_e_out');
    expect(input.rows).toBeGreaterThan(7000);
    for (let row = 0; row < input.rows; row++) {
      const v = input.data.subarray(row * 6, row * 6 + 6);
      const result = deltaE2000([v[0], v[1], v[2]], [v[3], v[4], v[5]]);
      close('delta_e', row, 0, result, output.data[row], DELTA_E00);
    }
  });

  it('picks the same nearest colour and the same counts under a threshold', () => {
    const query = table('nearest_query');
    const candidates = table('nearest_candidates');
    const expected = npz.nearest_expected.data as BigInt64Array;
    for (let q = 0; q < query.rows; q++) {
      const lab = [...query.data.subarray(q * 3, q * 3 + 3)] as [number, number, number];
      let best = 0;
      let bestValue = Infinity;
      let under5 = 0;
      let under23 = 0;
      for (let c = 0; c < candidates.rows; c++) {
        const d = deltaE2000(lab, [...candidates.data.subarray(c * 3, c * 3 + 3)] as [number, number, number]);
        if (d < bestValue) [best, bestValue] = [c, d]; // numpy.argmin: the first smallest
        if (d < 5) under5++;
        if (d < 2.3) under23++;
      }
      expect([best, under5, under23], `query ${q}`).toEqual([...expected.subarray(q * 3, q * 3 + 3)].map(Number));
    }
  });

  it('reports the largest differences', () => {
    // Not a pass criterion; the numbers go into the handoff file.
    console.log(JSON.stringify(worst));
  });
});
