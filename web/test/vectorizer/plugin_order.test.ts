// SPDX-License-Identifier: AGPL-3.0-only
// The order in which the original vectorizer worker tries Pillow plugins for files opened by path. The rules, and
// what had been seen before they were written, are in tools/oracle/gen_vectorizer_open_order.py (08711718).
// This checks them against the recorded calls. It does not run the Web version: openImageAsync() does
// not have this order yet. It is for the owner of web/src/lib/pillow_open.ts. Only new processes were
// recorded, not later tasks in one child (the default outside macOS).

import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

type Call = [plugin: string, step: "accept" | "open", result: boolean | string];
interface State { plugins: string[]; pillow_heif: boolean }
interface FileResult {
  content: "TIFF" | "WEBP" | "JPEG" | "PNG";
  extension: string;
  at_start: State;
  with_worker_module: State;
  opened_by: string | null;
  calls: Call[];
  after: State;
  without_accept: string[];
}
const { pillow, files } = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/vectorizer-open/plugin-order.json", import.meta.url), "utf8",
)) as { pillow: string; files: Record<string, FileResult> };

// Image._EXTENSION_PLUGIN for the recorded extensions (the others have no plugin), and the formats it registers
const BY_EXTENSION: Record<string, string[]> = {
  ".tif": ["TIFF"], ".tiff": ["TIFF"], ".webp": ["WEBP"], ".png": ["PNG"], ".gif": ["GIF"],
  ".jpg": ["JPEG"], ".jpeg": ["JPEG"], ".jfif": ["JPEG"], ".bmp": ["BMP", "DIB"],
};
const PREINIT = ["BMP", "DIB", "GIF", "JPEG", "PPM", "PNG"];

test("there are 40 files from Pillow 13.0.0: 4 contents with 10 extensions", () => {
  expect(pillow).toBe("13.0.0");
  const names = Object.values(files).map((file) => `${file.content}${file.extension}`);
  expect(names).toHaveLength(40);
  expect(new Set(names).size).toBe(40);
});

// All formats in the order of init(), from a file that needed every step
const ALL = files["webp.tmp"].after.plugins;

test.each(Object.entries(files))("%s follows the rules", (_name, file) => {
  expect(file.at_start).toEqual({ plugins: [], pillow_heif: false });
  expect(file.with_worker_module).toEqual({ plugins: [], pillow_heif: false });
  expect(file.after.pillow_heif).toBe(false);
  expect(file.after.plugins).not.toContain("HEIF");

  if (file.content === "PNG") {
    expect([file.opened_by, file.calls, file.after.plugins]).toEqual([null, [], []]);
    return;
  }
  expect(file.opened_by).toBe(file.content);

  // The steps of open(): each adds its new plugins after the registered ones.
  const registered: string[] = [];
  for (const formats of [BY_EXTENSION[file.extension] ?? PREINIT, PREINIT, ALL]) {
    if (registered.includes(file.content)) break;
    registered.push(...formats.filter((format) => !registered.includes(format)));
  }
  expect(file.after.plugins).toEqual(registered);
  expect(file.without_accept.every((format) => ["IM", "IMT", "IPTC", "PCD", "SPIDER", "TGA"].includes(format))).toBe(true);

  const tried = registered.slice(0, registered.indexOf(file.content) + 1);
  const calls: Call[] = tried.flatMap((format): Call[] => {
    if (format === file.content) return [[format, "accept", true], [format, "open", format]];
    return file.without_accept.includes(format) ? [[format, "open", "SyntaxError"]] : [[format, "accept", false]];
  });
  expect(file.calls).toEqual(calls);
});
