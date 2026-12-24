// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin, type Rollup } from "vite";
import { STATIC_DATA } from "./static-data";
import type { AppManifest } from "./src/sw/manifest";

export const WEB_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_DIR = resolve(WEB_DIR, "..");
const UPSTREAM_DIR = join(REPO_DIR, "upstream");
const WASM_DIR = join(REPO_DIR, "build/wasm");
/** Files of the site root that replace or add to `upstream/frontend/public`, such as the icons. */
const PUBLIC_DIR = join(WEB_DIR, "public");
/** Small modules for the browser tests. Version 2 is used to test updates. */
const E2E_WASM_DIR = join(REPO_DIR, "tests/e2e/wasm", process.env.LUMINA_E2E_VERSION === "2" ? "v2" : "v1");
// `.bin`: the data pack of fatcat (build/wasm/fatcat/fatcat-data.bin).
const WASM_EXTENSIONS = [".js", ".wasm", ".data", ".bin"];
/**
 * Modules that are only downloaded when they are first used: decoders for rare image formats and Manifold (model
 * surface booleans). All other modules
 * are downloaded with the site, so that the usual functions work offline.
 */
const ON_DEMAND_WASM = new Set(["heif", "libraw", "manifold", "e2e_lazy", "e2e_other"]);

const MIME: Record<string, string> = {
  ".data": "application/octet-stream",
  ".ico": "image/x-icon",
  ".js": "text/javascript",
  ".json": "application/json",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
};

function listFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

export interface StaticFile {
  source: string;
  /** The path for `siteFileUrl`, such as `wasm/geos/geos.js`. Null for files that keep their URL. */
  path: string | null;
  /** Downloaded when it is first used. */
  onDemand: boolean;
  /** The version in the URL, and the name of the file in its hash. */
  version?: { id: string; group: string; name: string };
}

/** The version of a group of files: a hash of their names and contents. */
function contentVersion(files: [name: string, source: string][]): string {
  const hash = createHash("sha256");
  for (const [name, source] of files) {
    const bytes = readFileSync(source);
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Every static data / WASM file as URL → file. With `versioned`, the URLs of WASM and data files contain the
 * version of their module or data entry, so the files of one module always have the same version. Modules that are
 * imported from the code (`.mjs`, such as OpenCV) are bundled by Vite and not published again.
 */
export function staticFiles(versioned: boolean): Map<string, StaticFile> {
  const files = new Map<string, StaticFile>();
  const add = (root: string, prefix: string, url: string, extensions: string[] | undefined, onDemand = false) => {
    const sources = (statSync(root).isDirectory() ? listFiles(root) : [root])
      .filter((source) => !extensions || extensions.includes(extname(source).toLowerCase()))
      .map((source) => [relative(root, source).split(sep).join("/"), source] as [string, string]);
    if (sources.length === 0) return;
    const id = versioned && prefix ? contentVersion(sources) : null;
    const base = id ? url.replace(/^\/(wasm|data)\/[^/]+/, `/$1/${id}`) : url;
    for (const [suffix, source] of sources) {
      const join = (start: string) => (suffix ? `${start}/${suffix}` : start);
      files.set(join(base), {
        source, path: prefix ? join(prefix) : null, onDemand, ...(id ? { version: { id, group: base, name: suffix } } : {}),
      });
    }
  };
  for (const entry of STATIC_DATA) {
    const path = entry.to.startsWith("/data/") ? entry.to.slice(1) : "";
    // `/data/a/b.json` becomes `/data/<version>/a/b.json`.
    const url = path ? `/data/_/${path.slice("data/".length)}` : entry.to;
    add(join(UPSTREAM_DIR, entry.from), path, versioned || !path ? url : entry.to, entry.extensions, entry.onDemand);
  }
  for (const directory of [WASM_DIR, ...(process.env.LUMINA_E2E === "1" ? [E2E_WASM_DIR] : [])]) {
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const root = join(directory, entry.name);
      if (existsSync(join(root, `${entry.name}.mjs`))) continue;
      add(root, `wasm/${entry.name}`, versioned ? `/wasm/_` : `/wasm/${entry.name}`, WASM_EXTENSIONS,
        ON_DEMAND_WASM.has(entry.name));
    }
  }
  return files;
}

/**
 * The machine registry files that the site publishes, relative to `upstream/machine_registry`, for
 * `__MACHINE_REGISTRY_FILES__`: `assets` are served at `/api/system/machine-registry/assets/<path>`, `data` at
 * `/data/machine_registry/<path>`. The same files in development and in a build.
 */
function machineRegistryFiles(): { assets: string[]; data: string[] } {
  const assetUrl = "/api/system/machine-registry/assets/";
  const dataPath = "data/machine_registry/";
  const assets: string[] = [];
  const data: string[] = [];
  for (const [url, file] of staticFiles(false)) {
    if (url.startsWith(assetUrl)) assets.push(url.slice(assetUrl.length));
    else if (file.path?.startsWith(dataPath)) data.push(file.path.slice(dataPath.length));
  }
  return { assets: assets.sort(), data: data.sort() };
}

/** Published path → URL, for `__STATIC_PATHS__`. */
function staticPaths(files: Map<string, StaticFile>): Record<string, string> {
  const paths: Record<string, string> = {};
  for (const [url, file] of files) if (file.path) paths[file.path] = url;
  return paths;
}

async function buildServiceWorker(manifest: AppManifest | null): Promise<string> {
  const result = (await build({
    configFile: false,
    logLevel: "warn",
    root: WEB_DIR,
    publicDir: false,
    define: { __APP_MANIFEST__: JSON.stringify(manifest) },
    build: {
      write: false,
      target: "es2022",
      minify: manifest !== null,
      rollupOptions: {
        input: join(WEB_DIR, "src/sw/sw.ts"),
        output: { format: "iife", entryFileNames: "sw.js" },
      },
    },
  })) as Rollup.RollupOutput;
  return result.output[0].code;
}

function sendNotFound(res: ServerResponse): void {
  res.statusCode = 404;
  res.setHeader("Content-Type", "application/json");
  res.end('{"detail":"Not Found"}');
}

/** Use the upstream HTML page, but start our bootstrap instead of `main.tsx`, with the title and icons of this site. */
export function entryPlugin(): Plugin {
  return {
    name: "lumina-web-entry",
    transformIndexHtml: {
      order: "pre",
      handler(html, context) {
        const entry = join(WEB_DIR, "src/shell/bootstrap.ts");
        const src = context.server ? `/@fs${entry}` : relative(dirname(context.filename), entry).split(sep).join("/");
        const replacements: [string, string][] = [
          ['src="/src/main.tsx"', `src="${src}"`],
          ["<title>Lumina Studio</title>", "<title>Lumina Web</title>"],
          ['<link rel="icon" type="image/x-icon" href="/favicon.ico" />',
            // The tab icon is the logo without the transparent border of favicon.ico, which the interface also shows.
            '<link rel="icon" type="image/x-icon" href="/favicon-tab.ico" />\n    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />'],
        ];
        for (const [from, to] of replacements) {
          if (!html.includes(from)) throw new Error(`upstream/frontend/index.html no longer contains ${from}`);
          html = html.replace(from, to);
        }
        return html;
      },
    },
  };
}

/** The code of the interface: upstream's modules and our replacements of them. */
const INTERFACE_DIRS = [join(UPSTREAM_DIR, "frontend/src") + sep, join(WEB_DIR, "src/overrides") + sep];

/**
 * Check that the page does not run any module of the interface before `bootstrap.ts` has installed the axios adapter.
 * `api/client.ts` takes axios's adapter when it is loaded. Too early, it would get the network adapter, and uploads
 * would fail without any error in the build. Chunks can cause this: a static import runs all modules of a chunk.
 */
export function entryChunksPlugin(): Plugin {
  return {
    name: "lumina-web-entry-chunks",
    apply: "build",
    generateBundle(_options, bundle) {
      const files = new Set(Object.values(bundle)
        .filter((chunk) => chunk.type === "chunk" && chunk.isEntry).map((chunk) => chunk.fileName));
      // A set also visits the files that are added during the loop.
      for (const file of files) {
        const chunk = bundle[file];
        if (chunk?.type !== "chunk") continue;
        const early = chunk.moduleIds.filter((id) => INTERFACE_DIRS.some((directory) => id.includes(directory)));
        if (early.length > 0) {
          this.error(`${file} runs before the axios adapter is installed, but contains modules of the interface: ` +
            early.join(", "));
        }
        for (const imported of chunk.imports) files.add(imported);
      }
    },
  };
}

export const COMPUTE_ENTRY = join(WEB_DIR, "src/engine/compute_entry.ts");
/** The only file that may use the URL of the entry. It gives it to the worker pool. */
const COMPUTE_ENTRY_USER = join(WEB_DIR, "src/api/dependencies.ts");

/**
 * Check that nothing imports the entry of the compute Workers, except for its URL in `dependencies.ts`. All
 * Workers have different URLs, so an import would run the entry and its code a second time in the same Worker.
 * The source check also applies to the development server.
 */
export function computeEntryPlugin(): Plugin {
  let devPage: string | null = null;
  return {
    name: "lumina-web-compute-entry",
    configResolved(config) {
      devPage = config.command === "serve" ? join(config.root, "index.html") : null;
    },
    resolveId: {
      order: "pre",
      async handler(source, importer, options) {
        if (!importer || !source.includes("compute_entry")) return null;
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        const [file, query = ""] = (resolved?.id ?? "").split("?");
        if (file !== COMPUTE_ENTRY) return null;
        const params = new URLSearchParams(query);
        // The browser starts a Worker. The development server then uses the page as the importer of the request.
        if (params.has("worker_file") && importer === devPage) return null;
        if (!params.has("worker") || !params.has("url") || importer.split("?")[0] !== COMPUTE_ENTRY_USER) {
          this.error(`${importer} must not import compute_entry.ts. Only the worker pool may start it.`);
        }
        return null;
      },
    },
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((chunk) => chunk.type === "chunk");
      const entry = chunks.find((chunk) => chunk.facadeModuleId?.split("?")[0] === COMPUTE_ENTRY);
      if (!entry) return; // another Worker
      const importers = chunks.filter((chunk) => [...chunk.imports, ...chunk.dynamicImports].includes(entry.fileName));
      if (importers.length > 0 || entry.exports.length > 0 || entry.imports.length > 0) {
        this.error(
          `compute_entry.ts must not share code. Imported by: ${importers.map((chunk) => chunk.fileName).join(", ")}; ` +
            `exports: ${entry.exports.join(", ")}; imports: ${entry.imports.join(", ")}; ` +
            `modules: ${Object.keys(entry.modules).join(", ")}`,
        );
      }
    },
  };
}

/** Publish static data, WASM files and the service worker; serve the same URLs in development. */
export function sitePlugin(): Plugin {
  let outDir = "";
  let published: Map<string, StaticFile> | null = null;
  return {
    name: "lumina-web-site",
    config(_config, { command }) {
      // The code gets the URLs when it is built. The files are copied and checked again after the build.
      if (command === "build") published = staticFiles(true);
      return {
        define: {
          __STATIC_PATHS__: published ? JSON.stringify(staticPaths(published)) : "null",
          __MACHINE_REGISTRY_FILES__: JSON.stringify(machineRegistryFiles()),
        },
      };
    },
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
        const own = join(PUBLIC_DIR, path);
        if (path !== "/" && own.startsWith(PUBLIC_DIR + sep) && existsSync(own) && statSync(own).isFile()) {
          res.setHeader("Content-Type", MIME[extname(own).toLowerCase()] ?? "application/octet-stream");
          res.setHeader("Cache-Control", "no-cache");
          createReadStream(own).pipe(res);
          return;
        }
        if (path === "/sw.js") {
          buildServiceWorker(null).then((code) => {
            res.setHeader("Content-Type", "text/javascript");
            res.setHeader("Cache-Control", "no-store");
            res.end(code);
          }, next);
          return;
        }
        if (!/^\/(api|data|wasm)(\/|$)/.test(path)) return next();
        const source = staticFiles(false).get(path)?.source;
        if (source === undefined) return sendNotFound(res);
        res.setHeader("Content-Type", MIME[extname(source).toLowerCase()] ?? "application/octet-stream");
        res.setHeader("Cache-Control", "no-cache");
        createReadStream(source).pipe(res);
      });
    },
    async closeBundle() {
      if (!existsSync(join(outDir, "index.html")) || !published) return;
      // The files must still be the ones whose versions are in the code.
      const current = staticFiles(true);
      if (JSON.stringify([...current]) !== JSON.stringify([...published])) {
        throw new Error("WASM or data files changed during the build. Build the site again.");
      }
      for (const [url, { source }] of published) {
        const target = join(outDir, url);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(source));
      }
      // Check the copies against the versions in their URLs.
      const groups = new Map<string, { id: string; copies: [string, string][] }>();
      for (const [url, { version }] of published) {
        if (!version) continue;
        const group = groups.get(version.group) ?? { id: version.id, copies: [] };
        group.copies.push([version.name, join(outDir, url)]);
        groups.set(version.group, group);
      }
      for (const [base, { id, copies }] of groups) {
        if (contentVersion(copies) !== id) throw new Error(`${base}: the copied files do not match their version`);
      }
      for (const file of listFiles(PUBLIC_DIR)) writeFileSync(join(outDir, relative(PUBLIC_DIR, file)), readFileSync(file));
      // Vite publishes all files that a `new URL` with a template can match, so a small mistake publishes upstream/.
      const python = listFiles(outDir).filter((file) => file.endsWith(".py"));
      if (python.length > 0) {
        throw new Error(`The site contains ${python.length} Python files, such as ${relative(outDir, python[0])}`);
      }
      const onDemand = new Set([...published].filter(([, file]) => file.onDemand).map(([url]) => url));
      const files: AppManifest["files"] = {};
      for (const file of listFiles(outDir)) {
        const name = relative(outDir, file).split(sep).join("/");
        if (name === "sw.js" || name === ".DS_Store") continue;
        const bytes = readFileSync(file);
        files[name === "index.html" ? "/" : `/${name}`] = {
          integrity: `sha256-${createHash("sha256").update(bytes).digest("base64")}`,
          // Code must be available offline as one version. Large public resources and on-demand modules are
          // cached when they are first used.
          precache: !onDemand.has(`/${name}`) &&
            (/\.(html|js|mjs|css|wasm)$/.test(name) || name.startsWith("data/") || /^favicon(-tab)?\.ico$/.test(name)),
        };
      }
      const manifest: AppManifest = {
        build: createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16),
        files,
      };
      writeFileSync(join(outDir, "sw.js"), await buildServiceWorker(manifest));
    },
  };
}
