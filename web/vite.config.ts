// SPDX-License-Identifier: AGPL-3.0-only
// Run with `upstream/frontend` as the working directory (see package.json): the upstream config reads
// its package.json from there and Tailwind scans that directory for class names.
import { join } from "node:path";
import { defineConfig, type Plugin, type Rollup } from "vite";
import upstream from "../upstream/frontend/vite.config";
import { REPO_DIR, computeEntryPlugin, entryChunksPlugin, entryPlugin, sitePlugin } from "./vite-plugins";
import { overridesPlugin } from "./vite-overrides";

const upstreamOutput = upstream.build!.rollupOptions!.output as Rollup.OutputOptions;
const upstreamChunks = upstreamOutput.manualChunks as Rollup.GetManualChunk;

/**
 * The chunks of upstream, except that axios and Vite's preload function are not in the same chunk as upstream code.
 * Our entry imports both, and would otherwise run `api/client.ts` before `bootstrap.ts` installs the axios adapter.
 */
const manualChunks: Rollup.GetManualChunk = (id, meta) => {
  if (id.includes("vite/preload-helper")) return "vite-preload";
  if (id.includes("/node_modules/axios/")) return "vendor-axios";
  return upstreamChunks(id, meta);
};

export default defineConfig({
  ...upstream,
  root: join(REPO_DIR, "upstream/frontend"),
  plugins: [entryPlugin(), computeEntryPlugin(), overridesPlugin(), entryChunksPlugin(), ...(upstream.plugins as Plugin[]),
    sitePlugin()],
  define: {
    ...upstream.define,
    __LUMINA_E2E__: JSON.stringify(process.env.LUMINA_E2E === "1"),
  },
  resolve: {
    alias: {
      "@upstream/main": join(REPO_DIR, "upstream/frontend/src/main.tsx"),
      "@upstream-src": join(REPO_DIR, "upstream/frontend/src"),
      "@upstream-package": join(REPO_DIR, "upstream/frontend/package.json"),
    },
    // Our code must use the same copies as the upstream interface.
    dedupe: ["axios", "react", "react-dom", "three", "zustand"],
  },
  worker: {
    format: "es",
    plugins: () => [computeEntryPlugin()],
    // Do not move tiny shared modules into the entry of the compute Workers.
    rollupOptions: { output: { experimentalMinChunkSize: 0 } },
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.PORT ?? 4174),
    strictPort: true,
    watch: { ignored: ["**/__tests__/**", "**/*.test.*"] },
    fs: { allow: [REPO_DIR] },
  },
  build: {
    ...upstream.build,
    // Upstream's desktop packager copies the public files (fonts) itself.
    copyPublicDir: true,
    rollupOptions: { ...upstream.build!.rollupOptions, output: { ...upstreamOutput, manualChunks } },
    outDir: process.env.LUMINA_OUT_DIR ?? join(REPO_DIR, "dist"),
    emptyOutDir: true,
    target: "es2022",
  },
});
