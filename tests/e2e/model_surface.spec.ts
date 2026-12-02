// SPDX-License-Identifier: AGPL-3.0-only
// The model-surface flow through the routes, as the page calls them: POST /api/convert/model-surface/upload
// (an STL), /select by candidate, POST /api/convert/preview with the surface fields, then
// POST /api/convert/generate and the 3MF download. It checks statuses, the public error of an open model and
// that the download is a ZIP; the geometry is compared with upstream in the unit tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, REPO_DIR, apiJson, expect, openApp, test } from "./fixtures";

const COLOR_MODE = "4-Color (RYBW)";

/** POST a multipart form. Number lists become files named by `names`; "image" is a small generated PNG. */
function postForm(
  page: Page, url: string, fields: Record<string, string | number[]>, names: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  return page.evaluate(async ([target, values, fileNames]) => {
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
        form.append(key, new Blob([new Uint8Array(value)]), fileNames[key] ?? key);
      } else {
        form.append(key, value);
      }
    }
    const response = await fetch(target, { method: "POST", body: form });
    return { status: response.status, text: await response.text() };
  }, [url, fields, names] as const);
}

function download(page: Page, url: string): Promise<{ status: number; size: number; head: number[] }> {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, size: bytes.length, head: [...bytes.subarray(0, 4)] };
  }, url);
}

const model = (name: string): number[] =>
  [...readFileSync(join(REPO_DIR, "tests/fixtures/model_surface/core/models", name))];

test("an STL surface goes from upload and selection to a 3MF download", async ({ page, site }) => {
  test.setTimeout(240_000);
  const logs: string[] = [];
  page.context().on("console", (message) => logs.push(message.text()));
  const problems = () => logs.filter((line) => /error|fail/i.test(line)).join("\n");
  await openApp(page, site);

  const open = await postForm(page, "/api/convert/model-surface/upload", { model: model("open_box.stl") },
    { model: "open_box.stl" });
  expect(open.status).toBe(422);
  expect(JSON.parse(open.text).detail.error).toBe("model_surface_mesh_not_watertight");
  const unsupported = await postForm(page, "/api/convert/model-surface/upload", { model: [1, 2, 3] },
    { model: "model.ply" });
  expect(unsupported).toEqual({ status: 422, text: '{"detail":"Only STL and OBJ model files are supported."}' });

  const uploaded = await postForm(page, "/api/convert/model-surface/upload", { model: model("cube_binary.stl") },
    { model: "cube.stl" });
  expect(uploaded.status, `${uploaded.text}\n${problems()}`).toBe(200);
  const upload = JSON.parse(uploaded.text) as {
    model_file_id: string; summary: { face_count: number }; surface_candidates: { id: string; normal: number[] }[];
  };
  expect(upload.summary.face_count).toBe(12);
  expect(upload.surface_candidates).toHaveLength(6);
  const top = upload.surface_candidates.find((candidate) => candidate.normal[2] > 0.99)!;

  const selected = await apiJson<{ selection: { face_indices: number[] }; footprint: Record<string, unknown> }>(
    page, "POST", "/api/convert/model-surface/select",
    { model_file_id: upload.model_file_id, hit: { candidate_id: top.id } },
  );
  expect(selected.selection.face_indices.length).toBe(2);

  const lut = [...readFileSync(join(REPO_DIR, "tests/fixtures/common/luts/rybw4.npy"))];
  const lutUpload = await postForm(page, "/api/lut/upload", { file: lut }, { file: "rybw4.npy" });
  expect(lutUpload.status, lutUpload.text).toBe(200);
  const lutName = (JSON.parse(lutUpload.text) as { name: string }).name;

  const preview = await postForm(page, "/api/convert/preview", {
    image: "", source_kind: "legacy_single", lut_name: lutName, color_mode: COLOR_MODE, target_width_mm: "12",
    modeling_mode: "pixel", quantize_colors: "8",
    surface_model_file_id: upload.model_file_id,
    surface_selection_json: JSON.stringify(selected.selection),
    surface_footprint_json: JSON.stringify(selected.footprint),
    surface_placement_json: JSON.stringify({ mode: "edge_to_edge" }),
  });
  expect(preview.status, `${preview.text}\n${problems()}`).toBe(200);
  const { session_id: sessionId } = JSON.parse(preview.text) as { session_id: string };

  const generated = await apiJson<{ download_url: string }>(page, "POST", "/api/convert/generate", {
    session_id: sessionId,
    params: {
      lut_name: lutName, target_width_mm: 12, color_mode: COLOR_MODE, modeling_mode: "pixel",
      structure_mode: "Single-sided",
    },
  });
  const threemf = await download(page, generated.download_url);
  expect([threemf.status, threemf.head.slice(0, 2)], problems()).toEqual([200, [0x50, 0x4b]]);
});
