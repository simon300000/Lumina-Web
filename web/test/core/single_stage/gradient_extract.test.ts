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
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { OSError, PyTypeError, RuntimeError, ValueError } from '../../../src/engine/errors.ts';
import { writeFile } from '../../../src/engine/storage.ts';
import { uploadToNdarray } from '../../../src/api/file_bridge.ts';
import {
  type CandidateResult, type WarpCandidate, extractStageAMaterialFromGradientCards,
} from '../../../src/core/single_stage/material_calibration.ts';
import { pyJsonLoads } from '../../../src/lib/python_json.ts';
import { fixtureBytes, fixtureNpz } from '../../lib/fixtures.ts';
import { CASES } from './gradient_fit_classes.ts';
import {
  KNOWN_DIFFERENCES, asResponse, compare, counted, digest, math,
} from './gradient_extract_shared.ts';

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
