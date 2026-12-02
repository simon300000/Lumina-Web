// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The 3MF and GLB export in a compute Worker: fatcat with its data pack, n3mf writing to OPFS, reading the
 * file back, and a failed write that must leave no file.
 *
 * Acceptance, committed before the first browser run: the same bytes as Node (web-output.json, checked by
 * web/test/e2e_threemf.test.ts, whose 3MF is the Python reference). Also when repeated in the same Worker.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreemfCheckResult } from "../../web/src/engine/e2e_threemf";
import { REPO_DIR, apiJson, expect, openApp, test } from "./fixtures";

const expected = JSON.parse(readFileSync(join(REPO_DIR, "tests/fixtures/threemf/web-output.json"), "utf8"));

test("3MF and GLB export in a compute Worker give the same bytes as Node", async ({ page, site }) => {
  test.setTimeout(120_000);
  await openApp(page, site);
  for (let run = 0; run < 2; run += 1) {
    const { result } = await apiJson<{ result: ThreemfCheckResult }>(
      page, "POST", "/api/e2e/task", { task: "e2e.threemf", payload: {} },
    );
    const { scope, ...rest } = result;
    expect(scope).toBe("DedicatedWorkerGlobalScope");
    expect(rest).toEqual(expected);
  }
  // The data pack is published in the versioned folder of fatcat.
  expect(site.requests.some((request) => /^GET \/wasm\/[0-9a-f]{16}\/fatcat-data\.bin$/.test(request))).toBe(true);
});
