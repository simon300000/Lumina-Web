// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The main flow in the original interface, only by clicking: import a LUT in "LUT管理", upload an image in
 * "图像转换", crop, choose the LUT, preview, and "生成并下载" a 3MF. No error prompt or error banner may appear.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, expect, openApp, test, type Page } from "./fixtures";

/** The interface shows failed requests as an error prompt or, for server errors, as a banner. */
async function expectNoErrors(page: Page): Promise<void> {
  const prompts = page.getByRole("alertdialog", { name: "出现了一个错误" });
  expect(await prompts.count(), await prompts.allInnerTexts().then((texts) => texts.join("\n"))).toBe(0);
  await expect(page.getByText("服务器发生内部错误")).toHaveCount(0);
}

test("an image goes from upload to a downloaded 3MF by clicking", async ({ page, site }) => {
  test.setTimeout(240_000);
  await openApp(page, site);
  await page.getByRole("button", { name: "知道了" }).click();
  await expectNoErrors(page);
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
  await crop.getByRole("button", { name: "应用更改" }).click();
  await expect(crop).toBeHidden();
  await expect(page.getByRole("img", { name: "预览图片" })).toBeVisible();

  await expectNoErrors(page);
  await page.getByRole("button", { name: "选择 LUT 数据库…" }).click();
  const picker = page.getByRole("dialog", { name: "选择 LUT" });
  await picker.getByRole("button", { name: "个人" }).click();
  await picker.getByText("rybw4", { exact: true }).click();
  await picker.getByRole("button", { name: "确认" }).click();

  await page.getByRole("button", { name: "预览", exact: true }).click();
  await expect(page.getByRole("heading", { name: "分层预览" })).toBeVisible({ timeout: 60_000 });
  await expectNoErrors(page);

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
  await expectNoErrors(page);
});
