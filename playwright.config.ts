// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Firefox needs a folder in the home directory. Use a separate one, so that tests never touch the user's data.
const firefoxHome = resolve(import.meta.dirname, "build/e2e-firefox-home");
mkdirSync(firefoxHome, { recursive: true });

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "test-results",
  globalSetup: "./tests/e2e/global-setup.ts",
  timeout: 60_000,
  workers: 3,
  reporter: "list",
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        launchOptions: {
          env: { ...process.env, HOME: firefoxHome, CFFIXED_USER_HOME: firefoxHome } as Record<string, string>,
        },
      },
    },
    { name: "webkit", use: devices["Desktop Safari"] },
  ],
});
