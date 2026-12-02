// SPDX-License-Identifier: AGPL-3.0-only
// Runs in the main process of Vitest. Makes the run fail if any test process tried to use the network
// (see `network_guard.ts`), also outside of tests and after the last one.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LOG_VARIABLE } from "./network_guard_log";

export default function setup(): void {
  const directory = fileURLToPath(new URL("../../build/network-guard/", import.meta.url));
  mkdirSync(directory, { recursive: true });
  // The test processes inherit this variable. The file is only created by the first refusal.
  const log = `${directory}${process.pid}-${crypto.randomUUID()}.jsonl`;
  process.env[LOG_VARIABLE] = log;
  // Vitest stops its test processes before this process exits, so nothing can be added later.
  process.on("exit", () => {
    if (!existsSync(log)) return;
    process.exitCode = 1;
    console.error(`Refused external requests (${log}):\n${readFileSync(log, "utf8")}`);
  });
}
