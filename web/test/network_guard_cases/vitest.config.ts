// SPDX-License-Identifier: AGPL-3.0-only
// The normal configuration, with the safety net below the guard. Used only by `network_guard.test.ts`.
import { defineConfig } from "vitest/config";
import base from "../../vitest.config";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["test/network_guard_cases/*.case.ts"],
    setupFiles: ["test/network_guard_cases/sentinel.ts", ...[base.test!.setupFiles!].flat()],
  },
});
