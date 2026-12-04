// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The .lum main flow in the original interface: choose an image and a LUT, "保存" the project, open it again with
 * "打开" after a reload, and preview with the LUT that the project carries.
 *
 * Saving freezes the LUT with /api/lut/project-source (core/projects/dependencies pack_lut_source); the preview of
 * the opened project sends it back as `project_lut`, which api/project_resources unpacks into session storage.
 *
 * The browser's file pickers cannot be driven by the test, so they are removed before the page loads; the original
 * then uses its fallback for browsers without them (a download and a file input), as in Firefox and Safari.
 * The project is saved before the first preview: exporting editor state (api/editor_project) is not in this module.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_DIR, expect, openApp, test, type Page } from "./fixtures";

async function dismissErrors(page: Page): Promise<void> {
  for (const button of await page.getByRole("button", { name: "暂不" }).all()) {
    await button.click().catch(() => undefined);
  }
}

test("a project is saved as .lum and opened again with its LUT", async ({ page, site }) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).showSaveFilePicker;
    delete (window as unknown as Record<string, unknown>).showOpenFilePicker;
    // In Firefox, Playwright's file chooser fires "cancel" on the input before "change" (seen in a probe: cancel
    // with no file, then change with one). The original resolves its picker with null on "cancel", so "打开"
    // would do nothing. A user who picks a file gets only "change", and this test never cancels a picker.
    const handler = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "oncancel")!;
    Object.defineProperty(HTMLElement.prototype, "oncancel", {
      configurable: true,
      get: handler.get,
      set(value) {
        if (!(this instanceof HTMLInputElement && this.type === "file")) handler.set!.call(this, value);
      },
    });
  });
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

  const download = page.waitForEvent("download", { timeout: 60_000 });
  await page.getByTestId("project-bar").getByRole("button", { name: "保存", exact: true }).click();
  const saved = await download;
  const path = join(test.info().outputDir, "project.lum");
  await saved.saveAs(path);
  const bytes = readFileSync(path);
  expect(saved.suggestedFilename()).toMatch(/\.lum$/);
  expect([...bytes.subarray(0, 2)]).toEqual([0x50, 0x4b]);
  expect(bytes.includes(Buffer.from("manifest.json"))).toBe(true);
  // The frozen LUT is a resource of the project.
  expect(bytes.includes(Buffer.from("resources/"))).toBe(true);

  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await dismissErrors(page);
  for (const name of ["知道了", "跳过"]) {
    const button = page.getByRole("button", { name, exact: true });
    if (await button.isVisible().catch(() => false)) await button.click();
  }
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("project-bar").getByRole("button", { name: "打开", exact: true }).click();
  await (await chooser).setFiles(path);
  await expect(page.getByRole("img", { name: "预览图片" })).toBeVisible({ timeout: 60_000 });

  await dismissErrors(page);
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await expect(page.getByRole("heading", { name: "分层预览" })).toBeVisible({ timeout: 60_000 });
});
