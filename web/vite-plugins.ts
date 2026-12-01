// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { cpSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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
/** Small modules for the browser tests. Version 2 is used to test updates. */
const E2E_WASM_DIR = join(REPO_DIR, "tests/e2e/wasm", process.env.LUMINA_E2E_VERSION === "2" ? "v2" : "v1");
const WASM_EXTENSIONS = [".js", ".mjs", ".wasm", ".data"];

const MIME: Record<string, string> = {
  ".data": "application/octet-stream",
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

/** Every static data / WASM file as URL → source path. */
export function staticFiles(): Map<string, string> {
  const files = new Map<string, string>();
  const add = (root: string, url: string, extensions?: string[]) => {
    const sources = statSync(root).isDirectory() ? listFiles(root) : [root];
    for (const source of sources) {
      if (extensions && !extensions.includes(extname(source).toLowerCase())) continue;
      const suffix = relative(root, source).split(sep).join("/");
      files.set(suffix ? `${url}/${suffix}` : url, source);
    }
  };
  for (const entry of STATIC_DATA) add(join(UPSTREAM_DIR, entry.from), entry.to, entry.extensions);
  for (const directory of [WASM_DIR, ...(process.env.LUMINA_E2E === "1" ? [E2E_WASM_DIR] : [])]) {
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) add(join(directory, entry.name), `/wasm/${entry.name}`, WASM_EXTENSIONS);
    }
  }
  return files;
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

/** Use the upstream HTML page, but start our bootstrap instead of `main.tsx`. */
export function entryPlugin(): Plugin {
  return {
    name: "lumina-web-entry",
    transformIndexHtml: {
      order: "pre",
      handler(html, context) {
        const entry = join(WEB_DIR, "src/shell/bootstrap.ts");
        const src = context.server ? `/@fs${entry}` : relative(dirname(context.filename), entry).split(sep).join("/");
        const replaced = html.replace('src="/src/main.tsx"', `src="${src}"`);
        if (replaced === html) throw new Error("upstream/frontend/index.html no longer loads /src/main.tsx");
        return replaced;
      },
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
  return {
    name: "lumina-web-site",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
        if (path === "/sw.js") {
          buildServiceWorker(null).then((code) => {
            res.setHeader("Content-Type", "text/javascript");
            res.setHeader("Cache-Control", "no-store");
            res.end(code);
          }, next);
          return;
        }
        if (!/^\/(api|data|wasm)(\/|$)/.test(path)) return next();
        const source = staticFiles().get(path);
        if (source === undefined) return sendNotFound(res);
        res.setHeader("Content-Type", MIME[extname(source).toLowerCase()] ?? "application/octet-stream");
        res.setHeader("Cache-Control", "no-cache");
        createReadStream(source).pipe(res);
      });
    },
    async closeBundle() {
      if (!existsSync(join(outDir, "index.html"))) return;
      for (const [url, source] of staticFiles()) {
        const target = join(outDir, url);
        mkdirSync(dirname(target), { recursive: true });
        cpSync(source, target);
      }
      const files: AppManifest["files"] = {};
      for (const file of listFiles(outDir)) {
        const name = relative(outDir, file).split(sep).join("/");
        if (name === "sw.js" || name === ".DS_Store") continue;
        const bytes = readFileSync(file);
        files[name === "index.html" ? "/" : `/${name}`] = {
          integrity: `sha256-${createHash("sha256").update(bytes).digest("base64")}`,
          // Code must be available offline as one version. Large public resources are cached when first used.
          precache: /\.(html|js|mjs|css|wasm)$/.test(name) || name.startsWith("data/") || name === "favicon.ico",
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
