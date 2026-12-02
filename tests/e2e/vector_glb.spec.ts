// SPDX-License-Identifier: AGPL-3.0-only
// The analytic Vector preview GLB through the converter routes in the browser: an SVG preview with
// POST /api/convert/preview (vector mode), then the background GLB, which the compute Worker builds with
// core/pipeline/vector_glb_preview.ts (svg-core, OpenCV, GEOS and earcut loaded in that Worker). The GLB is
// compared in web/test/core/vector_glb_preview.test.ts; here only the route result and the file are checked.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, apiJson, expect, openApp, test } from "./fixtures";

test("an SVG preview gets the analytic vector GLB", async ({ page, site }) => {
  test.setTimeout(240_000);
  const logs: string[] = [];
  page.context().on("console", (message) => logs.push(message.text()));
  const problems = () => logs.filter((line) => /glb|error|fail/i.test(line)).join("\n");
  await openApp(page, site);

  const lut = [...readFileSync(join(REPO_DIR, "tests/fixtures/common/luts/rybw4.npy"))];
  const svg = readFileSync(join(REPO_DIR, "tests/fixtures/common/svg/basic_shapes.svg"), "utf8");
  const post = (url: string, fields: Record<string, string | number[]>, svgText = "") =>
    page.evaluate(async ([target, values, text]) => {
      const form = new FormData();
      for (const [key, value] of Object.entries(values)) {
        if (key === "image") form.append("image", new Blob([text], { type: "image/svg+xml" }), "basic_shapes.svg");
        else if (Array.isArray(value)) form.append(key, new Blob([new Uint8Array(value)]), "rybw4.npy");
        else form.append(key, value);
      }
      const response = await fetch(target, { method: "POST", body: form });
      return { status: response.status, text: await response.text() };
    }, [url, fields, svgText] as const);

  const uploaded = await post("/api/lut/upload", { file: lut });
  expect(uploaded.status, uploaded.text).toBe(200);
  const lutName = (JSON.parse(uploaded.text) as { name: string }).name;

  const preview = await post("/api/convert/preview", {
    image: "", source_kind: "legacy_single", lut_name: lutName, color_mode: "4-Color (RYBW)", target_width_mm: "60",
    modeling_mode: "vector", quantize_colors: "48",
  }, svg);
  expect(preview.status, `${preview.text}\n${problems()}`).toBe(200);
  const { session_id: sessionId } = JSON.parse(preview.text) as { session_id: string };

  let glb: { status: string; glb_url?: string | null; renderer?: string | null; fallback_reason?: string | null } =
    { status: "pending" };
  for (const started = Date.now(); glb.status === "pending" && Date.now() - started < 120_000;) {
    await page.waitForTimeout(250);
    glb = await apiJson(page, "GET", `/api/convert/glb-status/${sessionId}`);
  }
  expect([glb.status, glb.renderer, glb.fallback_reason], `${JSON.stringify(glb)}\n${problems()}`)
    .toEqual(["ready", "vector_analytic", null]);
  const file = await page.evaluate(async (target) => {
    const bytes = new Uint8Array(await (await fetch(target)).arrayBuffer());
    const length = new DataView(bytes.buffer).getUint32(12, true);
    return { head: new TextDecoder().decode(bytes.subarray(0, 4)), json: JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length))) };
  }, glb.glb_url!);
  expect(file.head).toBe("glTF");
  expect(file.json.meshes.map((mesh: { name: string }) => mesh.name)).toContain("backing_plate");
  expect(file.json.extensionsUsed).toEqual(["KHR_mesh_quantization"]);
});
