// SPDX-License-Identifier: AGPL-3.0-only
// The artwork of a model-surface preview is rendered by a pool task, so svg-core does not reserve its memory in
// the engine Worker, and the pool runs the task again when a compute Worker cannot reserve it (WebKit).
// The mesh analysis is a pool task too.
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { handleRequest, startApp } from "../src/api/app";
import { fileRegistry, workerPool } from "../src/api/dependencies";
import { resolveSurfacePreviewConfig } from "../src/api/routers/converter/model_surface";
import { TaskCancelled } from "../src/core/task_cancellation";
import { WorkerPoolManager } from "../src/api/worker_pool";
import type { ComputeRequest } from "../src/engine/compute_client";
import { MemoryError, serializeError } from "../src/engine/errors";
import { WasmMemoryReservationError } from "../src/engine/site_files";
import { readFileBytes, writeFile } from "../src/engine/storage";
import { type TaskContext, loadTask } from "../src/engine/tasks";

type RunRequest = Extract<ComputeRequest, { type: "run" }>;

const SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\" viewBox=\"0 0 10 10\">" +
  "<path d=\"M0 0H10V10H0Z\" fill=\"#ff0000\"/></svg>";
const model = new Uint8Array(readFileSync(
  new URL("../../tests/fixtures/model_surface/core/models/cube_binary.stl", import.meta.url),
));

let modelFileId: string;
let selection: { selection: unknown; footprint: unknown };

async function post(path: string, body: Parameters<typeof handleRequest>[0]["body"], type?: string) {
  const response = await handleRequest({
    method: "POST", path, query: new URLSearchParams(), headers: new Headers(type ? { "content-type": type } : {}),
    body, signal: new AbortController().signal,
  });
  expect(response.status, String(response.body)).toBe(200);
  return JSON.parse(response.body as string);
}

beforeAll(async () => {
  startApp();
  const uploaded = await post("/api/convert/model-surface/upload", {
    kind: "form", entries: [["model", new File([model.slice()], "cube.stl")]],
  });
  modelFileId = uploaded.model_file_id;
  selection = await post("/api/convert/model-surface/select", {
    kind: "text",
    text: JSON.stringify({ model_file_id: modelFileId, hit: { candidate_id: uploaded.surface_candidates[0].id } }),
  }, "application/json");
});

afterEach(() => { vi.restoreAllMocks(); });

/** Send the tasks to simulated Workers. The first `failures` Workers cannot reserve the memory of svg-core. */
function usePool(failures: number): string[] {
  const runs: string[] = [];
  class SimulatedWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror = null;

    postMessage(message: ComputeRequest): void {
      if (message.type === "run") void this.run(message as RunRequest);
    }

    async run({ task, payload }: RunRequest): Promise<void> {
      runs.push(task);
      try {
        if (runs.length <= failures) {
          const cause = new WasmMemoryReservationError("Out of memory");
          throw Object.assign(new MemoryError("Out of memory"), { cause });
        }
        const context = { threads: 1, checkCancelled: () => undefined } as unknown as TaskContext;
        const value = await (await loadTask(task))(structuredClone(payload), context);
        this.onmessage?.({ data: { type: "result", value, wasmBytes: 0 } });
      } catch (error) {
        this.onmessage?.({ data: { type: "error", error: serializeError(error), wasmBytes: 0 } });
      }
    }

    terminate(): void { /* nothing runs after an answer */ }
  }
  const pool = new WorkerPoolManager({ maxWorkers: 2, createWorker: () => new SimulatedWorker() as unknown as Worker });
  pool.start();
  vi.spyOn(workerPool, "submit").mockImplementation(pool.submit.bind(pool) as typeof workerPool.submit);
  return runs;
}

async function resolveConfig(placement: Record<string, unknown> = { mode: "edge_to_edge" }, signal?: AbortSignal) {
  return resolveSurfacePreviewConfig({
    registry: fileRegistry,
    modelFileId,
    selectionJson: JSON.stringify(selection.selection),
    footprintJson: JSON.stringify(selection.footprint),
    placementJson: JSON.stringify(placement),
    sourcePath: await writeFile(new Blob([SVG]), ".svg"),
    signal,
  });
}

test("a cancelled request does not render the artwork", async () => {
  const runs = usePool(0);
  const controller = new AbortController();
  controller.abort();
  await expect(resolveConfig(undefined, controller.signal)).rejects.toBeInstanceOf(TaskCancelled);
  expect(runs).toEqual([]);
});

test("the artwork is rendered in the pool and again after a failed memory reservation", async () => {
  const runs = usePool(1);
  const config = await resolveConfig();
  expect(runs).toEqual(["converter.surface_artwork", "converter.surface_artwork"]);
  const artwork = new TextDecoder().decode(await readFileBytes(config!.surface_artwork_path as string));
  expect(artwork).toContain("fill=\"rgb(255,0,0)\"");
});

test("a second failed reservation is a memory error, not an invalid configuration", async () => {
  const runs = usePool(2);
  await expect(resolveConfig()).rejects.toBeInstanceOf(MemoryError);
  expect(runs).toHaveLength(2);
});

test("the mesh analysis runs in the pool and its errors keep their public answer", async () => {
  const runs = usePool(0);
  const upload = (content: Uint8Array) => handleRequest({
    method: "POST", path: "/api/convert/model-surface/upload", query: new URLSearchParams(), headers: new Headers(),
    body: { kind: "form", entries: [["model", new File([content.slice()], "cube.stl")]] },
    signal: new AbortController().signal,
  });
  const uploaded = await upload(model);
  expect(uploaded.status, String(uploaded.body)).toBe(200);
  const { model_file_id } = JSON.parse(uploaded.body as string);
  const { selection: face } = await post("/api/convert/model-surface/select", {
    kind: "text", text: JSON.stringify({ model_file_id, hit: { face_index: 3 } }),
  }, "application/json");
  expect(face).toMatchObject({ face_indices: [0, 3], seed_mode: "face", seed_face_index: 3 });
  expect(runs).toEqual(["converter.model_surface_candidates", "converter.model_surface_face"]);
  const empty = await upload(new Uint8Array(84));
  expect([empty.status, JSON.parse(empty.body as string).detail.error]).toEqual([422, "model_surface_empty_geometry"]);
});

test("errors of the artwork keep their public answer", async () => {
  usePool(0);
  await expect(resolveConfig({ mode: "edge_to_edge", offset_x_mm: 1000 })).rejects.toMatchObject({
    status_code: 422, detail: { error: "model_surface_artwork_no_overlap" },
  });
});
