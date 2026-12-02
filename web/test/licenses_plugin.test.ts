// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The license page fails the build when a text is missing, and escapes what it shows. The real page is checked by
 * the build and `tests/e2e/licenses.spec.ts`. These inputs are small packages of the test itself; real
 * dependencies are never changed. They are written below `build/` and kept there.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Rollup } from "vite";
import { beforeEach, describe, expect, it } from "vitest";
import { buildLicensePage, licenseCollectorPlugin, resetLicenseCollection } from "../licenses-plugin";
import type { LicenseGroup } from "../licenses-list";
import { REPO_DIR } from "../vite-plugins";

const GROUP: LicenseGroup = { title: "Test", appliesTo: "test", files: ["LICENSE"] };

function fakePackage(files: Record<string, string>): string {
  mkdirSync(join(REPO_DIR, "build"), { recursive: true });
  const dir = join(mkdtempSync(join(REPO_DIR, "build/license-test-")), "node_modules/fake");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

/** Run the collector on a bundle that contains `file`. */
function collect(file: string): void {
  const plugin = licenseCollectorPlugin();
  const bundle = {
    "assets/a.js": { type: "chunk", fileName: "assets/a.js", modules: { [file]: { renderedLength: 10 } } },
  } as unknown as Rollup.OutputBundle;
  (plugin.generateBundle as (this: unknown, options: unknown, bundle: Rollup.OutputBundle) => void)
    .call({ error: (message: string) => { throw new Error(message); } }, {}, bundle);
}

describe("license page", () => {
  beforeEach(() => resetLicenseCollection());

  it("fails when a fixed file is missing", () => {
    expect(() => buildLicensePage(false, [{ ...GROUP, files: ["LICENSE", "web/licenses/none.txt"] }]))
      .toThrow(/License texts are missing:\n {2}web\/licenses\/none\.txt/);
  });

  it("fails when a bundled npm package has no license text", () => {
    const dir = fakePackage({ "package.json": '{"name":"fake","version":"1.0.0","license":"MIT"}', "index.js": "" });
    collect(join(dir, "index.js"));
    expect(() => buildLicensePage(true, [GROUP])).toThrow(/npm package fake@1\.0\.0/);
  });

  it("ignores packages whose code is not in the output", () => {
    const dir = fakePackage({ "package.json": '{"name":"fake","version":"1.0.0"}', "index.js": "" });
    const plugin = licenseCollectorPlugin();
    const bundle = {
      "a.js": { type: "chunk", fileName: "a.js", modules: { [join(dir, "index.js")]: { renderedLength: 0 } } },
    } as unknown as Rollup.OutputBundle;
    (plugin.generateBundle as (this: unknown, options: unknown, bundle: Rollup.OutputBundle) => void)
      .call({}, {}, bundle);
    expect(buildLicensePage(true, [GROUP]).files.get("index.html")!.toString()).not.toContain("fake@");
  });

  it("publishes the texts with safe names, escapes the page and keeps every notice", () => {
    const dir = fakePackage({
      "package.json": '{"name":"fake","version":"1.0.0","license":"<b>MIT</b>"}',
      "LICENSE": "MIT text",
      "index.js": "/*! vendored v1 | Copyright <A> */\n/*! vendored v2 | Copyright B */\nexport {};",
    });
    collect(join(dir, "index.js"));
    const { files } = buildLicensePage(true, [GROUP]);
    const html = files.get("index.html")!.toString();
    expect(html).toContain("&lt;b&gt;MIT&lt;/b&gt;");
    expect(html).not.toContain("<b>MIT");
    expect(html).toContain("Copyright &lt;A&gt;");
    expect(html).toContain("Copyright B");
    expect(html).toContain('href="files/npm/fake_1.0.0/LICENSE.txt"');
    expect(files.get("files/npm/fake_1.0.0/LICENSE.txt")!.toString()).toBe("MIT text");
    expect(html).toContain('href="files/repo/LICENSE.txt"');
    for (const name of files.keys()) expect(name).toMatch(/^[A-Za-z0-9._/-]+$/);
    expect(html).toContain("Open: The address of the corresponding source code");
  });
});
