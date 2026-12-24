// SPDX-License-Identifier: AGPL-3.0-only
// The raster main flow through the converter routes, as the page calls them: a LUT uploaded with /api/lut/upload
// and chosen by name (LUTManager.resolve_source_selection), POST /api/convert/preview (form), the background GLB,
// POST /api/convert/generate and the 3MF download. It checks that the routes answer 200 and that the downloads
// are a GLB and a ZIP; the values of each step are compared in the unit tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, REPO_DIR, apiJson, expect, openApp, test } from "./fixtures";

const COLOR_MODE = "4-Color (RYBW)";

/** POST a multipart form from the page. A number list becomes a file; "image" is a small generated PNG. */
function postForm(
  page: Page, url: string, fields: Record<string, string | number[]>,
): Promise<{ status: number; text: string }> {
  return page.evaluate(async ([target, values]) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(values)) {
      if (key === "image") {
        const canvas = new OffscreenCanvas(24, 16);
        const context = canvas.getContext("2d")!;
        ["#e03030", "#30a040", "#2040d0", "#f0f0f0"].forEach((color, index) => {
          context.fillStyle = color;
          context.fillRect(index * 6, 0, 6, 16);
        });
        form.append("image", await canvas.convertToBlob({ type: "image/png" }), "stripes.png");
      } else if (Array.isArray(value)) {
        form.append(key, new Blob([new Uint8Array(value)]), "rybw4.npy");
      } else {
        form.append(key, value);
      }
    }
    const response = await fetch(target, { method: "POST", body: form });
    return { status: response.status, text: await response.text() };
  }, [url, fields] as const);
}

/** GET a file and return its status, size, first bytes and Content-Disposition. */
function download(
  page: Page, url: string,
): Promise<{ status: number; size: number; head: number[]; disposition: string | null }> {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status, size: bytes.length, head: [...bytes.subarray(0, 4)],
      disposition: response.headers.get("content-disposition"),
    };
  }, url);
}

test("an uploaded LUT image goes from preview to a 3MF download", async ({ page, site }) => {
  test.setTimeout(240_000);
  const logs: string[] = [];
  page.context().on("console", (message) => logs.push(message.text()));
  const problems = () => logs.filter((line) => /glb|error|fail/i.test(line)).join("\n");
  await openApp(page, site);

  const lut = readFileSync(join(REPO_DIR, "tests/fixtures/common/luts/rybw4.npy"));
  const uploaded = await postForm(page, "/api/lut/upload", { file: [...lut] });
  expect(uploaded.status, uploaded.text).toBe(200);
  const lutName = (JSON.parse(uploaded.text) as { name: string }).name;

  const missing = await postForm(page, "/api/convert/preview", {
    image: "", source_kind: "legacy_single", lut_name: "no such lut",
  });
  expect(missing).toEqual({ status: 404, text: '{"detail":"LUT not found: no such lut"}' });

  const preview = await postForm(page, "/api/convert/preview", {
    image: "", source_kind: "legacy_single", lut_name: lutName, color_mode: COLOR_MODE, target_width_mm: "12",
    modeling_mode: "high-fidelity", quantize_colors: "8",
  });
  expect(preview.status, `${preview.text}\n${problems()}`).toBe(200);
  const { session_id: sessionId } = JSON.parse(preview.text) as { session_id: string };
  expect(sessionId).toBeTruthy();

  const groups = await apiJson<{ status: string }>(page, "GET", `/api/convert/gradient-groups/${sessionId}`);
  expect(groups.status).toBe("ok");

  // Visible regions read mask_solid and matched_rgb from the session's preview cache (P04's arrays, as the worker
  // saved them). The pixel at x 1 is the red stripe of the 24 px image, scaled to the preview width.
  const region = await apiJson<{ color_hex: string; pixel_count: number }>(page, "POST", "/api/convert/region-detect", {
    session_id: sessionId, x: 1, y: 1,
  });
  expect(region.pixel_count).toBeGreaterThan(0);

  // The editor project of this session restores the preview parameters of a new preview of the same image.
  const editor = await page.evaluate(async (sid) => {
    const response = await fetch(`/api/convert/editor-project/${sid}`);
    const body = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status, type: response.headers.get("content-type"), bytes: [...body],
      text: response.ok ? "" : new TextDecoder().decode(body),
    };
  }, sessionId);
  expect(editor.status, editor.text).toBe(200);
  expect(editor.type).toBe("application/zip");
  const restored = await postForm(page, "/api/convert/preview", {
    image: "", source_kind: "legacy_single", lut_name: lutName, color_mode: COLOR_MODE, target_width_mm: "30",
    modeling_mode: "high-fidelity", quantize_colors: "8", project_editor: editor.bytes,
  });
  expect(restored.status, restored.text).toBe(200);
  const wrongMode = await postForm(page, "/api/convert/preview", {
    image: "", source_kind: "legacy_single", lut_name: lutName, color_mode: COLOR_MODE, target_width_mm: "12",
    modeling_mode: "vector", quantize_colors: "8", project_editor: editor.bytes,
  });
  expect(wrongMode).toEqual({
    status: 422, text: '{"detail":{"code":"editor_project_invalid","message":"Project edit source or mode does not match the current preview","recoverable":false,"stage":"project"}}',
  });

  // The segmented GLB preview is built in the background.
  let glb: { status: string; glb_url?: string | null } = { status: "pending" };
  for (const started = Date.now(); glb.status === "pending" && Date.now() - started < 120_000;) {
    await page.waitForTimeout(250);
    glb = await apiJson(page, "GET", `/api/convert/glb-status/${sessionId}`);
  }
  expect(glb.status, `${JSON.stringify(glb)}\n${problems()}`).toBe("ready");
  const glbFile = await download(page, glb.glb_url!);
  expect([glbFile.status, String.fromCharCode(...glbFile.head)]).toEqual([200, "glTF"]);

  const generated = await apiJson<{ download_url: string }>(page, "POST", "/api/convert/generate", {
    session_id: sessionId,
    params: { lut_name: lutName, target_width_mm: 12, color_mode: COLOR_MODE, modeling_mode: "high-fidelity" },
  });
  const threemf = await download(page, generated.download_url);
  expect([threemf.status, threemf.head.slice(0, 2)]).toEqual([200, [0x50, 0x4b]]);
  // The download is named like the original's output file (model filename of S09), not like the storage path.
  expect(threemf.disposition).toMatch(/filename="?[^"]*_Lumina_HiFi_4C_[^"]*\.3mf"?/);

  // The session's lut_path is a library path ("lut-preset/Custom/..."): it exists, and nothing fails.
  const cleanup = await apiJson<{ status: string; cleaned: number }>(page, "POST", "/api/convert/cleanup-session-files", {
    session_id: sessionId, keep_file_ids: [],
  });
  expect(cleanup.status).toBe("success");
});

test("a ColorChecker photo and its artifact get bounded public previews", async ({ page, site }) => {
  await openApp(page, site);
  const result = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(2400, 1200);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#808080";
    context.fillRect(0, 0, 2400, 1200);
    const post = async (url: string, form: FormData) => {
      const response = await fetch(url, { method: "POST", body: form });
      return { status: response.status, body: await response.json() };
    };
    const upload = new FormData();
    upload.append("file", await canvas.convertToBlob({ type: "image/png" }), "chart.png");
    upload.append("context", "colorchecker");
    const resource = await post("/api/system/preview-resources", upload);
    const preview = await fetch(resource.body.preview_url);
    const head = [...new Uint8Array(await preview.arrayBuffer()).subarray(0, 2)];
    const again = new FormData();
    again.append("resource_id", resource.body.resource_id);
    again.append("context", "colorchecker");
    const artifact = await post("/api/system/preview-artifacts", again);
    const wrong = new FormData();
    wrong.append("resource_id", resource.body.resource_id);
    wrong.append("context", "other");
    return { resource, head, previewStatus: preview.status, artifact, wrong: await post("/api/system/preview-artifacts", wrong) };
  });
  expect(result.resource.status, JSON.stringify(result.resource.body)).toBe(200);
  expect(result.resource.body).toMatchObject({ full_width: 2400, full_height: 1200 });
  expect(Math.max(result.resource.body.preview_width, result.resource.body.preview_height)).toBeLessThan(2400);
  expect([result.previewStatus, result.head]).toEqual([200, [0xff, 0xd8]]);
  expect(result.artifact.status, JSON.stringify(result.artifact.body)).toBe(200);
  expect(result.wrong).toEqual({ status: 422, body: { detail: "Unsupported preview context: other" } });
});

test("crop and auto-detect colours of an upload", async ({ page, site }) => {
  await openApp(page, site);
  const crop = await postForm(page, "/api/convert/crop", { image: "", x: "2", y: "3", width: "10", height: "50" });
  expect(crop.status, crop.text).toBe(200);
  const cropped = JSON.parse(crop.text) as { cropped_url: string; width: number; height: number };
  expect([cropped.width, cropped.height]).toEqual([10, 13]);
  const file = await download(page, cropped.cropped_url);
  expect([file.status, file.head]).toEqual([200, [0x89, 0x50, 0x4e, 0x47]]);

  const colors = await postForm(page, "/api/convert/auto-detect-colors", { image: "", target_width_mm: "60" });
  expect(colors.status, colors.text).toBe(200);
  expect(Object.keys(JSON.parse(colors.text)).sort()).toEqual(
    ["complexity_score", "max_safe", "recommended", "unique_colors"]);
});

test("bed sizes and the empty bed preview", async ({ page, site }) => {
  await openApp(page, site);
  const { beds } = await apiJson<{ beds: { label: string; is_default: boolean }[] }>(
    page, "GET", "/api/convert/bed-sizes");
  expect(beds.filter((bed) => bed.is_default).map((bed) => bed.label)).toEqual(["256×256 mm"]);
  const { preview_3d_url: url } = await apiJson<{ preview_3d_url: string }>(
    page, "GET", `/api/convert/bed-preview?bed_label=${encodeURIComponent("180×180 mm")}`);
  const glb = await download(page, url);
  expect([glb.status, String.fromCharCode(...glb.head)]).toEqual([200, "glTF"]);
});
