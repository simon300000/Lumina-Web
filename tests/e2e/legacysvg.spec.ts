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
const LEGACY_NODE_KNOWN = ["gap/only", "stroke/closed", "damaged/bad_number"];
/**
 * Known differences of WebKit, measured on 2026-12-05 (macOS arm64): its compute Worker has a smaller stack, so the
 * documents nested several hundred levels deep (see WEBKIT_MIN_DEPTH) end with a JavaScript RangeError ("Maximum
 * call stack size exceeded") before the emulated Python limit of 1000 frames. Upstream handles up to 992 levels; real files are far below
 * that. On the other hand, the math functions of WebKit give the same last bits as upstream for two Node failures.
 */
const LEGACY_WEBKIT_STACK = [
  "deep/group/992", "deep/svg_viewbox/991", "deep/svg_visible/992", "deep/very_deep/100000",
  "deep/very_deep_direct/5000",
];
const LEGACY_KNOWN: Record<string, string[]> = {
  chromium: LEGACY_NODE_KNOWN,
  firefox: LEGACY_NODE_KNOWN,
  webkit: [...LEGACY_WEBKIT_STACK, "gap/only"],
};
/**
 * WebKit must still handle this many nested groups. Measured after the other samples (the JIT then uses more
 * stack): 700 levels work, 750 do not. In a fresh Worker 850 work and 900 do not.
 */
const WEBKIT_MIN_DEPTH = 500;

// The skip is decided before the page exists: a test that skips after opening a page makes no request, and the
// context fixture then reports that Firefox did not use the proxy.
test.describe(() => {
  test.skip(({ browserName }) => !(browserName in SVGELEMENTS_KNOWN),
    "the known differences of this browser were not measured yet");

  test("svgelements samples in a compute Worker", async ({ page, site, browserName }) => {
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
});

/** Adds `deep/group/<depth>`: deep/group/992 with fewer groups. The output does not depend on the depth. */
function withShallowerGroup(samples: string, depth: number): string {
  const parsed = JSON.parse(samples);
  const base = parsed.documents.find((item: { name: string }) => item.name === "deep/group/992");
  const text = Buffer.from(base.svg.b, "base64").toString("latin1");
  const svg = text.replace("<g>".repeat(992), "<g>".repeat(depth)).replace("</g>".repeat(992), "</g>".repeat(depth));
  if (svg === text) throw new Error("deep/group/992 changed");
  parsed.documents.push({ ...base, name: `deep/group/${depth}`, svg: { b: Buffer.from(svg, "latin1").toString("base64") } });
  return JSON.stringify(parsed);
}

test("legacy SVG parser samples in a compute Worker", async ({ page, site, browserName }) => {
  test.setTimeout(300_000);
  await openApp(page, site);
  const webkit = browserName === "webkit";
  const samples = webkit ? withShallowerGroup(legacySamples(), WEBKIT_MIN_DEPTH) : legacySamples();
  const { result } = await apiJson<{ result: Awaited<ReturnType<typeof runLegacySvgCheck>> }>(
    page, "POST", "/api/e2e/task", { task: "e2e.legacysvg", payload: { samples } },
  );
  expect(result.scope).toBe("DedicatedWorkerGlobalScope");
  expect(result.results.length).toBe(webkit ? 114 : 112);
  const failing = result.results.filter((item) => item.differences.length > 0);
  const differing = failing.map((item) => item.name.split(" ")[0]);
  expect([...new Set(differing)]).toEqual(LEGACY_KNOWN[browserName]);
  // The WebKit differences may only be the stack overflow.
  for (const item of failing.filter((entry) => LEGACY_WEBKIT_STACK.includes(entry.name.split(" ")[0]!))) {
    expect(item.differences.some((text) => text.includes("Maximum call stack size exceeded")), item.name).toBe(true);
    for (const text of item.differences) {
      expect(text, item.name).toMatch(/: JavaScript error |Maximum call stack size exceeded/);
    }
  }
});
