// SPDX-License-Identifier: AGPL-3.0-only
// Each scenario runs the same steps as upstream ec3df716, and checks the result, the requests and all library
// files after every step.
//
// Tolerance (set before any web result was seen): none. Results, JSON fields, error types, error texts and
// status codes must be identical, and `index.json` and `seed.json` must match byte for byte. The only allowed
// differences:
// - A browser does not say why a connection failed, so only the text before the reason is compared.
// - paths in errors are
//   relative to the library.
// - `source_scope` uses a random key, so only its form is compared.
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as seed from "../src/api/lut_seed";
import * as sync from "../src/api/services/lut_registry_sync";
import { saveSourcePreferences } from "../src/core/resource_sources";
import type { Dict } from "../src/core/single_stage/python_support";
import { changeUserFiles } from "../src/engine/user_files";
import { LUTManager } from "../src/utils/lut_manager";
import { pyJsonDumps } from "../src/lib/python_json";
import { clearStorage, connectPorts, expected, fixture, fromBase64, libraryFiles, outcome } from "./registry_lut_support";

const BASE = "https://mirror.test/public/v1";
const NETWORK_ERROR = "connection lost";
let routes: Dict;
let requests: string[];

beforeAll(connectPorts);
beforeEach(async () => {
  await clearStorage();
  routes = {};
  requests = [];
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T08:30:00.123Z") });
  vi.spyOn(crypto, "randomUUID").mockReturnValue("01234567-89ab-cdef-0123-456789abcdef");
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin + url.pathname).toMatch(/^https:\/\/mirror\.test\/public\/v1\//);
    const path = url.pathname.slice(new URL(BASE).pathname.length);
    requests.push(path);
    const response = (routes[path] ?? { status: 404 }) as Dict | "network";
    if (response === "network") return Promise.reject(new TypeError("Failed to fetch"));
    const body = "b64" in response
      ? fromBase64(response.b64)
      : new TextEncoder().encode(pyJsonDumps(response.json ?? null));
    const headers = { "content-length": String(body.length), ...response.headers };
    return Promise.resolve(new Response(body, { status: response.status ?? 200, headers }));
  });
  await saveSourcePreferences("mirror", BASE);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function runStep(op: string, args: any): Promise<unknown> {
  switch (op) {
    case "advance":
      vi.setSystemTime(Date.now() + args.ms);
      return null;
    case "write":
      // Files that the test writes directly bypass the code that forgets the scan of the LUT folder.
      LUTManager.invalidatePresetCache();
      return changeUserFiles((files) => files.write(args.path, fromBase64(args.data)));
    case "remove":
      LUTManager.invalidatePresetCache();
      return changeUserFiles((files) => files.remove(args.path));
    case "install_archive":
      return sync.installLutArchiveBytes(args.entry, fromBase64(args.package), "offline:test");
    case "restore":
      return sync.restoreLutRevision(args.lut_id, args.revision_id);
    case "status":
      return sync.registryStatus();
    case "presence":
      return sync.catalogItemLocalPresence(args.item);
    case "versions":
      return Object.fromEntries(await sync.installedLutVersions());
    case "displays":
      return Object.fromEntries(await sync.installedLutDisplays());
    case "catalog": {
      const { preview_ids: previewIds, ...options } = args;
      return sync.fetchRemoteCatalog({ ...options, previewIds });
    }
    case "install":
      return sync.installLutPackage(args.lut_id, args.revision_id, args.channels);
    case "seed": {
      const functions: Record<string, (...values: any[]) => unknown> = {
        lut_seed_status: seed.lutSeedStatus,
        lut_seed_catalog: seed.lutSeedCatalog,
        add_matching_seed_previews: seed.addMatchingSeedPreviews,
        install_lut_seed_revision: seed.installLutSeedRevision,
        install_lut_seed_if_needed: seed.installLutSeedIfNeeded,
        restore_lut_seed: seed.restoreLutSeed,
      };
      return functions[args.name](...(args.args ?? []));
    }
    default:
      throw new Error(`Unknown step ${op}`);
  }
}

test.each(fixture("scenarios.json") as { name: string; steps: Dict[] }[])("$name", async ({ steps }) => {
  for (const [index, step] of steps.entries()) {
    if (step.op === "routes") {
      Object.assign(routes, step.args);
      continue;
    }
    requests.length = 0;
    const result = await outcome(() => runStep(step.op, step.args));
    const wanted = expected(step);
    const label = `step ${index}: ${step.op}`;
    if (typeof result.value?.source_scope === "string") {
      expect(result.value.source_scope, label).toMatch(/^[0-9a-f]{64}$/);
      result.value.source_scope = "<scope>";
    }
    if (wanted.message?.endsWith(NETWORK_ERROR)) {
      const prefix = wanted.message.slice(0, -NETWORK_ERROR.length);
      expect(result.message.slice(0, prefix.length), label).toBe(prefix);
      result.message = wanted.message;
    }
    expect(result, label).toEqual(wanted);
    expect(requests, label).toEqual(step.requests);
    expect(await libraryFiles(), label).toEqual(step.files);
  }
}, 30_000);
