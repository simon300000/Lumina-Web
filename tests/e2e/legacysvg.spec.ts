// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The core samples of svgelements and of the legacy SVG parser in a compute Worker
 * (web/src/engine/e2e_svgelements.ts, e2e_legacysvg.ts), with the rules of web/test/lib/svgelements.test.ts and
 * web/test/core/legacy_svg.test.ts. Exactly the listed samples may differ: their known differences come from the
 * last bits of sin/cos/atan2 and of GEOS buffers.
 */
import { coreSamples as legacySamples } from "../../web/test/core/legacy_svg_core";
import { coreSamples as svgelementsSamples } from "../../web/test/lib/svgelements_core";
import type { runLegacySvgCheck } from "../../web/src/engine/e2e_legacysvg";
import type { runSvgelementsCheck } from "../../web/src/engine/e2e_svgelements";
import { apiJson, expect, openApp, test } from "./fixtures";

/**
 * The core samples that differ, by browser. They are not the same as in Node (svgelements.test.ts): the last bits of
 * Math.sin, Math.cos and so on differ between V8 builds. Measured in Chromium on 2026-12-02 (macOS arm64).
 * Firefox and WebKit were not measured yet.
 */
const SVGELEMENTS_KNOWN: Record<string, string[]> = {
  chromium: [
    "svgelements/paths 216", "svgelements/paths 223", "svgelements/paths 240", "svgelements/paths 351",
    "svgelements/paths 640",
    ...[0, 8, 13, 26, 32, 37, 47, 56, 61, 64].map((index) => `svgelements_extra/paths ${index}`),
  ],
};
/** The documents of the core samples that differ in Node (legacy_svg_robust.test.ts). */
const LEGACY_KNOWN = ["gap/only", "stroke/closed", "damaged/bad_number"];

test("svgelements samples in a compute Worker", async ({ page, site, browserName }) => {
  test.skip(!(browserName in SVGELEMENTS_KNOWN), "the known differences of this browser were not measured yet");
  test.setTimeout(300_000);
  await openApp(page, site);
  const { result } = await apiJson<{ result: Awaited<ReturnType<typeof runSvgelementsCheck>> }>(
    page, "POST", "/api/e2e/task", { task: "e2e.svgelements", payload: { samples: svgelementsSamples() } },
  );
  expect(result.scope).toBe("DedicatedWorkerGlobalScope");
  expect(result.results.length).toBeGreaterThan(40);
  const differing = result.results.filter((item) => item.differences.length > 0).map((item) => item.name);
  expect(differing).toEqual(SVGELEMENTS_KNOWN[browserName]);
});

test("legacy SVG parser samples in a compute Worker", async ({ page, site }) => {
  test.setTimeout(300_000);
  await openApp(page, site);
  const { result } = await apiJson<{ result: Awaited<ReturnType<typeof runLegacySvgCheck>> }>(
    page, "POST", "/api/e2e/task", { task: "e2e.legacysvg", payload: { samples: legacySamples() } },
  );
  expect(result.scope).toBe("DedicatedWorkerGlobalScope");
  expect(result.results.length).toBe(112);
  const differing = result.results.filter((item) => item.differences.length > 0).map((item) => item.name.split(" ")[0]);
  expect([...new Set(differing)]).toEqual(LEGACY_KNOWN);
});
