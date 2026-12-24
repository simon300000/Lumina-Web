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

test("settings saved by an older version work, and errors have the new form", async ({ page, site }) => {
  test.setTimeout(120_000);
  await openApp(page, site);
  const png = readFileSync(join(FIXTURES, "files", Object.keys(expected).find((name) => name.endsWith(".png"))!));
  const post = (base64: string, params: object) => page.evaluate(async ([data, json]) => {
    const form = new FormData();
    form.append("image", new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], "a.png"));
    form.append("params", json);
    const response = await fetch("/api/vectorize", { method: "POST", body: form });
    return { status: response.status, body: await response.json() };
  }, [base64, JSON.stringify(params)] as const);

  const older = await post(png.toString("base64"), { num_colors: 5, max_working_pixels: 1_000_000 });
  expect(older).toMatchObject({ status: 200, body: { status: "ok", metadata: { warnings: expect.any(Array) } } });
  expect(await post(png.toString("base64"), { svg_stroke_width: 1 })).toMatchObject({ status: 422 });
  expect(await post(Buffer.from("not an image").toString("base64"), {})).toMatchObject({
    status: 422, body: { detail: { code: "vectorizer_image_decode_failed", stage: "vectorizer", recoverable: true } },
  });
});
