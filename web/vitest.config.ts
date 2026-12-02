// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from "vitest/config";

export default defineConfig({
  define: { __LUMINA_E2E__: "true", __STATIC_PATHS__: "null", __MACHINE_REGISTRY_FILES__: "null" },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    globalSetup: ["test/network_guard_global.ts"],
  },
});
