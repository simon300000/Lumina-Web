// SPDX-License-Identifier: AGPL-3.0-only
// The beginner tutorial on a first visit, as in upstream: it follows the announcement, has no button to skip or
// close it, and five quick Escape presses leave it for good. All other tests start with a completed tutorial.
import { closeStartupDialogs, expect, openApp, test } from "./services_fixtures";

test("the tutorial of the first visit cannot be skipped, except with Escape five times", async ({ page, site }) => {
  await openApp(page, site, { firstVisit: true });
  await closeStartupDialogs(page);
  const welcome = page.getByTestId("tutorial-welcome-dialog");
  await expect(welcome.getByRole("button")).toHaveText(["开始引导"]);
  await page.keyboard.press("Escape");
  await expect(welcome).toBeVisible();
  // The presses must follow each other within 1.2 s, so try again if this machine was too slow.
  await expect(async () => {
    for (let count = 0; count < 5; count += 1) {
      if (await welcome.isVisible()) await page.keyboard.press("Escape");
    }
    await expect(welcome).toBeHidden({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });

  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await closeStartupDialogs(page);
  // The tutorial would open directly after the announcement.
  await page.waitForTimeout(1500);
  await expect(welcome).toHaveCount(0);
});
