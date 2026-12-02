// SPDX-License-Identifier: AGPL-3.0-only
// POST /api/extractor/extract-gradient-card-stage-a in the browser: engine, image decoding, OpenCV and the fit.
// The values are compared in Node with all limits (web/test/core/single_stage/gradient_extract_route.test.ts);
// here only what the browser could change: the status, the error detail, and the fields of the original's
// response that are E (integers, colors, warnings, orientations), with mean dE within opencv_float_lab, and both
// warp previews served as PNG files.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, expect, openApp, test } from "./fixtures";

const FIXTURES = join(REPO_DIR, "tests/fixtures/numerics/gradient_fit");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function steps(name: string): any[] {
  const { steps: all, shared } = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
  // References to repeated values ({"$shared": name}) are only a way of writing the reference.
  const deref = (v: any): any => (Array.isArray(v) ? v.map(deref) : v !== null && typeof v === "object"
    ? ("$shared" in v ? deref(shared[v.$shared]) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deref(x)]))) : v);
  return deref(all);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function post(page: import("./fixtures").Page, request: any) {
  const files = Object.entries(request.files as Record<string, string>)
    .map(([field, name]) => [field, name, readFileSync(join(FIXTURES, "inputs", name)).toString("base64")]);
  return page.evaluate(async ([form, files]) => {
    const data = new FormData();
    for (const [k, v] of Object.entries(form as Record<string, string>)) data.append(k, v);
    for (const [field, name, base64] of files as string[][]) {
      data.append(field as string, new File([Uint8Array.from(atob(base64 as string), (c) => c.charCodeAt(0))], name as string));
    }
    const response = await fetch("/api/extractor/extract-gradient-card-stage-a", { method: "POST", body: data });
    const body = await response.json();
    const previews: [string | null, number][] = [];
    if (response.status === 200) {
      for (const url of [body.white_warp_preview_url, body.black_warp_preview_url]) {
        const file = await fetch(url);
        const bytes = new Uint8Array(await file.arrayBuffer());
        previews.push([file.headers.get("content-type"), new DataView(bytes.buffer).getUint32(16)]);
      }
    }
    return { status: response.status, body, previews };
  }, [request.form, files] as const);
}

test("gradient card extraction and a kit error", async ({ page, site }) => {
  test.setTimeout(180_000);
  await openApp(page, site);
  const [extract] = steps("normal_auto");
  const result = await post(page, extract.request);
  expect(result.status).toBe(200);
  const ref = extract.response;
  for (const key of ["sample_count", "thickness_layers", "sample_boxes", "white_zero_rgb", "black_zero_rgb", "estimated_rgb",
    "estimated_k", "warp_width_px", "warp_height_px"]) {
    expect(result.body.material_summary[key], key).toEqual(ref.material_summary[key]);
  }
  expect(result.body.warnings).toEqual(ref.warnings);
  expect(result.body.orientation_ranking.top_candidates.map((c: { white_orientation: string; black_orientation: string }) =>
    `${c.white_orientation}/${c.black_orientation}`)).toEqual(ref.orientation_ranking.top_candidates.map(
    (c: { white_orientation: string; black_orientation: string }) => `${c.white_orientation}/${c.black_orientation}`));
  expect(Math.abs(result.body.fit_summary.overall_validation.mean_delta_e - ref.fit_summary.overall_validation.mean_delta_e))
    .toBeLessThanOrEqual(1e-4);
  // PNG width from the IHDR chunk
  expect(result.previews).toEqual([["image/png", ref.material_summary.warp_width_px], ["image/png", ref.material_summary.warp_width_px]]);

  const failing = steps("errors").find((s) => s.request.files?.dataset_zip === "short_step_layers.zip");
  const error = await post(page, failing.request);
  expect([error.status, error.body.detail]).toEqual([failing.status, failing.response.detail]);
});
