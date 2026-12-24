// SPDX-License-Identifier: AGPL-3.0-only
import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// tools/e2e.sh gives this process and all browsers their own folders. Never run with the user's folders.
const e2eDir = resolve(import.meta.dirname, "build/e2e");
for (const name of ["HOME", "CFFIXED_USER_HOME", "TMPDIR"]) {
  if (!process.env[name]?.startsWith(`${e2eDir}/`)) throw new Error(`${name} is not in ${e2eDir}. Use \`pnpm test:e2e\`.`);
}

/**
 * On a Mac, headless Chromium draws page tiles on the CPU by default. It draws tiles outside the view on a thread
 * with background priority, and a reload waits for that thread before the page can continue. On a busy machine the
 * thread may not run for minutes, so the page looks stuck. With GPU raster, Chromium does not use that thread.
 */
const chromiumArgs = process.platform === "darwin"
  ? ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"]
  : [];

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "test-results",
  globalSetup: "./tests/e2e/global-setup.ts",
  timeout: 60_000,
  workers: 3,
  reporter: "list",
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], launchOptions: { args: chromiumArgs } } },
    { name: "firefox", use: devices["Desktop Firefox"] },
    { name: "webkit", use: devices["Desktop Safari"] },
  ],
});
