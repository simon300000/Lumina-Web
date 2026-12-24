// SPDX-License-Identifier: AGPL-3.0-only
// A request that the page cancelled is not an error. Python's CancelledError is not an Exception, so upstream's
// request_context_middleware does not log it either. The same error without a cancelled request is still logged.
import { afterEach, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { ImagePreprocessor } from "../src/core/image_preprocessor";
import { setLogSink } from "../src/api/structured_logging";
import { TaskCancelled } from "../src/core/task_cancellation";
import type { EngineRequest } from "../src/engine/http";
import { fixtureBytes } from "./support/threemf";

afterEach(() => {
  setLogSink(() => {});
  vi.restoreAllMocks();
});

/** Send a request whose work stops with TaskCancelled, and return the events that were logged as errors. */
async function errorsOf(cancelByPage: boolean): Promise<unknown[]> {
  const controller = new AbortController();
  const errors: unknown[] = [];
  setLogSink((text, level) => {
    if (level === "ERROR") errors.push((JSON.parse(text) as { event: string }).event);
  });
  vi.spyOn(ImagePreprocessor, "getImageDimensions").mockImplementation(() => {
    if (cancelByPage) controller.abort();
    return Promise.reject(new TaskCancelled());
  });
  const request: EngineRequest = {
    method: "POST", path: "/api/convert/crop", query: new URLSearchParams(), headers: new Headers(),
    body: { kind: "form", entries: [
      ["image", new File([fixtureBytes("common/images/pixel_art.png") as BlobPart], "a.png", { type: "image/png" })],
    ] },
    signal: controller.signal,
  };
  expect((await handleRequest(request)).status).toBe(500);
  return errors;
}

it("does not log a request that the page cancelled", async () => {
  expect(await errorsOf(true)).toEqual([]);
});

it("still logs a cancelled task when the page waits for it", async () => {
  expect(await errorsOf(false)).toEqual(["api_unhandled_exception"]);
});
