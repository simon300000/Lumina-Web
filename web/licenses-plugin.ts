// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The license page: `/licenses/index.html` with the license texts in `/licenses/files/`.
 *
 * It lists the fixed texts of `licenses-list.ts` and every npm package whose code is in the published files: the
 * page, all Workers, the service worker and the CSS. The build fails if a text is missing. It never uses the
 * network. A package without a license file needs one in `web/licenses/npm/<name with __ for />@<version>/`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import type { Plugin } from "vite";
import { LICENSE_GROUPS, type LicenseGroup, RELEASE_ITEMS } from "./licenses-list";

const WEB_DIR = dirname(new URL(import.meta.url).pathname);
const REPO_DIR = join(WEB_DIR, "..");
const NPM_OVERRIDES = join(WEB_DIR, "licenses/npm");
const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright|authors)([.\-_].*)?$/i;
/** Comments that keep a copyright or license in a source file. */
const LEGAL_COMMENT = /\/\*[!*][\s\S]*?\*\//g;
const LEGAL_WORDS = /@license|@preserve|copyright|\(c\)|licen[cs]ed/i;

interface Package {
  name: string;
  version: string;
  license: string;
  dir: string;
  /** Published files that contain its code. */
  outputs: Set<string>;
  /** Source files of the package that are in the output. */
  sources: Set<string>;
}

/** All npm packages of one build, collected from the page, its Workers and the service worker. */
const packages = new Map<string, Package>();

export function resetLicenseCollection(): void {
  packages.clear();
}

function packageOf(file: string): Package | null {
  if (!file.includes(`${sep}node_modules${sep}`)) return null;
  for (let dir = dirname(file); dir.includes(`${sep}node_modules${sep}`); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const json = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string; license?: unknown };
    // Some packages have package.json files without a name in subfolders, for example to set the module type.
    if (!json.name || !json.version) continue;
    const key = `${json.name}@${json.version}`;
    let item = packages.get(key);
    if (!item) {
      const license = typeof json.license === "string" ? json.license : JSON.stringify(json.license ?? null);
      item = { name: json.name, version: json.version, license, dir, outputs: new Set(), sources: new Set() };
      packages.set(key, item);
    }
    return item;
  }
  return null;
}

/** Collect the npm packages of a build. Add it to the page, Worker and service worker builds. */
export function licenseCollectorPlugin(prefix = ""): Plugin {
  return {
    name: "lumina-web-license-collector",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk") {
          for (const [id, module] of Object.entries(output.modules)) {
            const file = id.split("?")[0].replace(/^\0/, "");
            const item = module.renderedLength > 0 || file.endsWith(".css") ? packageOf(file) : null;
            if (!item) continue;
            item.outputs.add(prefix + output.fileName);
            item.sources.add(file);
          }
        } else if (output.fileName.endsWith(".css")) {
          // CSS from packages, such as Tailwind, keeps a banner like `/*! tailwindcss v4.1.0 | MIT License */`.
          const css = typeof output.source === "string" ? output.source : Buffer.from(output.source).toString();
          for (const [, name] of css.matchAll(/\/\*!\s*(@?[\w./-]+) v\d[^\s|]*/g)) {
            let manifest: string;
            try {
              manifest = createRequire(join(REPO_DIR, "upstream/frontend/package.json")).resolve(`${name}/package.json`);
            } catch {
              this.error(`${output.fileName} has the banner of ${name}, which cannot be found.`);
            }
            const item = packageOf(manifest);
            if (item) item.outputs.add(prefix + output.fileName);
          }
        }
      }
    },
  };
}

function listFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** A file name that is safe on every system and in a URL. Text files get `.txt`, so browsers show them. */
function safeName(path: string): string {
  const name = path.split("/").map((part) => part.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_")).join("/");
  return /\.(txt|pdf)$/i.test(name) ? name : `${name}.txt`;
}

export interface LicensePage {
  /** Published path below `licenses/` (`index.html` or `files/...`) → content. */
  files: Map<string, Buffer>;
}

/**
 * Build the page. `npm` is false on the development server, which does not know the bundles: it shows the fixed
 * texts only. Throws if a text is missing.
 */
export function buildLicensePage(npm: boolean, groups: LicenseGroup[] = LICENSE_GROUPS): LicensePage {
  const files = new Map<string, Buffer>();
  const missing: string[] = [];
  const add = (name: string, source: string) => {
    const published = `files/${name}`;
    if (files.has(published) && !files.get(published)!.equals(readFileSync(source))) {
      throw new Error(`Two license files are published as ${published}`);
    }
    files.set(published, readFileSync(source));
    return published;
  };
  const link = (href: string, label: string) => `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;

  let html = "";
  html += "<h2>Before a public release</h2><ul>";
  for (const item of RELEASE_ITEMS) html += `<li>Open: ${escapeHtml(item)}</li>`;
  for (const group of groups.filter((item) => item.unconfirmed)) {
    html += `<li>Open (${escapeHtml(group.title)}): ${escapeHtml(group.unconfirmed!)}</li>`;
  }
  html += "</ul>";

  for (const group of groups) {
    html += `<h2>${escapeHtml(group.title)}</h2><p>${escapeHtml(group.appliesTo)}</p><ul>`;
    for (const entry of group.files) {
      const source = join(REPO_DIR, entry);
      if (!existsSync(source)) {
        missing.push(entry);
        continue;
      }
      for (const file of listFiles(source)) {
        const path = relative(REPO_DIR, file).split(sep).join("/");
        html += `<li>${link(add(`repo/${safeName(path)}`, file), path)}</li>`;
      }
    }
    html += "</ul>";
  }

  if (npm) {
    html += "<h2>npm packages</h2><p>Packages whose code is in the published files, with those files.</p>";
    html += "<table><thead><tr><th>Package</th><th>License</th><th>Texts</th><th>In</th></tr></thead><tbody>";
    for (const item of [...packages.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))) {
      const key = `${item.name}@${item.version}`;
      const override = join(NPM_OVERRIDES, `${item.name.replace("/", "__")}@${item.version}`);
      const texts = [
        ...readdirSync(item.dir).filter((name) => LICENSE_FILE.test(name)).map((name) => join(item.dir, name)),
        ...(existsSync(override) ? listFiles(override) : []),
      ].filter((file) => statSync(file).isFile());
      if (texts.length === 0) missing.push(`npm package ${key} (add web/licenses/npm/${relative(NPM_OVERRIDES, override)}/)`);
      const links = texts.map((file) => {
        const name = file.startsWith(override) ? relative(override, file) : relative(item.dir, file);
        return link(add(`npm/${safeName(`${key}/${name.split(sep).join("/")}`)}`, file), name);
      });
      // Code from other projects inside a package keeps its own notice. Show each different one.
      const notices = new Set<string>();
      for (const source of item.sources) {
        if (!existsSync(source)) continue;
        for (const [comment] of readFileSync(source, "utf8").matchAll(LEGAL_COMMENT)) {
          if (LEGAL_WORDS.test(comment)) notices.add(comment);
        }
      }
      const outputs = [...item.outputs].sort().map(escapeHtml).join("<br>");
      html += `<tr><td>${escapeHtml(key)}</td><td>${escapeHtml(item.license)}</td><td>${links.join("<br>")}` +
        `${[...notices].map((notice) => `<pre>${escapeHtml(notice)}</pre>`).join("")}</td><td>${outputs}</td></tr>`;
    }
    html += "</tbody></table>";
  } else {
    html += "<h2>npm packages</h2><p>The development server does not list them. See the page of a build.</p>";
  }

  if (missing.length > 0) {
    throw new Error(`License texts are missing:\n  ${missing.join("\n  ")}`);
  }
  files.set("index.html", Buffer.from(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Licenses</title>
<style>
body { font: 15px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 70rem; padding: 1rem; color: #1a1a1a; background: #fff; }
a { color: #0645ad; }
table { border-collapse: collapse; width: 100%; }
th, td { border-top: 1px solid #ccc; padding: .3rem; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
pre { white-space: pre-wrap; font-size: 12px; background: #f4f4f4; padding: .3rem; }
@media (prefers-color-scheme: dark) { body { color: #e6e6e6; background: #161616; } a { color: #8ab4f8; } pre { background: #222; } }
</style>
</head>
<body>
<h1>Licenses</h1>
<p>The license texts of Lumina Web and of the code and data it contains. They are part of the site and also work
offline. <a href="../">Back to the application</a></p>
${html}
</body>
</html>
`));
  return { files };
}

/** Write the page to `<outDir>/licenses/`. */
export function writeLicensePage(outDir: string): void {
  for (const [path, bytes] of buildLicensePage(true).files) {
    const target = join(outDir, "licenses", path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}
