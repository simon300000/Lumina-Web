// SPDX-License-Identifier: AGPL-3.0-only
// Small builds in memory. The entry must not run modules of the interface before the axios adapter is installed.
import { join } from "node:path";
import { build, type Plugin, type Rollup } from "vite";
import { describe, expect, it } from "vitest";
import { REPO_DIR, WEB_DIR, entryChunksPlugin } from "../vite-plugins";

const ENTRY = join(WEB_DIR, "src/shell/test_entry.ts");
const SHARED = join(WEB_DIR, "src/shell/test_shared.ts");
const CLIENT = join(REPO_DIR, "upstream/frontend/src/api/test_client.ts");
const OVERRIDE = join(WEB_DIR, "src/overrides/test_override.ts");

async function buildEntry(code: string, manualChunks?: Rollup.ManualChunksOption): Promise<string[]> {
  const modules = new Map([
    [ENTRY, code],
    [SHARED, "export const shared = globalThis.shared;"],
    [CLIENT, `import { shared } from ${JSON.stringify(SHARED)}; globalThis.client = shared;`],
    [OVERRIDE, "globalThis.override = 1;"],
  ]);
  const files: Plugin = {
    name: "test-files",
    enforce: "pre",
    resolveId: (source) => (modules.has(source) ? source : null),
    load: (id) => modules.get(id) ?? null,
  };
  const result = (await build({
    configFile: false,
    logLevel: "silent",
    root: WEB_DIR,
    publicDir: false,
    plugins: [files, entryChunksPlugin()],
    build: { write: false, target: "es2022", rollupOptions: { input: ENTRY, output: { manualChunks } } },
  })) as Rollup.RollupOutput;
  return result.output.map((file) => file.fileName);
}

const LAZY = `import { shared } from ${JSON.stringify(SHARED)}; console.log(shared); import(${JSON.stringify(CLIENT)});`;

describe("entryChunksPlugin", () => {
  it("accepts an interface that is only loaded dynamically", async () => {
    expect((await buildEntry(LAZY)).length).toBeGreaterThan(1);
  });

  it.each([["upstream", CLIENT], ["our replacements", OVERRIDE]])("rejects a static import of %s", async (_name, id) => {
    await expect(buildEntry(`import ${JSON.stringify(id)};`)).rejects.toThrow("before the axios adapter is installed");
  });

  it("rejects a chunk that has both upstream code and code of the entry", async () => {
    await expect(buildEntry(LAZY, (id) => (id === SHARED || id === CLIENT ? "dialog-shared" : undefined)))
      .rejects.toThrow("test_client.ts");
  });
});
