// SPDX-License-Identifier: AGPL-3.0-only
// Replaces upstream source files with the modified copies in src/overrides, without editing upstream/.
import { join } from "node:path";
import type { Plugin } from "vite";
import { REPO_DIR } from "./vite-plugins";

/** upstream file (relative to upstream/frontend/src) → replacement (relative to web/src/overrides). */
const OVERRIDES: Record<string, string> = {
  "credits/AboutDialog.tsx": "credits/AboutDialog.tsx",
};

export const UPSTREAM_SRC = join(REPO_DIR, "upstream/frontend/src");

export function overridesPlugin(): Plugin {
  const replaced = new Map(Object.entries(OVERRIDES).map(([from, to]) =>
    [join(UPSTREAM_SRC, from), join(REPO_DIR, "web/src/overrides", to)]));
  return {
    name: "lumina-web-overrides",
    enforce: "pre",
    async resolveId(source, importer, options) {
      // Our own files import the original modules by alias; only the importers inside upstream are redirected.
      if (!importer || importer.startsWith(join(REPO_DIR, "web/src/overrides"))) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return (resolved && replaced.get(resolved.id.split("?")[0])) || null;
    },
  };
}
