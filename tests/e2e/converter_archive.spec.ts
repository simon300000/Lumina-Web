// SPDX-License-Identifier: AGPL-3.0-only
// A material-archive conversion through the converter routes: three synthetic material archives
// (tests/fixtures/material_solver/materials) written to the user's files with the E2E route, POST
// /api/convert/preview with material_source=material_archive (fixed 5 layers), the background GLB (the
// material-archive branch of the segmented GLB), POST /api/convert/generate and the 3MF download. It checks that
// the routes answer 200 and that the downloads are a GLB and a ZIP; the values are compared in the unit tests.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Page, REPO_DIR, apiJson, expect, openApp, test } from "./fixtures";

const MATERIALS = ["PLA White", "PLA Red", "Brand/PLA Blue"];

function materialFiles(): Record<string, string> {
  const root = join(REPO_DIR, "tests/fixtures/material_solver/materials");
  const files: Record<string, string> = {};
  for (const name of MATERIALS) {
    for (const file of readdirSync(join(root, name))) {
      if (file.endsWith(".json")) files[`materials/${name}/${file}`] = readFileSync(join(root, name, file), "utf8");
    }
  }
  return files;
}

/** POST a form from the page; "image" is a small generated PNG. */
function postForm(page: Page, url: string, fields: Record<string, string>): Promise<{ status: number; text: string }> {
  return page.evaluate(async ([target, values]) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(values)) {
      if (key === "image") {
        const canvas = new OffscreenCanvas(24, 16);
        const context = canvas.getContext("2d")!;
        ["#e03030", "#f0f0f0", "#2040d0", "#c04050"].forEach((color, index) => {
          context.fillStyle = color;
          context.fillRect(index * 6, 0, 6, 16);
        });
        form.append("image", await canvas.convertToBlob({ type: "image/png" }), "stripes.png");
      } else {
        form.append(key, value);
      }
    }
    const response = await fetch(target, { method: "POST", body: form });
    return { status: response.status, text: await response.text() };
  }, [url, fields] as const);
}

function download(page: Page, url: string): Promise<{ status: number; head: number[] }> {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, head: [...bytes.subarray(0, 4)] };
  }, url);
}

test("a material-archive image goes from preview to a 3MF download", async ({ page, site }) => {
  test.setTimeout(300_000);
  const logs: string[] = [];
  page.context().on("console", (message) => logs.push(message.text()));
  const problems = () => logs.filter((line) => /glb|error|fail/i.test(line)).join("\n");
  await openApp(page, site);
  await apiJson(page, "POST", "/api/e2e/library", materialFiles());

  const preview = await postForm(page, "/api/convert/preview", {
    // The fields of the page's material-archive source (frontend/src/stores/converter/sources.ts).
    image: "", source_kind: "legacy_single", lut_name: "__material_archive__", material_source: "material_archive",
    selected_materials: JSON.stringify(MATERIALS),
    material_layer_count: "5", target_width_mm: "12", modeling_mode: "high-fidelity", quantize_colors: "8",
  });
  expect(preview.status, `${preview.text}\n${problems()}`).toBe(200);
  const { session_id: sessionId } = JSON.parse(preview.text) as { session_id: string };
  expect(sessionId).toBeTruthy();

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
    params: {
      source_kind: "legacy_single", lut_name: "__material_archive__", material_source: "material_archive",
      selected_materials: MATERIALS, material_layer_count: 5, target_width_mm: 12, modeling_mode: "high-fidelity",
    },
  });
  const threemf = await download(page, generated.download_url);
  expect([threemf.status, threemf.head.slice(0, 2)]).toEqual([200, [0x50, 0x4b]]);
});
