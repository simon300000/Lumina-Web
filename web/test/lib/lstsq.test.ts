// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/lstsq.ts against numpy.linalg.lstsq(a, b, rcond=None) of NumPy 2.5.5 (macOS arm64, Accelerate).
// Reference: tools/oracle/gen_numerics_lstsq.py -> tests/fixtures/numerics/lstsq.json (floats as bits).
//
// Rules, written with the references and before lstsq.ts was changed:
// - Non-finite values in `a` (NaN, +inf, -inf; one value, a column, or with b): the original raises
//   numpy.linalg.LinAlgError("SVD did not converge in Linear Least Squares"), a ValueError. E: the port
//   throws LinAlgError (so also instanceof ValueError) with the same message.
// - Non-finite values only in `b`: the original returns x without an error. E for the class of every
//   value (NaN, +inf, -inf or finite); finite values like the finite cases.
// - Finite problems, including the "cutoff" group: |x - ref| <= 1e-9 * max(1, |ref|) for every value,
//   the limit of the existing colorchecker tests for lstsq (tests/fixtures/colorchecker/rules.json).
//   Which singular values count as zero follows from x: a different decision changes x far beyond this limit.
// - cutoff: the smallest singular value is f * eps * max(m, n) * s_max for f in 0.5 ... 2. The original's
//   computed value differs from the constructed one by up to a few percent, so cases whose computed value
//   (field svd) lies within 1% of the cutoff are a real risk for any other SVD. They are compared like all
//   others; a difference is reported, not excused.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LinAlgError, ValueError } from '../../src/engine/errors.ts';
import { lstsq } from '../../src/lib/lstsq.ts';

const ref = JSON.parse(readFileSync(new URL('../../../tests/fixtures/numerics/lstsq.json', import.meta.url), 'utf8'));
const f64 = (text: string) => new DataView(Uint8Array.from(Buffer.from(text.slice(4), 'hex')).buffer).getFloat64(0);
const values = (list: string[]) => Float64Array.from(list, f64);
const kind = (v: number) => (Number.isNaN(v) ? 'nan' : v === Infinity ? 'inf' : v === -Infinity ? '-inf' : 'finite');

function check(c: any): string[] {
  const a = values(c.a);
  const b = values(c.b);
  let x: Float64Array;
  try {
    x = lstsq(a, c.m, c.n, b, c.k);
  } catch (error) {
    if (!c.error) return [`throws ${error}`];
    const ok = error instanceof LinAlgError && error instanceof ValueError && (error as Error).message === c.error[1];
    return ok ? [] : [`throws ${String(error)} instead of ${c.error[1]}`];
  }
  if (c.error) return [`returns instead of ${c.error[1]}`];
  const expected = values(c.x);
  const out: string[] = [];
  expected.forEach((r, i) => {
    const v = x[i]!;
    if (kind(v) !== kind(r)) out.push(`x[${i}]: ${v} instead of ${r}`);
    else if (kind(r) === 'finite' && !(Math.abs(v - r) <= 1e-9 * Math.max(1, Math.abs(r)))) out.push(`x[${i}]: ${v} instead of ${r}`);
  });
  return out;
}

describe('not finite', () => {
  it.each(ref.not_finite.map((c: any) => [c.name, c]))('%s', (_, c) => expect(check(c)).toEqual([]));
});

describe('cutoff', () => {
  it.each(ref.cutoff.map((c: any) => [c.name, c]))('%s', (_, c) => expect(check(c)).toEqual([]));
});
