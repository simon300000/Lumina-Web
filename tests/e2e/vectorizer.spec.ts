// SPDX-License-Identifier: AGPL-3.0-only
// The complete image-to-SVG request in every browser: engine, compute Worker, decoding and WebAssembly.
// The SVG must have the same bytes in all browsers and in Node (web-output.json, checked by
// web/test/vectorizer/vectorizer_api.test.ts).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, expect, openApp, test } from "./fixtures";

const FIXTURES = join(REPO_DIR, "tests/fixtures/vectorizer-files");
const expected = JSON.parse(readFileSync(join(FIXTURES, "web-output.json"), "utf8")) as Record<string, string>;

test("image to SVG gives the same bytes in every browser, also when repeated", async ({ page, site }) => {
  test.setTimeout(180_000);
  await openApp(page, site);
  for (const [name, hash] of [...Object.entries(expected), Object.entries(expected)[0]]) {
    const data = readFileSync(join(FIXTURES, "files", name)).toString("base64");
    const svg = await page.evaluate(async ([fileName, base64]) => {
      const form = new FormData();
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      form.append("image", new File([bytes], fileName));
      form.append("params", "{}");
      const response = await fetch("/api/vectorize", { method: "POST", body: form });
      const body = (await response.json()) as { svg_url: string };
      if (response.status !== 200) throw new Error(JSON.stringify(body));
      return (await fetch(body.svg_url)).text();
    }, [name, data] as const);
    expect(createHash("sha256").update(svg).digest("hex"), name).toBe(hash);
  }
});
