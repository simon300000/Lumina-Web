// SPDX-License-Identifier: AGPL-3.0-only
// Projects saved before upstream e31d78c8 have a selection without a seed (`selectionSeed` of
// frontend/src/project/adapters/converterAdapter.ts), and their candidates can differ from the current ones. The
// frontend then asks for a new selection. It relies on these answers: the upload works, and a selection that is
// no longer valid gives a recoverable 422 or 409, never a 500.
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry } from "../src/api/dependencies";
import { resolveSurfacePreviewConfig } from "../src/api/routers/converter/model_surface";
import { HTTPException } from "../src/engine/http";
import { writeFile } from "../src/engine/storage";

const model = readFileSync(new URL("../../tests/fixtures/model_surface/core/models/wavy_large.obj", import.meta.url));
const FRAME = { origin: [15, 15, 5], normal: [0, 0, 1], u_axis: [1, 0, 0], v_axis: [0, 1, 0] };
/** What the version ec3df716 saved for a selection. */
const OLD_SELECTION = { face_indices: [40, 41], normal: [0, 0, 1], plane_origin: [15, 15, 5], area_mm2: 6.25, face_count: 2 };
const OLD_FOOTPRINT = {
  frame: FRAME, outer: [[0, 0], [2.5, 0], [2.5, 2.5], [0, 2.5], [0, 0]], holes: [], bounds_min: [0, 0], bounds_max: [2.5, 2.5],
  bounds_width_mm: 2.5, bounds_height_mm: 2.5, area_mm2: 6.25, hole_count: 0, face_indices: [40, 41],
};
let modelFileId: string;
let faceIndex: number;

async function post(path: string, json: unknown) {
  const response = await handleRequest({
    method: "POST", path, query: new URLSearchParams(), headers: new Headers({ "content-type": "application/json" }),
    body: { kind: "text", text: JSON.stringify(json) }, signal: new AbortController().signal,
  });
  return { status: response.status, body: JSON.parse(response.body as string) };
}

const previewConfig = async (fileId: string) => resolveSurfacePreviewConfig({
  registry: fileRegistry, modelFileId: fileId, selectionJson: JSON.stringify(OLD_SELECTION),
  footprintJson: JSON.stringify(OLD_FOOTPRINT), placementJson: JSON.stringify({ mode: "edge_to_edge" }),
  sourcePath: await writeFile(new Blob(["<svg/>"]), ".svg"),
}).catch((error: unknown) => {
  if (!(error instanceof HTTPException)) throw error;
  return { status: error.status_code, detail: error.detail };
});

beforeAll(async () => {
  startApp();
  const response = await handleRequest({
    method: "POST", path: "/api/convert/model-surface/upload", query: new URLSearchParams(), headers: new Headers(),
    body: { kind: "form", entries: [["model", new File([model], "wavy.obj")]] }, signal: new AbortController().signal,
  });
  expect(response.status, String(response.body)).toBe(200);
  const body = JSON.parse(response.body as string);
  expect(body.surface_candidates.length).toBeGreaterThan(0);
  modelFileId = body.model_file_id;
  faceIndex = body.surface_candidates[0].face_index;
});

test("a preview with the old selection asks for a new one", async () => {
  expect(await previewConfig(modelFileId)).toEqual({
    status: 422,
    detail: { code: "model_surface_selection_invalid", message: "Select a valid model surface.", recoverable: true },
  });
});

test("a preview with the model id of an earlier session asks for the model", async () => {
  expect(await previewConfig("model-of-an-earlier-session")).toMatchObject({
    status: 409, detail: { code: "model_surface_source_unavailable", recoverable: true },
  });
});

test("a candidate that no longer exists asks for a new selection", async () => {
  expect(await post("/api/convert/model-surface/select", {
    model_file_id: modelFileId, hit: { face_index: 1, candidate_id: "surface-1" },
  })).toEqual({
    status: 422,
    body: { detail: { code: "model_surface_selection_invalid", message: "Select a valid model surface.", recoverable: true } },
  });
});

test("a face can be selected again", async () => {
  const { status, body } = await post("/api/convert/model-surface/select", {
    model_file_id: modelFileId, hit: { face_index: faceIndex },
  });
  expect(status).toBe(200);
  expect(body.selection).toMatchObject({
    seed_mode: "face", seed_face_index: faceIndex, candidate_id: null, angle_tolerance_deg: 5, plane_tolerance_mm: 0.25,
  });
});
