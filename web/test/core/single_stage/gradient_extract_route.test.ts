// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/extractor/extract-gradient-card-stage-a (api/routers/single_stage.py) against every request of that
// route in tests/fixtures/numerics/gradient_fit/ (the original server's status and body for the same form and
// files). No new limit: status and error details are E; bodies of successful requests are compared field by
// field with the classes of gradient_fit.test.ts (ids and URLs: VARIES). Also for each success: both warp
// previews resolve to PNG files with the pixels of the reference (preview_sha256), the Stage A download is the
// params payload of the trace, and the session holds the four values of upstream.
// Bodies are compared without int/float (see compare()); the params file with it.
// The known differences are those of gradient_extract.test.ts that reach the response or the params file.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { handleRequest } from '../../../src/api/app.ts';
import { fileRegistry, sessionStore } from '../../../src/api/dependencies.ts';
import type { EngineRequest, FormEntry } from '../../../src/engine/http.ts';
import { readFileBytes } from '../../../src/engine/storage.ts';
import { initImageCodec, openImageAsync } from '../../../src/lib/pillow_open.ts';
import { pyJsonLoads } from '../../../src/lib/python_json.ts';
import { fixtureBytes } from '../../lib/fixtures.ts';
import { currentErrors } from '../../support/old_errors.ts';
import { KNOWN_DIFFERENCES, compare, counted, digest } from './gradient_extract_shared.ts';
import { CASES } from './gradient_fit_classes.ts';

const steps = CASES.flatMap((name) => {
  const text = readFileSync(new URL(`../../../../tests/fixtures/numerics/gradient_fit/${name}.json`, import.meta.url), 'utf8');
  const { steps: all, shared } = pyJsonLoads(text) as any;
  return currentErrors(all as any[], { stage: 'extractor' }).map((step, index) => ({ label: `${name} step ${index}`, step, shared }))
    .filter(({ step }) => step.request.call === 'extract-gradient-card-stage-a');
});

async function post(request: any): Promise<{ status: number; body: any }> {
  const entries: FormEntry[] = Object.entries(request.form as Record<string, string>).map(([k, v]) => [k, v]);
  for (const [field, file] of Object.entries(request.files as Record<string, string>)) {
    entries.push([field, new File([fixtureBytes(`gradient_fit/inputs/${file}`)], file)]);
  }
  const engineRequest: EngineRequest = {
    method: 'POST', path: '/api/extractor/extract-gradient-card-stage-a', query: new URLSearchParams(),
    headers: new Headers({ 'x-request-id': 'test' }), body: { kind: 'form', entries }, signal: new AbortController().signal,
  };
  const response = await handleRequest(engineRequest);
  return { status: response.status, body: pyJsonLoads(String(response.body)) };
}

async function fileOf(url: string): Promise<Uint8Array> {
  const resolved = await fileRegistry.resolve(url.replace('/api/files/', ''));
  expect(resolved).not.toBeNull();
  return readFileBytes(resolved!.path);
}

describe('extract-gradient-card-stage-a', () => {
  it('has the requests of the references', () => expect(steps.length).toBe(29));
  it.each(steps.map((s) => [s.label, s] as const))('%s', async (label, { step, shared }) => {
    const { status, body } = await post(step.request);
    expect(status).toBe(step.status);
    if (status !== 200) {
      expect(body.detail).toEqual(step.response.detail);
      return;
    }
    const out: string[] = [];
    compare(step.response, body, shared, '.response', '', out, false, false);
    const params = pyJsonLoads(new TextDecoder().decode(await fileOf(body.stage_a_params_url)));
    if (step.trace) {
      compare(step.trace.params_payload, params, shared, '.trace.params_payload', '', out);
      await initImageCodec();
      for (const side of ['white', 'black']) {
        const image = (await openImageAsync(await fileOf(body[`${side}_warp_preview_url`]))).convert('RGB').toUint8Array();
        const sha = digest('|u1', [image.height, image.width, 3], image.data);
        if (sha !== step.trace.preview_sha256[side]) out.push(`${side} preview`);
      }
    }
    const session = sessionStore.get(body.session_id);
    expect(Object.keys(session ?? {}).sort()).toEqual([
      'gradient_card_fit_summary', 'gradient_card_material_summary', 'gradient_card_source_summary',
      'gradient_card_stage_a_params',
    ]);
    const known = (KNOWN_DIFFERENCES[label] ?? []).filter((d) => / x \.(response|trace\.params_payload)\./.test(d));
    expect(counted(out).sort()).toEqual([...known].sort());
  });
});
