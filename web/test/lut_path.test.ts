// SPDX-License-Identifier: AGPL-3.0-only
// lutPathExists: a library path (three parts, not a storage path) is not an error, as Path.is_file() is not.
import { expect, test } from "vitest";
import { lutPathExists } from "../src/api/lut_path";
import { loadSessionLutRuntime } from "../src/api/routers/converter/common";
import { buildEditorProject } from "../src/api/editor_project";

test("a missing library path is false, not an error", async () => {
  expect(await lutPathExists("lut-preset/Custom/missing.json")).toBe(false);
  expect(await lutPathExists("not a path at all")).toBe(false);
  expect(await loadSessionLutRuntime({ lut_path: "lut-preset/Custom/missing.json", color_mode: "4-Color (RYBW)" },
    { colorLayers: 5, layerHeightMm: 0.08 })).toBeNull();
  // The export goes on to the next check (the preview cache) instead of failing on the LUT path.
  await expect(buildEditorProject({ lut_path: "lut-preset/Custom/missing.json", preview_cache: null }))
    .rejects.toThrow("Preview data is unavailable; run preview before saving project edits");
});
