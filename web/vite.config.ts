// SPDX-License-Identifier: AGPL-3.0-only
// Run with `upstream/frontend` as the working directory (see package.json): the upstream config reads
// its package.json from there and Tailwind scans that directory for class names.
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import upstream from "../upstream/frontend/vite.config";
import { licenseCollectorPlugin } from "./licenses-plugin";
import { REPO_DIR, computeEntryPlugin, entryPlugin, sitePlugin } from "./vite-plugins";
import { overridesPlugin } from "./vite-overrides";

export default defineConfig({
  ...upstream,
  root: join(REPO_DIR, "upstream/frontend"),
  plugins: [entryPlugin(), computeEntryPlugin(), overridesPlugin(), ...(upstream.plugins as Plugin[]),
    licenseCollectorPlugin(), sitePlugin()],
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
    plugins: () => [computeEntryPlugin(), licenseCollectorPlugin()],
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
    outDir: process.env.LUMINA_OUT_DIR ?? join(REPO_DIR, "dist"),
    emptyOutDir: true,
    target: "es2022",
  },
});
