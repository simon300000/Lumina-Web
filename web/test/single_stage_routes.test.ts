// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/extractor/extract-single-stage and /fit-stage-a (api/routers/single_stage.py and
// core/single_stage/processing.py) against tests/fixtures/single_stage_routes/ (tools/oracle/
// gen_single_stage_routes.mjs and .py: the original server, standard install without reference/ChromaPrint3D).
//
// Rules, written with the references and before any TypeScript of these routes (level E):
// - Every record runs through the app (handleRequest) in order, in one engine, with the same form and files.
// - The status is identical. A string detail is identical. A list detail (request validation) is compared as
//   loc, msg and type.
// - "<varies:session:N>": the body of a successful request has a session id; requests that use the same name
//   send that id. Other fields of successful bodies are checked by the tests of their routes.
// The user decided not to port ChromaPrint3D (coverage-gaps): a valid dataset and every Stage A fit end in the
// same HTTP 500 as the standard install. Not covered: an expired single-stage session (409), which needs a
// successful extraction, and registration failures.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { handleRequest } from '../src/api/app.ts';
import type { EngineRequest, FormEntry } from '../src/engine/http.ts';
import { currentErrors } from './support/old_errors';

const root = new URL('../../tests/fixtures/', import.meta.url);
const { records } = currentErrors(
  JSON.parse(readFileSync(new URL('single_stage_routes/routes.json', root), 'utf8')) as { records: any[] }, { stage: 'extractor', unchanged: ['missing_session'] });
const input = (name: string) => {
  for (const dir of ['single_stage_routes/inputs/', 'numerics/gradient_fit/inputs/']) {
    try {
      return new Uint8Array(readFileSync(new URL(dir + name, root)));
    } catch {
      // the next folder
    }
  }
  throw new Error(`no input ${name}`);
};

const sessions = new Map<string, string>();

it.each(records.map((r) => [r.label, r]))('%s', async (_, record) => {
  const entries: FormEntry[] = Object.entries(record.request.form as Record<string, string>)
    .map(([k, v]) => [k, sessions.get(v) ?? v]);
  for (const [field, name] of Object.entries(record.request.files as Record<string, string>)) {
    entries.push([field, new File([input(name)], name)]);
  }
  const request: EngineRequest = {
    method: 'POST', path: `/api/extractor/${record.request.route}`, query: new URLSearchParams(),
    headers: new Headers({ 'x-request-id': 'test' }), body: { kind: 'form', entries }, signal: new AbortController().signal,
  };
  const response = await handleRequest(request);
  const body = JSON.parse(String(response.body));
  expect(response.status).toBe(record.status);
  if (record.status === 200) {
    expect(typeof body.session_id).toBe('string');
    sessions.set(record.body.session_id, body.session_id);
    return;
  }
  if (Array.isArray(record.body.detail)) {
    const strip = (detail: any[]) => detail.map(({ loc, msg, type }) => ({ loc, msg, type }));
    expect(strip(body.detail)).toEqual(strip(record.body.detail));
  } else {
    expect(body.detail).toEqual(record.body.detail);
  }
});
