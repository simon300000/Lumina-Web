// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { E2E_DIST, REPO_DIR } from "./fixtures";

export default function buildTestSite(): void {
  execFileSync("pnpm", ["build"], {
    cwd: join(REPO_DIR, "web"),
    env: { ...process.env, LUMINA_E2E: "1", LUMINA_OUT_DIR: E2E_DIST },
    stdio: ["ignore", "ignore", "inherit"],
  });
}
