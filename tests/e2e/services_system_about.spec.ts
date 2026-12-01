// SPDX-License-Identifier: AGPL-3.0-only
// About window: original credit, source address, license and modification note (web/src/overrides/credits).
// The Credits page is never opened here: it would request the real credits service.
import { expect, openApp, test, type Page } from "./services_fixtures";

const ORIGINAL_URL = "https://github.com/lumina-layer-studio/Lumina-Layers";

async function openAbout(page: Page, menuName: string) {
  await page.getByTestId("header-menu-button").click();
  await page.getByRole("menuitem", { name: menuName }).or(page.getByRole("button", { name: menuName })).first().click();
}


/** The welcome tutorial and the announcement cover the page on a first visit; close both with Escape. */
async function closeStartupDialogs(page: Page) {
  const startup = page.locator('[aria-labelledby="tutorial-welcome-title"], [aria-label="版本更新"], [aria-label="What\'s New"]');
  for (let i = 0; i < 2; i += 1) {
    await startup.first().waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(startup).toHaveCount(1 - i, { timeout: 5_000 }).catch(() => undefined);
  }
  await expect(startup).toHaveCount(0);
}

test("About window shows the credit, license and modification note (Chinese)", async ({ page, site }) => {
  await openApp(page, site);
  await closeStartupDialogs(page);

  await openAbout(page, "关于 Lumina Studio");
  const dialog = page.getByRole("dialog", { name: "关于 Lumina Studio" });
  await expect(dialog).toBeVisible();
  const notices = dialog.getByTestId("about-notices");
  const credit = notices.getByRole("link", { name: "Lumina-Layers (Lumina Studio)" });
  await expect(credit).toHaveAttribute("href", ORIGINAL_URL);
  await expect(credit).toHaveAttribute("target", "_blank");
  await expect(credit).toHaveAttribute("rel", "noreferrer");
  await expect(dialog.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", ORIGINAL_URL);
  await expect(dialog.getByRole("link", { name: "官网" })).toHaveAttribute("href", "https://luminastudio.com.cn/");

  // No source address was configured for this build: say so, and do not link anywhere.
  await expect(notices).toContainText("当前版本源码: 尚未提供");
  await expect(dialog.getByTestId("about-source-missing")).toHaveText("尚未提供");
  await expect(notices).toContainText("许可证: AGPL-3.0-only");
  await expect(notices).toContainText("修改说明: 本版本是 Lumina-Layers 的修改版");
  await expect(notices).toContainText("在浏览器中本地运行");
  const hrefs = await dialog.locator("a").evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
  expect(hrefs.sort()).toEqual([ORIGINAL_URL, ORIGINAL_URL, "https://luminastudio.com.cn/"].sort());

  // No horizontal scrolling on a phone-width screen.
  await page.setViewportSize({ width: 360, height: 700 });
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 720 });

  // Credits stays available (opening it would contact the real credits service, so it is not clicked).
  const credits = dialog.getByRole("button", { name: "致谢" });
  await expect(credits).toBeVisible();
  await expect(credits).toBeEnabled();

  // Escape closes the dialog, like upstream.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("About window shows the credit, license and modification note (English)", async ({ page, site }) => {
  // The language setting is read from the persisted settings at start-up.
  await page.addInitScript(() => {
    if (!localStorage.getItem("lumina-settings")) {
      localStorage.setItem("lumina-settings", JSON.stringify({ state: { language: "en" }, version: 1 }));
    }
  });
  await openApp(page, site);
  await closeStartupDialogs(page);

  await openAbout(page, "About Lumina Studio");
  const english = page.getByRole("dialog", { name: "About Lumina Studio" });
  await expect(english).toBeVisible();
  const englishNotices = english.getByTestId("about-notices");
  await expect(englishNotices).toContainText("Original project: Lumina-Layers (Lumina Studio)");
  await expect(englishNotices).toContainText("Source of this version: Not yet provided");
  await expect(englishNotices).toContainText("License: AGPL-3.0-only");
  await expect(englishNotices).toContainText("Modifications: This version is a modified version of Lumina-Layers");
  await expect(englishNotices).toContainText("runs locally in the browser");
  await expect(englishNotices.getByRole("link", { name: "Lumina-Layers (Lumina Studio)" })).toHaveAttribute("href", ORIGINAL_URL);
  await expect(english.getByRole("button", { name: "Credits" })).toBeEnabled();

  // The close button goes back to the workspace.
  await english.getByRole("button", { name: "Back to workspace" }).click();
  await expect(english).toBeHidden();
});
