// SPDX-License-Identifier: AGPL-3.0-only
// extractStageAMaterialFromGradientCards() (core/single_stage/material_calibration.py) against the
// extraction steps of tests/fixtures/numerics/gradient_fit/ (tools/oracle/gen_gradient_fit.mjs and .py).
//
// No new limit: the classes and limits are those of the header of gradient_fit.test.ts, which were
// written and reviewed before any TypeScript of this workflow. This file runs each extraction from the
// files in inputs/ (photos decoded as upload_to_ndarray does, the kit ZIP, the corners of the request), so
// it is a complete run in the sense of those rules: the linear samples have float64_math_functions, and
// so has the anchor (score[0]). It compares the port with the trace of the original (candidates, sorted
// combinations, params payload, source summary, preview hashes) and with the fields of the response that
// come from the extraction. The route itself (HTTP status, ids, URLs, files) is checked elsewhere.
//
// Errors of the extraction function itself (the kit) are compared by class: 422 means ValueError with the
// response's detail as message, 500 means one of TypeError, OSError or RuntimeError.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { OSError, PyTypeError, RuntimeError, ValueError } from '../../../src/engine/errors.ts';
import { writeFile } from '../../../src/engine/storage.ts';
import { uploadToNdarray } from '../../../src/api/file_bridge.ts';
import {
  type CandidateResult, type WarpCandidate, extractStageAMaterialFromGradientCards,
} from '../../../src/core/single_stage/material_calibration.ts';
import { PyFloat, pyJsonLoads } from '../../../src/lib/python_json.ts';
import { fixtureBytes, fixtureNpz } from '../../lib/fixtures.ts';
import { CASES, classesOf } from './gradient_fit_classes.ts';

// Known differences (accepted by the user with those of fitComponent): the fits behind these values
// differ in the 6th decimal of E or k, see gradient_fit.test.ts. Only rounded E, k and estimated_k differ
// (largest 0.003425, a combination that is not chosen); warps, samples, scores, uint8 colors, warnings,
// rankings and the chosen orientations meet their limits. A separate test requires that exactly these
// fields differ ("<count> x <difference>").
const KNOWN_DIFFERENCES: Record<string, string[]> = {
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
function counted(list: string[]): string[] {
  const counts = new Map<string, number>();
  for (const item of list) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].map(([item, count]) => `${count} x ${item}`);
}

const math = (a: number, b: number) =>
  a === b || Math.abs(a - b) <= 1e-12 || Math.abs(a - b) <= 1e-12 * Math.abs(b); // float64_math_functions
const lab = (a: number, b: number) => (b === 0 ? a === 0 : Math.abs(a - b) <= 1e-4); // opencv_float_lab
const squares = (a: number, b: number) => {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return b * b === 0 ? a === b : Math.abs(a * a - b * b) <= 1e-6 * (b * b);
};

const isFloat = (v: unknown) => v instanceof PyFloat || (typeof v === 'number' && !Number.isInteger(v));
const num = (v: unknown) => (v instanceof PyFloat ? v.value : typeof v === 'bigint' ? Number(v) : (v as number));

/** SHA-256 of dtype, shape and C-order bytes, as array_digest() of the generator */
function digest(dtype: string, shape: number[], data: Uint8Array | Float64Array): string {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return createHash('sha256').update(`${dtype}|${shape.join(',')}|`).update(bytes).digest('hex');
}

/** Compares a reference value with the port's by the class of each field; returns the differences. */
function compare(ref: any, port: any, shared: any, path: string, name: string, out: string[], subset = false): void {
  if (ref !== null && typeof ref === 'object' && !(ref instanceof PyFloat) && '$shared' in ref) {
    return compare(shared[ref.$shared], port, shared, path, name, out, subset);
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
    ref.forEach((r: unknown, i: number) => compare(r, port[i], shared, path, name, out));
    return;
  }
  if (ref !== null && typeof ref === 'object' && !(ref instanceof PyFloat)) {
    if (port === null || typeof port !== 'object' || Array.isArray(port)) return void out.push(`${path}: not a dict`);
    const keys = Object.keys(ref);
    if (!subset && Object.keys(port).sort().join() !== [...keys].sort().join()) {
      out.push(`${path}: keys ${Object.keys(port).sort()} instead of ${[...keys].sort()}`);
    }
    for (const key of keys) compare(ref[key], port[key], shared, `${path}.${key}`, key, out);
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
    if (isFloat(ref) !== isFloat(port) || typeof num(port) !== 'number') {
      return void out.push(`${path}: ${String(port)} instead of ${String(ref)} (int or float)`);
    }
    const limit = { samples: math, delta_e: lab, rmse: squares }[cls] ?? ((a: number, b: number) => a === b);
    if (!limit(num(port), num(ref))) out.push(`${path}: ${num(port)} instead of ${num(ref)}`);
    return;
  }
  if (ref !== port) out.push(`${path}: ${JSON.stringify(port)} instead of ${JSON.stringify(ref)}`);
}

/** Non-finite floats become null, as in the JSON of a response */
function asResponse(value: any): any {
  if (value instanceof PyFloat || typeof value === 'number') return Number.isFinite(num(value)) ? value : null;
  if (Array.isArray(value)) return value.map(asResponse);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asResponse(v)]));
  return value;
}

interface Step {
  name: string;
  index: number;
  step: any;
  shared: any;
}
const steps: Step[] = CASES.flatMap((name) => {
  const text = readFileSync(new URL(`../../../../tests/fixtures/numerics/gradient_fit/${name}.json`, import.meta.url), 'utf8');
  const { steps: all, shared } = pyJsonLoads(text) as any;
  return (all as any[]).map((step, index) => ({ name, index, step, shared }))
    .filter(({ step }) => step.request.call === 'extract-gradient-card-stage-a');
});

async function run({ step }: Step, trace?: { candidates: WarpCandidate[][]; ranked: CandidateResult[] }) {
  const { form, files } = step.request;
  const input = (file: string) => fixtureBytes(`gradient_fit/inputs/${file}`);
  const image = (file: string) => uploadToNdarray(new File([input(file)], file));
  return extractStageAMaterialFromGradientCards({
    whiteImageRgb: await image(files.white_image),
    blackImageRgb: await image(files.black_image),
    whiteCornerPoints: JSON.parse(form.white_corner_points),
    blackCornerPoints: JSON.parse(form.black_corner_points),
    datasetZipPath: await writeFile(input(files.dataset_zip), '.zip'),
    manualWhiteOrientation: form.manual_white_orientation ?? null,
    manualBlackOrientation: form.manual_black_orientation ?? null,
    imageSource: form.image_source ?? null,
    trace,
  });
}

const differences: Record<string, string[]> = {};
afterAll(() => {
  if (process.env.EXTRACT_REPORT) writeFileSync(process.env.EXTRACT_REPORT, JSON.stringify(differences, null, 1), { flag: 'wx' });
});

describe('extraction', () => {
  const traced = steps.filter(({ step }) => step.trace);
  it.each(traced.map((s) => [`${s.name} step ${s.index}`, s] as const))('%s', async (label, s) => {
    const trace = { candidates: [] as WarpCandidate[][], ranked: [] as CandidateResult[] };
    const result = await run(s, trace);
    const ref = s.step.trace;
    const out: string[] = [];
    compare(ref.params_payload, result.params_payload, s.shared, '.trace.params_payload', '', out);
    compare(ref.source_summary, result.source_summary, s.shared, '.trace.source_summary', '', out);
    // The response encodes non-finite floats as null (pydantic); the route does the same.
    for (const part of ['fit_summary', 'material_summary'] as const) {
      compare(s.step.response[part], asResponse(result[part]), s.shared, `.response.${part}`, '', out, true);
    }
    compare(s.step.response.orientation_ranking, asResponse(result.fit_summary.orientation_ranking), s.shared, '.response.orientation_ranking', '', out);
    compare(s.step.response.warnings, result.warnings, s.shared, '.response.warnings', 'warnings', out);
    const warpDigest = (w: { data: Uint8Array; height: number; width: number }) => digest('|u1', [w.height, w.width, 3], w.data);
    if (warpDigest(result.white_warp_rgb) !== ref.preview_sha256.white) out.push('white preview');
    if (warpDigest(result.black_warp_rgb) !== ref.preview_sha256.black) out.push('black preview');
    // Candidates: warps E, samples N, and the same orientations with equal samples
    const npz = fixtureNpz(`gradient_fit/${s.name}.npz`);
    (['white', 'black'] as const).forEach((side, k) => {
      const saved = npz[`step${s.index}.${side}_samples`]!.data as Float64Array;
      const refs = ref.candidates[side] as any[];
      const ours = trace.candidates[k]!;
      refs.forEach((c, i) => {
        const port = ours[i]!;
        if (port.orientationLabel !== c.orientation) out.push(`${side} candidate ${i}: ${port.orientationLabel}`);
        if (warpDigest(port.warpedRgb) !== c.warp_sha256) out.push(`${side} ${c.orientation}: warp`);
        port.linearSamples.forEach((v, j) => {
          if (!math(v, saved[i * port.linearSamples.length + j]!)) out.push(`${side} ${c.orientation}: sample ${j} ${v} instead of ${saved[i * port.linearSamples.length + j]}`);
        });
      });
      const pattern = (ids: string[]) => ids.map((id) => ids.indexOf(id)).join();
      const ourIds = ours.map((c) => digest('<f8', [c.linearSamples.length / 3, 3], c.linearSamples));
      if (pattern(ourIds) !== pattern(refs.map((c) => c.samples_sha256))) out.push(`${side}: orientations with equal samples`);
    });
    // Sorted combinations: the first five in order (E), every combination with its values
    const sorted = ref.sorted as any[];
    const key = (w: string, b: string) => `${w}/${b}`;
    const ours = new Map(trace.ranked.map((r) => [key(r.white.orientationLabel, r.black.orientationLabel), r]));
    if (trace.ranked.length !== sorted.length) out.push(`sorted: ${trace.ranked.length} combinations instead of ${sorted.length}`);
    sorted.slice(0, 5).forEach((r, i) => {
      const port = trace.ranked[i];
      if (!port || key(port.white.orientationLabel, port.black.orientationLabel) !== key(r.white, r.black)) out.push(`sorted ${i}: order`);
    });
    for (const r of sorted) {
      const port = ours.get(key(r.white, r.black));
      if (!port) {
        out.push(`sorted ${key(r.white, r.black)}: missing`);
        continue;
      }
      const at = `.trace.sorted[${key(r.white, r.black)}]`;
      compare(r.score, port.score, s.shared, '.trace.sorted.score', 'score', out);
      const channel = port.paramsPayload.parameters.channels[0];
      compare(r.E, channel.E, s.shared, `${at}.E`, 'E', out);
      compare(r.k, channel.k, s.shared, `${at}.k`, 'k', out);
      const warnings = port.warnings.filter((w) => w.includes('Stage A') || w.includes('C0_white'));
      compare(r.warnings, warnings, s.shared, `${at}.warnings`, 'warnings', out);
    }
    differences[label] = out;
    if (label in KNOWN_DIFFERENCES) return;
    expect(out).toEqual([]);
  });
  it.skip.each(Object.keys(KNOWN_DIFFERENCES))('known differences: %s', () => {});
  it('the steps that differ are exactly the known differences, with the same fields', () => {
    const differing = Object.fromEntries(Object.entries(differences).filter(([, d]) => d.length).map(([k, d]) => [k, counted(d)]));
    expect(differing).toEqual(KNOWN_DIFFERENCES);
  });

  const errors = steps.filter(({ step }) => !step.trace && step.status !== 200
    && ['no_manifest.zip', 'not_a_zip.zip', 'bad_json.zip', 'short_step_layers.zip', 'text_block_mm.zip']
      .includes(step.request.files.dataset_zip));
  it('has the error steps of the kit', () => expect(errors.length).toBe(5));
  it.each(errors.map((s) => [`${s.name} step ${s.index}`, s] as const))('%s', async (_, s) => {
    const error = await run(s).then(() => null, (e: unknown) => e);
    if (s.step.status === 422) {
      expect(error).toBeInstanceOf(ValueError);
      expect((error as Error).message).toBe(s.step.response.detail);
    } else {
      expect(s.step.status).toBe(500);
      expect(error instanceof PyTypeError || error instanceof OSError || error instanceof RuntimeError).toBe(true);
    }
  });
});
