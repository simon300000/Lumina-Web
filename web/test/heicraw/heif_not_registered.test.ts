// SPDX-License-Identifier: AGPL-3.0-only
// Compute Workers run tasks of different upstream processes, and not all of those register HEIF. So no product
// code may add the HEIF plugin to the shared list. Vitest gives every test file its own modules, so the tests
// that register the plugin for themselves do not change this one.
import { beforeAll, expect, test } from "vitest";
import { ensurePngTempfile, HAS_HEIF } from "../../src/api/file_bridge";
import { UnidentifiedImageError } from "../../src/engine/errors";
import { TASKS } from "../../src/engine/tasks";
import { initImageCodec, openImage, openImageAsync } from "../../src/lib/pillow_open";
import { FIXTURES, readBytes, readJson } from "./helpers";

const bytes = readBytes(new URL("heif/rgb.heic", FIXTURES));
const tasks = Object.entries(TASKS).filter(([name]) => !name.startsWith("e2e."));

beforeAll(async () => {
  await initImageCodec();
});

test("loading every task of the product does not register HEIF", async () => {
  expect(tasks.map(([name]) => name)).toContain("file_bridge.rawToPng");
  expect(tasks.map(([name]) => name)).toContain("vectorizer.run");
  for (const [, load] of tasks) expect(typeof (await load())).toBe("function");
  await import("../../src/lib/pillow_heif");
  expect(() => openImage(bytes)).toThrow(UnidentifiedImageError);
  await expect(openImageAsync(bytes)).rejects.toBeInstanceOf(UnidentifiedImageError);
});

test("HEIC uploads are not supported yet, and the answer does not say that the file is damaged", async () => {
  // The results of upstream with pillow-heif are in heif_upload.json, for when uploads are connected.
  const { cases } = readJson("heif_upload.json");
  expect(Object.keys(cases)).toHaveLength(49);
  expect(HAS_HEIF).toBe(false);
  for (const name of ["photo.heic", "PHOTO.HEIF"]) {
    await expect(ensurePngTempfile(new File([bytes], name))).rejects.toMatchObject({
      status_code: 422, detail: "当前环境暂不支持 HEIC/HEIF 图片，请先转换为 PNG/JPEG 后再上传。",
    });
  }
});
