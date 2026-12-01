// SPDX-License-Identifier: AGPL-3.0-only
// Small builds in memory. Only dependencies.ts may use the entry of the compute Workers, and only its URL.
import { join } from "node:path";
import { build, createServer, type Plugin, type Rollup } from "vite";
import { describe, expect, it } from "vitest";
import { COMPUTE_ENTRY, REPO_DIR, WEB_DIR, computeEntryPlugin } from "../vite-plugins";

/** Build one module with the given id and code. */
async function buildModule(id: string, code: string): Promise<string[]> {
  const input: Plugin = {
    name: "test-input",
    resolveId: (source) => (source === "test-input" ? id : null),
    load: (loaded) => (loaded === id ? code : null),
  };
  const result = (await build({
    configFile: false,
    logLevel: "silent",
    root: WEB_DIR,
    publicDir: false,
    plugins: [input, computeEntryPlugin()],
    worker: { format: "es", plugins: () => [computeEntryPlugin()] },
    build: { write: false, target: "es2022", rollupOptions: { input: "test-input" } },
  })) as Rollup.RollupOutput;
  return result.output.map((file) => file.fileName);
}

const OTHER = join(WEB_DIR, "src/engine/other_module.ts");

describe("computeEntryPlugin", () => {
  it.each([
    ["a static import", OTHER, 'import "./compute_entry";'],
    ["a static import with the extension", OTHER, 'import "./compute_entry.ts";'],
    ["an absolute import", OTHER, `import ${JSON.stringify(COMPUTE_ENTRY)};`],
    ["a dynamic import", OTHER, 'export const load = () => import("./compute_entry");'],
    ["a re-export", OTHER, 'export * from "./compute_entry";'],
    ["its URL in another file", OTHER, 'import url from "./compute_entry?worker&url"; console.log(url);'],
    ["a direct import in dependencies.ts", join(WEB_DIR, "src/api/dependencies.ts"), 'import "../engine/compute_entry";'],
    ["a Worker class in dependencies.ts", join(WEB_DIR, "src/api/dependencies.ts"),
      'import Entry from "../engine/compute_entry?worker"; console.log(Entry);'],
  ])("rejects %s", async (_name, id, code) => {
    await expect(buildModule(id, code)).rejects.toThrow("must not import compute_entry.ts");
  });

  it("accepts ordinary static and dynamic imports, and other text with this name", async () => {
    const code = 'import { ValueError } from "./errors"; globalThis.load = () => import("./session_lock");' +
      ' console.log(ValueError, "./compute_entry.ts");';
    expect((await buildModule(OTHER, code)).length).toBeGreaterThan(1);
  });

  it("uses the same rules in the development server, but lets the browser start the Worker", async () => {
    const server = await createServer({
      configFile: false,
      logLevel: "silent",
      root: WEB_DIR,
      cacheDir: join(REPO_DIR, "build/vite-test"),
      optimizeDeps: { noDiscovery: true },
      plugins: [computeEntryPlugin()],
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    });
    try {
      const resolve = (source: string, importer: string) => server.pluginContainer.resolveId(source, importer);
      const page = join(WEB_DIR, "index.html");
      const dependencies = join(WEB_DIR, "src/api/dependencies.ts");
      const request = `${COMPUTE_ENTRY}?worker_file&type=module`;
      for (const [source, importer] of [
        ["./compute_entry", OTHER],
        ["./compute_entry?worker&url", OTHER],
        ["./compute_entry?worker_file&type=module", OTHER],
        ["../engine/compute_entry", dependencies],
        [COMPUTE_ENTRY, page],
      ]) {
        await expect(resolve(source, importer), source).rejects.toThrow("must not import compute_entry.ts");
      }
      expect((await resolve(request, page))?.id).toBe(request);
      expect((await resolve(`${request}&instance=1`, page))?.id).toBe(`${request}&instance=1`);
      expect((await resolve("../engine/compute_entry?worker&url", dependencies))?.id).toBe(`${COMPUTE_ENTRY}?worker&url`);
    } finally {
      await server.close();
    }
  });
});
