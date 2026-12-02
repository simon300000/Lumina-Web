// SPDX-License-Identifier: AGPL-3.0-only
// Started by `network_guard.test.ts` with its own Vitest. Makes one external request at the given moment and
// ignores the error, so only the guard can make the run fail. The address is reserved and never resolves.
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

const stage = process.env.LUMINA_GUARD_STAGE;
function at(name: string): void {
  if (stage === name) void fetch("http://guard.invalid/").catch(() => undefined);
}

at("load");
beforeAll(() => at("beforeAll"));
afterEach(() => at("afterEach"));
afterAll(() => {
  at("afterAll");
  if (stage === "after the last hook") setImmediate(() => at(stage));
});

it("makes a request", () => {
  at("test");
  expect(1).toBe(1);
});
it("does nothing", () => {
  expect(1).toBe(1);
});
