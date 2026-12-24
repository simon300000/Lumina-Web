// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from "vitest/config";

export default defineConfig({
  define: { __LUMINA_E2E__: "true", __STATIC_PATHS__: "null", __MACHINE_REGISTRY_FILES__: "null" },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    // The default of 5 seconds is too short for the larger comparisons on a busy computer.
    testTimeout: 30_000,
    // The page refreshes the public catalogs when it starts; tests must not (and may not) reach the network.
    env: { VITE_LUMINA_MATERIAL_SYNC_STARTUP_REFRESH: "0", VITE_LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S: "0" },
    globalSetup: ["test/network_guard_global.ts"],
  },
});
