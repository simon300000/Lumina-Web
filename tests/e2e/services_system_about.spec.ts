// SPDX-License-Identifier: AGPL-3.0-only
// Header title and About window: original credit, source address and modification note (web/src/overrides/credits).
// The site has no problem reports: the menu has no item for them.
// The Credits page is never opened here: it would request the real credits service.
import { closeStartupDialogs, expect, openApp, test, type Page } from "./services_fixtures";

const ORIGINAL_URL = "https://github.com/lumina-layer-studio/Lumina-Layers";
const SOURCE_URL = "https://github.com/simon300000/lumina-web";

async function openAbout(page: Page, menuName: string) {
  await page.getByTestId("header-menu-button").click();
  await page.getByRole("menuitem", { name: menuName }).or(page.getByRole("button", { name: menuName })).first().click();
}

test("the header shows Lumina Web and About, and the menu has no problem report", async ({ page, site }) => {
  await openApp(page, site);
  await closeStartupDialogs(page);
  await expect(page).toHaveTitle("Lumina Web");
  const title = page.getByTestId("header-brand-title");
  await expect(title.getByRole("heading", { level: 1 })).toHaveText("Lumina Web关于");
  await page.getByTestId("header-menu-button").click();
  await expect(page.getByRole("menuitem", { name: "关于 Lumina Web" })
    .or(page.getByRole("button", { name: "关于 Lumina Web" })).first()).toBeVisible();
  await expect(page.getByTestId("bug-report-button")).toHaveCount(0);
  await expect(page.getByText("反馈问题")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await title.getByRole("button", { name: "关于" }).click();
  const dialog = page.getByRole("dialog", { name: "关于 Lumina Web" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

for (const [language, title, body] of [
  ["zh", "欢迎使用 Lumina Web", "Lumina Web 可以把一张普通图片"],
  ["en", "Welcome to Lumina Web", "Lumina Web turns an ordinary picture"],
] as const) {
  test(`the welcome window of the first visit names Lumina Web (${language})`, async ({ page, site }) => {
    await page.addInitScript((value) => {
      if (!localStorage.getItem("lumina-settings")) {
        localStorage.setItem("lumina-settings", JSON.stringify({ state: { language: value }, version: 1 }));
      }
    }, language);
    await openApp(page, site, { firstVisit: true });
    await closeStartupDialogs(page);
    const welcome = page.getByTestId("tutorial-welcome-dialog");
    await expect(welcome.getByRole("heading")).toHaveText(title);
    await expect(welcome.getByTestId("tutorial-welcome-body")).toContainText(body);
    await expect(welcome).not.toContainText("Lumina Studio");
  });
}

test("About window shows the credit, source and modification note (Chinese)", async ({ page, site }) => {
  await openApp(page, site);
  await closeStartupDialogs(page);

  await openAbout(page, "关于 Lumina Web");
  const dialog = page.getByRole("dialog", { name: "关于 Lumina Web" });
  await expect(dialog).toBeVisible();
  const notices = dialog.getByTestId("about-notices");
  const credit = notices.getByRole("link", { name: "Lumina-Layers (Lumina Studio)" });
  await expect(credit).toHaveAttribute("href", ORIGINAL_URL);
  await expect(credit).toHaveAttribute("target", "_blank");
  await expect(credit).toHaveAttribute("rel", "noreferrer");
  await expect(dialog.getByRole("link", { name: "GitHub", exact: true })).toHaveAttribute("href", ORIGINAL_URL);
  await expect(dialog.getByRole("link", { name: "官网" })).toHaveAttribute("href", "https://luminastudio.com.cn/");

  await expect(notices).toContainText(`当前版本源码: ${SOURCE_URL}`);
  await expect(notices.getByRole("link", { name: SOURCE_URL })).toHaveAttribute("href", SOURCE_URL);
  await expect(notices).not.toContainText("许可证");
  await expect(notices).toContainText("修改说明: 本版本是 Lumina-Layers 的修改版");
  await expect(notices).toContainText("在浏览器中本地运行");
  const hrefs = await dialog.locator("a").evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
  expect(hrefs.sort()).toEqual([ORIGINAL_URL, ORIGINAL_URL, "https://luminastudio.com.cn/", SOURCE_URL].sort());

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

test("About window shows the credit, source and modification note (English)", async ({ page, site }) => {
  // The language setting is read from the persisted settings at start-up.
  await page.addInitScript(() => {
    if (!localStorage.getItem("lumina-settings")) {
      localStorage.setItem("lumina-settings", JSON.stringify({ state: { language: "en" }, version: 1 }));
    }
  });
  await openApp(page, site);
  await closeStartupDialogs(page);

  await openAbout(page, "About Lumina Web");
  const english = page.getByRole("dialog", { name: "About Lumina Web" });
  await expect(english).toBeVisible();
  const englishNotices = english.getByTestId("about-notices");
  await expect(englishNotices).toContainText("Original project: Lumina-Layers (Lumina Studio)");
  await expect(englishNotices).toContainText(`Source of this version: ${SOURCE_URL}`);
  await expect(englishNotices).not.toContainText("License");
  await expect(englishNotices).toContainText("Modifications: This version is a modified version of Lumina-Layers");
  await expect(englishNotices).toContainText("runs locally in the browser");
  await expect(englishNotices.getByRole("link", { name: "Lumina-Layers (Lumina Studio)" })).toHaveAttribute("href", ORIGINAL_URL);
  await expect(english.getByRole("button", { name: "Credits" })).toBeEnabled();

  // The close button goes back to the workspace.
  await english.getByRole("button", { name: "Back to workspace" }).click();
  await expect(english).toBeHidden();
});
