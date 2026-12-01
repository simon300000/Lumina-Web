// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Only the self-test of `script_sandbox.ts`. It does not copy or start any script of this repository.
 *
 * NOT APPROVED FOR GENERAL USE YET: it only runs with LUMINA_SANDBOX_SELF_TEST=1. The result and the test
 * directory are kept in build/script-tests/. A pass only shows that these rules worked on this computer, in
 * this directory and in this run. It does not show that there is no way out of the sandbox.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ScriptSandbox } from "./script_sandbox";

test.runIf(process.env.LUMINA_SANDBOX_SELF_TEST === "1")("the sandbox passes its self-test", async () => {
  // The self-test does not use the revision, which is only for the replacement of git.
  const sandbox = new ScriptSandbox("0".repeat(40));
  console.log(`test directory: ${sandbox.base}`);
  await sandbox.selfTest();
  expect(JSON.parse(readFileSync(join(sandbox.base, "self-test.json"), "utf8"))).toMatchObject({
    passed: true, status: 0, signal: null, processStillRunning: false, connectionsBeforeOutsideCheck: 0,
    deniedFiles: ["file"], deniedFileUnchanged: true, reachableWithoutSandbox: true, serverClosed: true,
  });
}, 60_000);
