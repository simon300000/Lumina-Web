// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for the feedback, community and system services. All browser tests share the fixtures.
import type { Worker } from "@playwright/test";
import { expect, type Page } from "./fixtures";

export * from "./fixtures";

/**
 * Close the dialogs that cover the page on a first visit. The app shows the announcement 600 ms after it
 * starts, and the welcome tutorial after the announcement was closed. Until then neither is on the page, so
 * wait for each of them to appear.
 */
export async function closeStartupDialogs(page: Page): Promise<void> {
  for (const dialog of [
    page.getByRole("dialog", { name: /^(版本更新|What's New)$/ }),
    page.getByTestId("tutorial-welcome-dialog"),
  ]) {
    // Not Escape: the dialog can be visible before it listens for keys.
    await dialog.getByRole("button", { name: /^(关闭|Close)/ }).click();
    await expect(dialog).toBeHidden();
  }
}

/** The Worker that runs the engine of this page. */
export async function engineOf(page: Page): Promise<Worker> {
  const find = () => page.workers().find((worker) => worker.url().includes("engine_worker"));
  await expect.poll(() => find() !== undefined).toBe(true);
  return find()!;
}
