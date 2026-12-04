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
import { jacobiSvd, lstsq } from '../../src/lib/lstsq.ts';

// Known differences (user decision 2026-12-05: small differences are fine; the rank near the cutoff is not
// pursued, only written down). Near the cutoff the smallest singular value is so small that x depends on
// rounding of the SVD itself: full-rank solutions are ill-conditioned (values around 1e12-1e14, a few percent
// apart between Jacobi and Accelerate), and where the computed value is within rounding of the cutoff the two
// SVDs can keep or drop it (rank). The test "cutoff ranks" records both ranks. Limits and references unchanged.
const KNOWN_DIFFERENCES = [
  '10x3/1.001', '10x3/1.01', '10x3/1.1', '10x3/2.0',
  '24x10/0.999', '24x10/1.0', '24x10/1.001', '24x10/1.01', '24x10/1.1', '24x10/2.0',
];

// Rank of the original / rank of the port (Jacobi). Only 10x3/1.001 differs: the original drops the value,
// the port keeps it. All other known differences have the same rank and differ only because x is ill-conditioned.
const RANKS: Record<string, string> = {
  '10x3/0.5': '2 / 2',
  '10x3/0.9': '2 / 2',
  '10x3/0.99': '2 / 2',
  '10x3/0.999': '2 / 2',
  '10x3/1.0': '2 / 2',
  '10x3/1.001': '2 / 3',
  '10x3/1.01': '3 / 3',
  '10x3/1.1': '3 / 3',
  '10x3/2.0': '3 / 3',
  '24x10/0.5': '9 / 9',
  '24x10/0.9': '9 / 9',
  '24x10/0.99': '9 / 9',
  '24x10/0.999': '10 / 10',
  '24x10/1.0': '10 / 10',
  '24x10/1.001': '10 / 10',
  '24x10/1.01': '10 / 10',
  '24x10/1.1': '10 / 10',
  '24x10/2.0': '10 / 10',
};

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
  it.each(ref.not_finite.map((c: any) => [c.name, c]) as [string, any][])('%s', (_, c) => expect(check(c)).toEqual([]));
});

describe('cutoff', () => {
  const known = (name: string) => KNOWN_DIFFERENCES.includes(name);
  it.each(ref.cutoff.filter((c: any) => !known(c.name)).map((c: any) => [c.name, c]) as [string, any][])('%s', (_, c) => expect(check(c)).toEqual([]));
  it.skip.each(KNOWN_DIFFERENCES)('known differences: %s', () => {});
  it('the cases that differ are exactly the known differences', () => {
    expect(ref.cutoff.filter((c: any) => check(c).length > 0).map((c: any) => c.name)).toEqual(KNOWN_DIFFERENCES);
  });
  it('cutoff ranks (original / port), recorded', () => {
    const ranks = Object.fromEntries(ref.cutoff.map((c: any) => {
      const { sigma } = jacobiSvd(values(c.a), c.m, c.n);
      const cutoff = 2 ** -52 * Math.max(c.m, c.n) * Math.max(...sigma);
      return [c.name, `${c.rank} / ${sigma.filter((s) => s > cutoff).length}`];
    }));
    expect(ranks).toEqual(RANKS);
  });
});
