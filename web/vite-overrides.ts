// SPDX-License-Identifier: AGPL-3.0-only
// Replaces upstream source files with the modified copies in src/overrides, and makes small text changes in
// others, without editing upstream/.
import { join } from "node:path";
import type { Plugin } from "vite";
import { REPO_DIR } from "./vite-plugins";

/** upstream file (relative to upstream/frontend/src) → replacement (relative to web/src/overrides). */
export const OVERRIDES: Record<string, string> = {
  "credits/AboutDialog.tsx": "credits/AboutDialog.tsx",
  // The site has no problem reports and no resource feedback: these show nothing.
  "components/BugReportButton.tsx": "feedback/BugReportButton.tsx",
  "components/ErrorTicketPrompt.tsx": "feedback/ErrorTicketPrompt.tsx",
  // Has two exports: `IssueFeedback` and `IssueFeedbackDialog`.
  "components/IssueFeedback.tsx": "feedback/IssueFeedback.tsx",
  "components/ResourceFeedback.tsx": "feedback/ResourceFeedback.tsx",
  "components/ResourceReportHistory.tsx": "feedback/ResourceReportHistory.tsx",
};

/**
 * upstream file (relative to upstream/frontend/src) → exact text replacements. Each text must be found exactly once,
 * otherwise the build fails.
 */
export const PATCHES: Record<string, [from: string, to: string][]> = {
  "App.tsx": [[
    `              {t("app_header_title")}
            </h1>`,
    `              {t("app_header_title")}
              <button type="button" data-testid="header-about" onClick={() => openAbout()}
                className="ml-2 text-sm font-normal text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200">
                {t("lumina_web_header_about")}
              </button>
            </h1>`,
  ]],
  "i18n/translations.ts": [
    [`  app_header_title: {
    zh: "Lumina Studio 2",
    en: "Lumina Studio 2",
  },`, `  app_header_title: {
    zh: "Lumina Web",
    en: "Lumina Web",
  },
  lumina_web_header_about: { zh: "关于", en: "About" },`],
    // The menu has no "Report a problem" item.
    ["；右上角这个菜单里的“反馈问题”可以把问题发给开发者。", "。"],
    [" and link to the online docs, and Report a bug in this menu at the top right sends problems to the developers.",
      " and link to the online docs."],
    // Also the title of the About window.
    [`desktop_menu_about: { zh: "关于 Lumina Studio", en: "About Lumina Studio" }`,
      `desktop_menu_about: { zh: "关于 Lumina Web", en: "About Lumina Web" }`],
  ],
  "i18n/domains/settingsTools.ts": [
    [`zh: "欢迎使用 Lumina Studio"`, `zh: "欢迎使用 Lumina Web"`],
    [`en: "Welcome to Lumina Studio"`, `en: "Welcome to Lumina Web"`],
    ["Lumina Studio 可以把一张普通图片", "Lumina Web 可以把一张普通图片"],
    ["Lumina Studio turns an ordinary picture", "Lumina Web turns an ordinary picture"],
  ],
};

export const UPSTREAM_SRC = join(REPO_DIR, "upstream/frontend/src");

/** Apply the patches of one upstream file. Throws if a text is not found exactly once. */
export function applyPatches(file: string, code: string): string {
  for (const [from, to] of PATCHES[file] ?? []) {
    const count = code.split(from).length - 1;
    if (count !== 1) throw new Error(`upstream/frontend/src/${file} contains ${count} copies of the patched text:\n${from}`);
    code = code.replace(from, () => to);
  }
  return code;
}

export function overridesPlugin(): Plugin {
  const replaced = new Map(Object.entries(OVERRIDES).map(([from, to]) =>
    [join(UPSTREAM_SRC, from), join(REPO_DIR, "web/src/overrides", to)]));
  const patched = new Map(Object.keys(PATCHES).map((file) => [join(UPSTREAM_SRC, file), file]));
  return {
    name: "lumina-web-overrides",
    enforce: "pre",
    async resolveId(source, importer, options) {
      // Our own files import the original modules by alias; only the importers inside upstream are redirected.
      if (!importer || importer.startsWith(join(REPO_DIR, "web/src/overrides"))) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return (resolved && replaced.get(resolved.id.split("?")[0])) || null;
    },
    transform(code, id) {
      const file = patched.get(id.split("?")[0]);
      return file ? { code: applyPatches(file, code), map: null } : null;
    },
  };
}
