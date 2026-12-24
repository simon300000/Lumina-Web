// SPDX-License-Identifier: AGPL-3.0-only
// The Creative Workshop is paused: its page says that the modules cannot be read, and the "测量记录" tab of the
// filament library shows four empty lists. Neither shows an error dialog or an empty page.
import { closeStartupDialogs, expect, openApp, test } from "./services_fixtures";

test("the Workshop page and the measurement records open without error dialogs", async ({ page, site }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await openApp(page, site);
  await closeStartupDialogs(page);

  await page.getByRole("button", { name: "耗材管理" }).click();
  await page.getByRole("tab", { name: "测量记录" }).click();
  await expect(page.getByRole("heading", { name: "黑白背板快照" })).toBeVisible();
  await expect(page.getByText("暂无记录")).toHaveCount(4);
  await expect(page.getByText("无法读取本地记录")).toHaveCount(0);

  await page.getByRole("button", { name: "创意工坊" }).click();
  await expect(page.getByText("尚未安装任何创意工坊模块。")).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
