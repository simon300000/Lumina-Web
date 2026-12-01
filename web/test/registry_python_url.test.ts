// SPDX-License-Identifier: AGPL-3.0-only
// The URL rules are compared with CPython in registry_lut_sync.test.ts ("package URL"). These cases cover the
// parts that package URLs do not reach. Expected values are from CPython 3.12.16 and must be identical.
import { expect, test } from "vitest";
import { unquote, urljoin, urlparse } from "../src/core/python_url";

test.each([
  ["http://a/b/c/d;p?q", "g;x", "http://a/b/c/g;x"],
  ["http://a/b/c/d;p?q", "?y", "http://a/b/c/d;p?y"],
  ["http://a/b/c/d;p?q", "#s", "http://a/b/c/d;p?q#s"],
  ["http://a/b/c/d;p?q", ";x", "http://a/b/c/;x"],
  ["http://a/b/c/d;p?q", "../../../g", "http://a/g"],
  ["http://a/b/c/d;p?q", "../", "http://a/b/"],
  ["http://a/b/c/d;p?q", "g//h", "http://a/b/c/g/h"],
  ["http://a", "g", "http://a/g"],
  ["", "g", "g"],
  ["http://a/b", "", "http://a/b"],
])("urljoin(%j, %j)", (base, url, result) => {
  expect(urljoin(base, url)).toBe(result);
});

test("parses user information", () => {
  expect(urlparse("https://u:p@h/x;y?z#w")).toEqual({
    scheme: "https", netloc: "u:p@h", path: "/x", params: "y", query: "z", fragment: "w", username: "u", password: "p",
  });
  expect(urlparse("https://@h")).toMatchObject({ username: "", password: null });
  expect(urlparse("https://h")).toMatchObject({ username: null, password: null });
});

test("unquotes", () => {
  expect(unquote("%41%zz%4中%E4%B8%AD%")).toBe("A%zz%4中中%");
});
