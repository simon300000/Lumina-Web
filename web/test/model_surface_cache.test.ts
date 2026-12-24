// SPDX-License-Identifier: AGPL-3.0-only
// The candidates are analyzed once for each pair of tolerances, and a change of one tolerance analyzes again.
import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { workerPool } from "../src/api/dependencies";

const model = readFileSync(new URL("../../tests/fixtures/model_surface/core/models/wavy_small.obj", import.meta.url));

test("candidates are cached by model and tolerances for an hour", async () => {
  startApp();
  const submit = vi.spyOn(workerPool, "submit");
  const now = vi.spyOn(performance, "now");
  const send = async (path: string, body: Parameters<typeof handleRequest>[0]["body"], headers = {}) => {
    const response = await handleRequest({
      method: "POST", path: `/api/convert/model-surface/${path}`, query: new URLSearchParams(), headers: new Headers(headers),
      body, signal: new AbortController().signal,
    });
    expect(response.status, String(response.body)).toBe(200);
    return JSON.parse(response.body as string);
  };
  const json = (path: string, value: unknown) =>
    send(path, { kind: "text", text: JSON.stringify(value) }, { "content-type": "application/json" });

  const { model_file_id, surface_candidates } = await send("upload", {
    kind: "form", entries: [["model", new File([model], "wavy.obj")]],
  });
  expect(submit).toHaveBeenCalledTimes(1);
  // The upload used the default tolerances.
  expect((await json("candidates", { model_file_id })).surface_candidates).toEqual(surface_candidates);
  // Tolerances are rounded, so these are the default ones too.
  await json("candidates", { model_file_id, angle_tolerance_deg: 5.00001, plane_tolerance_mm: 0.2500001 });
  await json("select", { model_file_id, hit: { candidate_id: surface_candidates[0].id } });
  expect(submit).toHaveBeenCalledTimes(1);
  await json("candidates", { model_file_id, angle_tolerance_deg: 6 });
  await json("candidates", { model_file_id, plane_tolerance_mm: 0.3 });
  expect(submit).toHaveBeenCalledTimes(3);
  await json("candidates", { model_file_id, angle_tolerance_deg: 6 });
  expect(submit).toHaveBeenCalledTimes(3);
  const start = performance.now();
  now.mockReturnValue(start + 3_600_001);
  await json("candidates", { model_file_id, angle_tolerance_deg: 6 });
  expect(submit).toHaveBeenCalledTimes(4);
  vi.restoreAllMocks();
});
