// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OVERRIDES, PATCHES, UPSTREAM_SRC, applyPatches } from "../vite-overrides";
import { REPO_DIR } from "../vite-plugins";

describe("replaced upstream files", () => {
  // Without the upstream file, the replacement would not be used and the original controls would appear again.
  it.each(Object.entries(OVERRIDES))("%s exists and has a replacement", (from, to) => {
    expect(existsSync(join(UPSTREAM_SRC, from))).toBe(true);
    expect(existsSync(join(REPO_DIR, "web/src/overrides", to))).toBe(true);
  });
});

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
