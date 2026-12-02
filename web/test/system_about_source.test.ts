// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { parseSourceUrl } from "../src/overrides/credits/sourceUrl";

describe("About window source address", () => {
  it("accepts http and https addresses", () => {
    expect(parseSourceUrl("https://example.com/src/")).toBe("https://example.com/src/");
    expect(parseSourceUrl("  http://127.0.0.1:8080/x  ")).toBe("http://127.0.0.1:8080/x");
  });
  it("rejects missing and unsafe values", () => {
    for (const value of [undefined, null, 5, "", "   ", "not a url", "javascript:alert(1)", "data:text/html,x",
      "ftp://example.com/x", "file:///etc/passwd", "//example.com/x", "example.com/x"]) {
      expect(parseSourceUrl(value), String(value)).toBeNull();
    }
  });
});
