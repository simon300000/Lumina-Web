// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_registry.py, which sends requests to the app of upstream ec3df716 (create_app) and runs
// api/material_sync_scheduler.py, with httpx.MockTransport. The same steps run here with a mocked `fetch`.
//
// Tolerance (set before any web result was seen): none. Status codes, JSON bodies (422 details included), results,
// log levels, log texts, every log field, the requests and their order, and the waits before a retry must be
// identical. Objects are compared by field. The only exceptions:
// - `source_scope` uses a random key, so only its form is compared.
// - The reference has no offline collection, like the web version (plan 2.2 item 6). It sends the header that the
//   `local_client` check of upstream needs. The web version has no such check (plan 3).
// - Upstream lists the two tasks and cancels them. The web version returns one function that stops them.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import * as db from "../src/engine/db";
import { handleRequest } from "../src/api/app";
import { resetEnv, setEnv } from "../src/api/environ";
import * as scheduler from "../src/api/material_sync_scheduler";
import { SOURCES_KEY, effectivePreferences, saveSourcePreferences, sourceSettingsStatus } from "../src/core/resource_sources";
import { OSError } from "../src/engine/errors";
import type { EngineRequest } from "../src/engine/http";
import { connectPorts } from "./registry_lut_support";
import {
  type Dict, BASE, START, clearStorage, fixture, hooks, pack, requests, setRoute, sleeps, startServer, stopServer,
} from "./registry_catalog_support";

// Record the arguments of the scheduler's logger, because DEBUG lines are not written.
const logs = vi.hoisted(() => [] as { level: string; message: string; extra: Record<string, unknown> }[]);
vi.mock("../src/api/structured_logging", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api/structured_logging")>();
  const record = (level: string) => (message: string, extra: Record<string, unknown> = {}) => void logs.push({ level, message, extra });
  return {
    ...original,
    getLogger: (name: string) => name === "api.material_sync_scheduler"
      ? { debug: record("debug"), info: record("info"), warning: record("warning"), error: record("error") }
      : original.getLogger(name),
  };
});

beforeAll(connectPorts);
beforeEach(async () => {
  await clearStorage();
  startServer();
  logs.length = 0;
});
afterEach(() => {
  resetEnv();
  return stopServer();
});

async function call(method: string, path: string, body: unknown = null): Promise<{ status: number; body: unknown }> {
  const request: EngineRequest = {
    method, path: `/api/resources${path}`, query: new URLSearchParams(),
    headers: new Headers(body === null ? {} : { "content-type": "application/json" }),
    body: body === null ? null : { kind: "text", text: JSON.stringify(body) },
    signal: new AbortController().signal,
  };
  const response = await handleRequest(request);
  return { status: response.status, body: JSON.parse(response.body as string) as unknown };
}

describe("/api/resources", () => {
  const groups = fixture("api.json") as Dict[];

  test.each(groups.map((group) => [group.name as string, group.steps as Dict[]] as const))("%s", async (_name, steps) => {
    for (const [index, step] of steps.entries()) {
      if (step.op === "settings") await db.setValue(SOURCES_KEY, step.text);
      else if (step.op === "change_source") hooks.onRequest = () => saveSourcePreferences(step.mode);
      else if (step.op === "advance") vi.setSystemTime(Date.now() + (step.ms as number));
      else if (step.op === "route") setRoute(step.path, step.replies);
      else {
        requests.length = 0;
        const { method, path } = step as { method: string; path: string };
        const request = step.request as unknown;
        expect({ index, method, path, request, ...(await call(method, path, request)), requests: [...requests] }).toEqual({
          index, method, path, request, status: step.status, body: step.body, requests: step.requests,
        });
      }
    }
  });

  // Upstream: `except OSError` of PUT /source, and of the two functions that must not stop the app.
  test.each([
    // Upstream e31d78c8: ENOSPC behind a 503 is reported as insufficient_storage (resource_error in _log_http_exception).
    ["StorageQuotaError", new db.StorageQuotaError(28, "No space left on device"), 507, {
      code: "insufficient_storage", message: "Free up space on the destination drive and retry.", recoverable: true,
      stage: "api",
    }],
    ["DOMException", new DOMException("disk error", "UnknownError"), 503,
      "Resource source settings could not be saved. Check local storage and retry."],
  ])("the settings cannot be saved (%s)", async (_name, error, status, detail) => {
    await saveSourcePreferences("mirror", BASE);
    vi.spyOn(db.Transaction.prototype, "put").mockRejectedValueOnce(error);
    expect(await call("PUT", "/source", { mode: "github" })).toEqual({
      status, body: { detail },
    });
    expect(await effectivePreferences()).toEqual({ mode: "mirror", mirror_url: BASE });
  });

  test("the settings cannot be read", async () => {
    await saveSourcePreferences("mirror", BASE);
    const get = vi.spyOn(db.Transaction.prototype, "get");
    for (const error of [new DOMException("disk error", "UnknownError"), new OSError("disk error")]) {
      get.mockRejectedValueOnce(error);
      expect(await effectivePreferences()).toEqual({ mode: "default", mirror_url: "" });
      get.mockRejectedValueOnce(error);
      expect(await sourceSettingsStatus()).toEqual({ mode: "default", mirror_url: "", error: "invalid_settings" });
    }
  });
});

describe("material_sync_scheduler", () => {
  const { runs, schedule } = fixture("scheduler.json") as { runs: Dict[]; schedule: Dict };
  // `extra=` has None where the web version has undefined.
  const recordedLogs = () => logs.map(({ level, message, extra }) => ({
    level, message, extra: Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, value ?? null])),
  }));
  const plainScope = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(plainScope);
    if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (key !== "source_scope") return [key, plainScope(item)];
      expect(item).toMatch(/^[0-9a-f]{64}$/);
      return [key, "scope"];
    }));
  };

  test.each(runs.map((item) => [item.name as string, item] as const))("run: %s", async (name, item) => {
    const base = item.base as string;
    await saveSourcePreferences("mirror", base);
    for (const step of item.steps as Dict[]) {
      setRoute(`${base.slice(BASE.length)}/materials/catalog.json`, step.materials);
      setRoute(`${base.slice(BASE.length)}/luts/catalog.json`, step.luts);
      logs.length = 0;
      requests.length = 0;
      sleeps.length = 0;
      const run = () => scheduler.runMaterialSyncRefreshOnce(name);
      const value = item.busy ? await db.withLock("material-sync-refresh", run) : await run();
      expect({ value: pack(plainScope(value)), logs: recordedLogs(), requests: [...requests], sleeps: [...sleeps] }).toEqual({
        value: step.value, logs: step.logs, requests: step.requests, sleeps: step.sleeps,
      });
      vi.setSystemTime(Date.now() + 400_000);
    }
    expect(Date.now()).toBe(START + 400_000 * (item.steps as Dict[]).length);
  });

  test("another tab is refreshing: the lock is released after a run", async () => {
    await saveSourcePreferences("mirror", `${BASE}/lock`);
    let finish = () => undefined as void;
    hooks.onRequest = () => new Promise<void>((resolve) => (finish = resolve));
    const first = scheduler.runMaterialSyncRefreshOnce("first");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(await scheduler.runMaterialSyncRefreshOnce("second")).toBeNull();
    expect(recordedLogs().map(({ extra }) => [extra.event, extra.reason])).toEqual([["material_sync_auto_refresh_skipped", "second"]]);
    finish();
    expect(await first).toBeNull(); // The reply is 404.
    await scheduler.runMaterialSyncRefreshOnce("third");
    expect(recordedLogs().map(({ extra }) => [extra.event, extra.reason]).slice(1)).toEqual([
      ["material_sync_auto_refresh_failed", "first"], ["material_sync_auto_refresh_failed", "third"],
    ]);
  });

  test("schedule: at the start and 6 hours after each run", async () => {
    // The vitest configuration turns the refresh off; this test needs the defaults of the original.
    setEnv("LUMINA_MATERIAL_SYNC_STARTUP_REFRESH", null);
    setEnv("LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S", null);
    expect(await scheduler.materialSyncStartupRefreshEnabled()).toBe(schedule.startup);
    expect(await scheduler.materialSyncRefreshIntervalS()).toBe(Number(schedule.interval_s));
    const interval = Number(schedule.interval_s) * 1000;
    expect(interval).toBe(6 * 3600 * 1000);

    await saveSourcePreferences("mirror", `${BASE}/schedule`);
    stopServer();
    // Only the two 6-hour waits use the fake clock. Every catalog request fails at once, with a status that is not retried.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
    let hold: Promise<void> | null = null;
    vi.stubGlobal("fetch", async () => {
      await hold;
      return new Response("", { status: 404 });
    });
    const reasons = () => recordedLogs().filter(({ extra }) => extra.event === "material_sync_auto_refresh_failed").map(({ extra }) => extra.reason);
    const until = async (count: number) => {
      for (let round = 0; round < 1000 && reasons().length < count; round += 1) await new Promise((resolve) => setImmediate(resolve));
      // Let the loop start its next wait.
      for (let round = 0; round < 20; round += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    const stop = await scheduler.startMaterialSyncAutoRefreshTasks();
    expect(recordedLogs().filter(({ extra }) => extra.event === "material_sync_auto_refresh_scheduled")).toEqual(
      (schedule.logs as Dict[]).map((line) => ({ ...line, extra: { ...line.extra, interval_s: Number(line.extra.interval_s) } })));
    await until(1);
    expect(reasons()).toEqual(["startup"]);
    const runsExpected = (schedule.events as [string, unknown][]).filter(([kind]) => kind === "run").map(([, reason]) => reason);
    for (let count = 2; count <= runsExpected.length; count += 1) {
      await vi.advanceTimersByTimeAsync(interval - 1);
      await until(count - 1);
      expect(reasons()).toEqual(runsExpected.slice(0, count - 1));
      await vi.advanceTimersByTimeAsync(1);
      await until(count);
      expect(reasons()).toEqual(runsExpected.slice(0, count));
    }

    // The next wait only starts when a run is done.
    const count = runsExpected.length;
    let finish = () => undefined as void;
    hold = new Promise<void>((resolve) => (finish = resolve));
    await vi.advanceTimersByTimeAsync(interval);
    await until(count);
    expect(vi.getTimerCount()).toBe(1); // The time limit of the request.
    hold = null;
    finish();
    await until(count + 1);
    expect(reasons()).toHaveLength(count + 1);
    expect(vi.getTimerCount()).toBe(1); // The next 6 hours.
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(interval * 3);
    expect(reasons()).toHaveLength(count + 1);
  });
});
