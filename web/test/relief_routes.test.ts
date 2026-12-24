// SPDX-License-Identifier: AGPL-3.0-only
// GET /api/convert/relief-sidewall-layers and POST /api/convert/outline-frame (api/routers/converter/relief.py),
// compared with the original. Reference and rules: tools/oracle/gen_relief_wire_routes.py.
import { createHash } from "node:crypto";
import { unzlibSync } from "fflate";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { startApp } from "../src/api/app";
import { sessionStore, workerPool } from "../src/api/dependencies";
import { workerReliefWallLayers } from "../src/api/workers/relief_preview_worker";
import { LUTMetadata } from "../src/config/lut_metadata";
import type { HttpResponse } from "../src/engine/http";
import { type Json, bodyOf, cases, request, sessionWith } from "./support/relief_wire_routes";

const POSITION_TOLERANCE_MM = 1e-5;

beforeAll(() => startApp());
afterEach(() => vi.restoreAllMocks());

function inflate(text: string): Json {
  const data = unzlibSync(Buffer.from(text, "base64"));
  return { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

function recorded(response: HttpResponse, sid: string): Json {
  const body = bodyOf(response);
  if (body.session_id === sid) body.session_id = "<session>";
  for (const key of ["rgba", "cell_indices"]) if (key in body) body[key] = inflate(body[key]);
  return { status: response.status, cache_control: response.headers.get("cache-control"), body };
}

const wanted = ({ status, cache_control, body }: Json) => ({ status, cache_control, body });
const named = (items: Json[]): [string, Json][] => items.map((item) => [item.name, item]);

test.each(named(cases.walls))("relief-sidewall-layers %s", async (_name, item) => {
  const sid = await sessionWith(item.kind, item.metadata, item.session);
  const response = await request("GET", `/relief-sidewall-layers/${sid}`, { query: item.query });
  expect(recorded(response, sid)).toEqual(wanted(item));
});

test.each(named(cases.outlines))("outline-frame %s", async (_name, item) => {
  const sid = await sessionWith(item.kind, item.metadata, item.session);
  const got = recorded(await request("POST", `/outline-frame/${sid}`, { json: item.request }), sid);
  const expected = structuredClone(wanted(item));
  if (item.status === 200) {
    const positions: number[] = expected.body.positions;
    expect(got.body.positions).toHaveLength(positions.length);
    positions.forEach((value, at) =>
      expect(Math.abs(got.body.positions[at] - value)).toBeLessThanOrEqual(POSITION_TOLERANCE_MM));
    delete got.body.positions;
    delete expected.body.positions;
  }
  expect(got).toEqual(expected);
});

test("an edit during the calculation gives the error of a changed revision", async () => {
  const submit = workerPool.submit.bind(workerPool);
  for (const [run, detail] of [
    [(sid: string) => request("GET", `/relief-sidewall-layers/${sid}`, { query: cases.walls[0].query }),
      "The material recipes changed. Request the current editor revision."],
    [(sid: string) => request("POST", `/outline-frame/${sid}`, { json: cases.outlines[0].request }),
      "Refresh the outline for the current editor revision."],
  ] as const) {
    const sid = await sessionWith("artifact", {}, cases.walls[0].session);
    vi.spyOn(workerPool, "submit").mockImplementation((async (...args: Parameters<typeof submit>) => {
      const result = await submit(...args);
      sessionStore.put(sid, "editor_content_revision", 4);
      return result;
    }) as never);
    const response = await run(sid);
    expect([response.status, bodyOf(response)]).toEqual([422, { detail }]);
    vi.restoreAllMocks();
  }
});

test("LUT metadata keeps its source kind when a message drops its class", async () => {
  const metadata = new LUTMetadata({
    base_channel_idx: 2, extensions: new Map<string, unknown>([["source_kind", "predictive_package"]]) as never,
  });
  const cache = {
    ...cases.cache.metadata, material_source: "lut", lut_metadata: metadata,
    ...Object.fromEntries(Object.entries(cases.cache.arrays as Json).map(([name, spec]: [string, any]) => [name, {
      dtype: spec.dtype, shape: spec.shape, data: Int16Array.from(spec.data),
    }])),
  };
  const run = (value: Record<string, unknown>) => workerReliefWallLayers({
    cache: value, fields: [], sessionLayerHeight: null, backingSlot: null, requestedBackingSlot: null,
  });
  expect((await run(cache)).backing_slot).toBe(2);
  const message = structuredClone(cache);
  expect(message.lut_metadata).not.toBeInstanceOf(LUTMetadata);
  expect((await run(message)).backing_slot).toBe(2);
});
