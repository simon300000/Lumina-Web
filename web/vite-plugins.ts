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
  if (existsSync(WASM_DIR)) {
    for (const entry of readdirSync(WASM_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) add(join(WASM_DIR, entry.name), `/wasm/${entry.name}`, WASM_EXTENSIONS);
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

/**
 * Check that no file imports the entry of the compute Workers. Their URLs are all different, so an import
 * would run the entry and its code a second time in the same Worker.
 */
export function computeEntryPlugin(): Plugin {
  return {
    name: "lumina-web-compute-entry",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((chunk) => chunk.type === "chunk");
      const entry = chunks.find((chunk) => chunk.facadeModuleId?.endsWith("/engine/compute_entry.ts"));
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
