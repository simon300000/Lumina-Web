// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The main flow in the original interface, only by clicking: import a LUT in "LUT管理", upload an image in
 * "图像转换", choose the LUT, preview, and "生成并下载" a 3MF.
 *
 * Steps that do not work yet are avoided and listed here, so that this test checks the rest of the flow:
 * - Error prompts of routes that are not ported yet are closed with "暂不". Only the routes in `NOT_PORTED` may
 *   show one; remove a route there when it works.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, expect, openApp, test, type Page } from "./fixtures";

/** Routes whose error prompt is expected for now, and who ports them. */
const NOT_PORTED = [
  "/api/extractor/gradient-card-materials", // extractor, scheduled by main
  "/api/convert/selection/", // imageformats
  "core/projects/dependencies is not connected", // POST /api/lut/project-source
];

/** Close the error prompts of routes that are not ported yet. Any other prompt fails the test. */
async function dismissErrors(page: Page): Promise<void> {
  for (const prompt of await page.getByRole("alertdialog", { name: "出现了一个错误" }).all()) {
    const text = await prompt.innerText().catch(() => "");
    if (text === "") continue; // already closed
    expect(NOT_PORTED.some((item) => text.includes(item)), text).toBe(true);
    await prompt.getByRole("button", { name: "暂不" }).click().catch(() => undefined);
  }
}

test("an image goes from upload to a downloaded 3MF by clicking", async ({ page, site }) => {
  test.setTimeout(240_000);
  await openApp(page, site);
  await page.getByRole("button", { name: "知道了" }).click();
  await dismissErrors(page);
  await page.getByRole("button", { name: "跳过", exact: true }).click();

  await page.getByRole("button", { name: "LUT管理" }).click();
  await page.locator("input[type=file][accept*='.npy']")
    .setInputFiles(join(REPO_DIR, "tests/fixtures/common/luts/rybw4.npy"));
  await expect(page.getByText("LUT 已保存: Custom - rybw4")).toBeVisible();

  await page.getByRole("button", { name: "图像转换" }).click();
  // "上传后裁剪" is on by default, so the crop dialog opens after the upload.
  await expect(page.getByRole("switch", { name: "上传后裁剪" })).toBeChecked();
  await page.getByText("经典 LUT", { exact: true }).click();
  await page.locator("input[type=file]").first()
    .setInputFiles(join(REPO_DIR, "tests/fixtures/common/images/pixel_art.png"));
  const crop = page.getByRole("dialog", { name: "裁切与旋转" });
  await expect(crop.getByText("原图: 16 × 16 像素")).toBeVisible();
  await dismissErrors(page);
  await crop.getByRole("button", { name: "应用更改" }).click();
  await expect(crop).toBeHidden();
  await expect(page.getByRole("img", { name: "预览图片" })).toBeVisible();

  await dismissErrors(page);
  await page.getByRole("button", { name: "选择 LUT 数据库…" }).click();
  const picker = page.getByRole("dialog", { name: "选择 LUT" });
  await picker.getByRole("button", { name: "个人" }).click();
  await picker.getByText("rybw4", { exact: true }).click();
  await picker.getByRole("button", { name: "确认" }).click();

  await page.getByRole("button", { name: "预览", exact: true }).click();
  await expect(page.getByRole("heading", { name: "分层预览" })).toBeVisible({ timeout: 60_000 });
  await dismissErrors(page);

  const download = page.waitForEvent("download", { timeout: 120_000 });
  await page.getByRole("button", { name: "生成并下载" }).click();
  const file = await download;
  const path = join(test.info().outputDir, "model.3mf");
  await file.saveAs(path);
  const bytes = readFileSync(path);
  expect([...bytes.subarray(0, 2)]).toEqual([0x50, 0x4b]);
  expect(bytes.includes(Buffer.from("3D/3dmodel.model"))).toBe(true);
  // The name of core/naming.generate_model_filename. Without "preserve upload filename", it starts with the name
  // of the temporary upload file, as in the original (there "tmp…", here a UUID).
  expect(file.suggestedFilename()).toMatch(/_Lumina_HiFi_4C_\d{8}_\d{6}\.3mf$/);
});
