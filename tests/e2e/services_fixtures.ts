// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for the feedback, community and system services. All browser tests share the fixtures.
import type { Worker } from "@playwright/test";
import { expect, type Page } from "./fixtures";

export * from "./fixtures";

/**
 * Close the announcement that covers the page on a first visit. The app shows it 600 ms after it starts, so wait
 * for it to appear. `openApp` has already turned off the welcome tutorial that would follow.
 */
export async function closeStartupDialogs(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog", { name: /^(版本更新|What's New)$/ });
  // Not Escape: the dialog can be visible before it listens for keys.
  await dialog.getByRole("button", { name: /^(关闭|Close)/ }).click();
  await expect(dialog).toBeHidden();
}

/** The Worker that runs the engine of this page. */
export async function engineOf(page: Page): Promise<Worker> {
  const find = () => page.workers().find((worker) => worker.url().includes("engine_worker"));
  await expect.poll(() => find() !== undefined).toBe(true);
  return find()!;
}
