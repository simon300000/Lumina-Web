// SPDX-License-Identifier: AGPL-3.0-only
// Shared by gradient_extract.test.ts and gradient_extract_route.test.ts: the comparison of the gradient card
// extraction with tests/fixtures/numerics/gradient_fit/ by the classes of gradient_fit.test.ts, and the known
// differences. No limit here is new; see the header of gradient_fit.test.ts.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import { PyFloat } from '../../../src/lib/python_json.ts';
import { classesOf } from './gradient_fit_classes.ts';

// Known differences (accepted by the user with those of fitComponent): the fits behind these values
// differ in the 6th decimal of E or k, see gradient_fit.test.ts. Only rounded E, k and estimated_k differ
// (largest 0.003425, a combination that is not chosen); warps, samples, scores, uint8 colors, warnings,
// rankings and the chosen orientations meet their limits. A separate test requires that exactly these
// fields differ ("<count> x <difference>").
export const KNOWN_DIFFERENCES: Record<string, string[]> = {
  "normal_auto step 0": [
    "1 x .trace.sorted[identity/transpose].k: 4.049934 instead of 4.049935",
    "1 x .trace.sorted[transpose/rotate_180].k: 0.80001 instead of 0.800011",
    "1 x .trace.sorted[flip_vertical/rotate_90_ccw].E: 0.933614 instead of 0.937039",
  ],
  "k60 step 0": [
    "3 x .trace.params_payload.parameters.channels.k: 69.184662 instead of 69.184664",
    "3 x .response.material_summary.estimated_k: 69.184662 instead of 69.184664",
    "3 x .trace.sorted[identity/identity].k: 69.184662 instead of 69.184664",
    "3 x .trace.sorted[transpose/identity].k: 32.04151 instead of 32.041511",
    "3 x .trace.sorted[transverse/identity].k: 61.56555 instead of 61.565544",
    "3 x .trace.sorted[rotate_90_cw/identity].k: 61.565457 instead of 61.565456",
    "3 x .trace.sorted[flip_horizontal/identity].k: 71.286398 instead of 71.286377",
    "3 x .trace.sorted[flip_vertical/identity].k: 69.923351 instead of 69.923348",
    "3 x .trace.sorted[rotate_90_ccw/identity].k: 59.817946 instead of 59.817949",
    "3 x .trace.sorted[flip_vertical/transpose].k: 13.731657 instead of 13.731656",
    "3 x .trace.sorted[identity/rotate_90_ccw].k: 27.579276 instead of 27.579277",
    "3 x .trace.sorted[rotate_180/identity].k: 71.089863 instead of 71.089856",
    "3 x .trace.sorted[identity/rotate_90_cw].k: 25.984745 instead of 25.984748",
    "3 x .trace.sorted[transpose/rotate_90_cw].k: 7.143556 instead of 7.143555",
    "3 x .trace.sorted[identity/rotate_180].k: 38.952054 instead of 38.952053",
    "3 x .trace.sorted[identity/flip_horizontal].k: 39.011264 instead of 39.011265",
    "3 x .trace.sorted[flip_horizontal/flip_horizontal].k: 30.014419 instead of 30.01416",
    "3 x .trace.sorted[rotate_180/transverse].k: 3.22146 instead of 3.221465",
  ],
  "uniform step 0": [
    "3 x .trace.params_payload.parameters.channels.E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[identity/transverse].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_cw/transverse].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_180/transverse].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[rotate_90_ccw/transverse].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_horizontal/transverse].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[flip_vertical/transverse].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transpose/transverse].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/identity].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/rotate_90_cw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/rotate_180].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/rotate_90_ccw].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/flip_horizontal].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/flip_vertical].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/transpose].E: 0.433582 instead of 0.433581",
    "3 x .trace.sorted[transverse/transverse].E: 0.433582 instead of 0.433581",
  ],
  "none_selected step 2": [
    "3 x .trace.params_payload.parameters.channels.E: 0.360695 instead of 0.360696",
    "3 x .trace.sorted[identity/identity].E: 0.360695 instead of 0.360696",
  ],
  "import_merge step 1": [
    "3 x .trace.params_payload.parameters.channels.E: 0.360695 instead of 0.360696",
    "3 x .trace.sorted[identity/identity].E: 0.360695 instead of 0.360696",
  ],
  "import_merge step 3": [
    "3 x .trace.params_payload.parameters.channels.E: 0.360695 instead of 0.360696",
    "3 x .trace.sorted[identity/identity].E: 0.360695 instead of 0.360696",
  ],
};

/** The differences of one step as in KNOWN_DIFFERENCES: "<count> x <difference>" in the order of first appearance */
export function counted(list: string[]): string[] {
  const counts = new Map<string, number>();
  for (const item of list) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].map(([item, count]) => `${count} x ${item}`);
}

export const math = (a: number, b: number) =>
  a === b || Math.abs(a - b) <= 1e-12 || Math.abs(a - b) <= 1e-12 * Math.abs(b); // float64_math_functions
export const lab = (a: number, b: number) => (b === 0 ? a === 0 : Math.abs(a - b) <= 1e-4); // opencv_float_lab
export const squares = (a: number, b: number) => {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return b * b === 0 ? a === b : Math.abs(a * a - b * b) <= 1e-6 * (b * b);
};

export const isFloat = (v: unknown) => v instanceof PyFloat || (typeof v === 'number' && !Number.isInteger(v));
export const num = (v: unknown) => (v instanceof PyFloat ? v.value : typeof v === 'bigint' ? Number(v) : (v as number));

/** SHA-256 of dtype, shape and C-order bytes, as array_digest() of the generator */
export function digest(dtype: string, shape: number[], data: Uint8Array | Float64Array): string {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return createHash('sha256').update(`${dtype}|${shape.join(',')}|`).update(bytes).digest('hex');
}

/** Compares a reference value with the port's by the class of each field; returns the differences. */
/**
 * `kinds`: also compare int and float. A JSON response cannot keep 1.0 apart from 1 (JSON.stringify), and the
 * page reads both as the same number, so responses are compared without it; files keep it.
 */
export function compare(
  ref: any, port: any, shared: any, path: string, name: string, out: string[], subset = false, kinds = true,
): void {
  if (ref !== null && typeof ref === 'object' && !(ref instanceof PyFloat) && '$shared' in ref) {
    return compare(shared[ref.$shared], port, shared, path, name, out, subset, kinds);
  }
  const classes = classesOf(path, name);
  if (Array.isArray(ref) && classes.includes('score')) {
    const limits = [math, lab, squares, lab];
    if (!Array.isArray(port) || port.length !== 4) return void out.push(`${path}: ${port} instead of ${ref}`);
    ref.forEach((r: unknown, i: number) => {
      if (!limits[i]!(num(port[i]), num(r))) out.push(`${path}[${i}]: ${num(port[i])} instead of ${num(r)}`);
    });
    return;
  }
  if (Array.isArray(ref)) {
    if (!Array.isArray(port) || port.length !== ref.length) return void out.push(`${path}: length ${port?.length} instead of ${ref.length}`);
    ref.forEach((r: unknown, i: number) => compare(r, port[i], shared, path, name, out, false, kinds));
    return;
  }
  if (ref !== null && typeof ref === 'object' && !(ref instanceof PyFloat)) {
    if (port === null || typeof port !== 'object' || Array.isArray(port)) return void out.push(`${path}: not a dict`);
    const keys = Object.keys(ref);
    if (!subset && Object.keys(port).sort().join() !== [...keys].sort().join()) {
      out.push(`${path}: keys ${Object.keys(port).sort()} instead of ${[...keys].sort()}`);
    }
    for (const key of keys) compare(ref[key], port[key], shared, `${path}.${key}`, key, out, false, kinds);
    return;
  }
  if (classes.length !== 1) return void out.push(`${path}: classes ${classes}`);
  const [cls] = classes as [string];
  if (cls.startsWith('VARIES')) {
    if (typeof port !== 'string') out.push(`${path}: ${port} is not a string`);
    return;
  }
  if (cls.startsWith('POINTERS')) return;
  const nonFinite: Record<string, number> = { '<NaN>': NaN, '<Infinity>': Infinity, '<-Infinity>': -Infinity };
  if (typeof ref === 'string' && ref in nonFinite) {
    if (!Object.is(num(port), nonFinite[ref])) out.push(`${path}: ${port} instead of ${ref}`);
    return;
  }
  if (typeof ref === 'number' || typeof ref === 'bigint' || ref instanceof PyFloat) {
    if ((kinds && isFloat(ref) !== isFloat(port)) || typeof num(port) !== 'number') {
      return void out.push(`${path}: ${String(port)} instead of ${String(ref)} (int or float)`);
    }
    const limit = { samples: math, delta_e: lab, rmse: squares }[cls] ?? ((a: number, b: number) => a === b);
    if (!limit(num(port), num(ref))) out.push(`${path}: ${num(port)} instead of ${num(ref)}`);
    return;
  }
  if (ref !== port) out.push(`${path}: ${JSON.stringify(port)} instead of ${JSON.stringify(ref)}`);
}

/** Non-finite floats become null, as in the JSON of a response */
export function asResponse(value: any): any {
  if (value instanceof PyFloat || typeof value === 'number') return Number.isFinite(num(value)) ? value : null;
  if (Array.isArray(value)) return value.map(asResponse);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asResponse(v)]));
  return value;
}
