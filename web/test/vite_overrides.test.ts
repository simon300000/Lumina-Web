// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PATCHES, UPSTREAM_SRC, applyPatches } from "../vite-overrides";

describe("text patches of upstream files", () => {
  it("find each text exactly once in the current upstream files", () => {
    for (const file of Object.keys(PATCHES)) {
      const code = readFileSync(join(UPSTREAM_SRC, file), "utf8");
      const patched = applyPatches(file, code);
      for (const [, to] of PATCHES[file]) expect(patched, file).toContain(to);
    }
  });
  it("fail when a text is missing", () => {
    expect(() => applyPatches("App.tsx", "")).toThrow(/0 copies/);
  });
});
