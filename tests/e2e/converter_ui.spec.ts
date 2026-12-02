// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The main flow in the original interface, only by clicking: import a LUT in "LUT管理", upload an image in
 * "图像转换", choose the LUT, preview, and "生成并下载" a 3MF.
 *
 * Steps that do not work yet are avoided and listed here, so that this test checks the rest of the flow:
 * - "上传后裁剪" is switched off: /api/convert/crop is not ported (ImagePreprocessor).
 * - Error prompts of routes that are not ported (gradient-card materials, bed sizes, selection, project LUT
 *   source) are closed with "暂不".
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, expect, openApp, test, type Page } from "./fixtures";

/** Close the error prompts of routes that are not ported yet. */
async function dismissErrors(page: Page): Promise<void> {
  for (const button of await page.getByRole("button", { name: "暂不" }).all()) {
    await button.click().catch(() => undefined);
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
  await page.getByText("上传后裁剪", { exact: true }).click();
  await expect(page.getByRole("switch", { name: "上传后裁剪" })).not.toBeChecked();
  await page.getByText("经典 LUT", { exact: true }).click();
  await page.locator("input[type=file]").first()
    .setInputFiles(join(REPO_DIR, "tests/fixtures/common/images/pixel_art.png"));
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
  expect(file.suggestedFilename()).toMatch(/\.3mf$/);
});
