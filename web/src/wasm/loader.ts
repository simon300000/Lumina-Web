// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Load Emscripten modules from `build/wasm/<name>/<name>.js` (built with `-sMODULARIZE -sEXPORT_ES6` and
 * `-sENVIRONMENT=web,worker,node`). The site serves the files of each module from one folder with a version (see
 * `site_files.ts`). Modules in `ON_DEMAND_WASM` (`web/vite-plugins.ts`) are only downloaded when they are used.
 *
 * A module that cannot be loaded, for example offline before its first use, is a `ResourceLoadError`. It is not
 * a Python error, so upstream code does not treat it as a damaged input file.
 *
 * Write one wrapper for each module in `web/src/wasm/<name>.ts`:
 *
 *   interface SvgCoreModule extends EmscriptenModule { _lumina_version(): number }
 *   export const loadSvgCore = () => loadWasm<SvgCoreModule>("svgcore");
 *
 * Export `HEAPU8` with `-sEXPORTED_RUNTIME_METHODS`, and read `module.HEAPU8` again after every call that
 * can grow the memory. Compute Workers use its size to decide when to restart.
 */
export interface EmscriptenModule {
  HEAPU8: Uint8Array<ArrayBuffer>;
  _malloc(size: number): number;
  _free(pointer: number): void;
}

import {
  ResourceLoadError, WasmMemoryReservationError, fetchSiteFile, moduleFiles, siteFileUrl,
} from "../engine/site_files";

type ModuleFactory = (options: Record<string, unknown>) => Promise<EmscriptenModule>;

const modules = new Map<string, Promise<EmscriptenModule>>();
const loaded = new Set<EmscriptenModule>();

/** Changes one function that the module imports from its JavaScript. */
export type ChangeImport = (call: (...args: number[]) => unknown) => (...args: number[]) => unknown;

/** Emscripten's `instantiateWasm` option, with other imports. It cannot report an error to Emscripten: `fail` does. */
function withImports(name: string, change: ChangeImport, fail: (error: unknown) => void) {
  const instantiateModule = async (imports: WebAssembly.Imports): Promise<WebAssembly.Instance> => {
    for (const group of Object.values(imports)) {
      for (const [key, value] of Object.entries(group)) {
        if (typeof value === "function") group[key] = change(value as (...args: number[]) => unknown);
      }
    }
    const file = `wasm/${name}/${name}.wasm`;
    if (typeof location === "undefined") {
      const { readFile } = (globalThis as any).process.getBuiltinModule("node:fs/promises");
      return (await WebAssembly.instantiate(
        await readFile(new URL(`../../../build/${file}`, import.meta.url)) as Uint8Array<ArrayBuffer>, imports,
      )).instance;
    }
    try {
      return (await WebAssembly.instantiateStreaming(fetchSiteFile(file), imports)).instance;
    } catch (error) {
      // A server without the MIME type application/wasm.
      if (!(error instanceof TypeError)) throw error;
      return (await WebAssembly.instantiate(await (await fetchSiteFile(file)).arrayBuffer(), imports)).instance;
    }
  };
  return (imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance) => void): object => {
    instantiateModule(imports).then(receive).catch(fail);
    return {};
  };
}

async function instantiate(
  name: string, { changeImport, ...options }: Record<string, unknown> & { changeImport?: ChangeImport },
): Promise<EmscriptenModule> {
  let url: string;
  if (typeof location === "undefined") {
    // Tests in Node use the build output directly. A variable, so that Vite does not bundle a copy of every module.
    const path = `../../../build/wasm/${name}/${name}.js`;
    url = new URL(/* @vite-ignore */ path, import.meta.url).href;
  } else {
    url = siteFileUrl(`wasm/${name}/${name}.js`);
  }
  let factory: ModuleFactory;
  try {
    factory = ((await import(/* @vite-ignore */ url)) as { default: ModuleFactory }).default;
  } catch (error) {
    // Browsers report a module that cannot be fetched as a TypeError.
    if (error instanceof TypeError && typeof location !== "undefined") {
      throw new ResourceLoadError(`wasm/${name}/${name}.js`, { cause: error });
    }
    throw error;
  }
  let module: EmscriptenModule;
  try {
    const locateFile = (file: string) => localPath(new URL(file, url));
    module = changeImport === undefined ? await factory({ locateFile, ...options })
      : await new Promise((resolve, reject) => {
        const instantiateWasm = withImports(name, changeImport, reject);
        factory({ locateFile, instantiateWasm, ...options }).then(resolve, reject);
      });
  } catch (error) {
    // Emscripten reports a WASM file that cannot be fetched as a failed start. Report it as a resource.
    if (typeof location !== "undefined") {
      for (const path of moduleFiles(name)) if (!path.endsWith(".js")) await (await fetchSiteFile(path)).arrayBuffer();
    }
    // `new WebAssembly.Memory` before the module runs: the browser has no address space for another memory.
    if (error instanceof RangeError && /out of memory/i.test(error.message)) {
      throw new WasmMemoryReservationError(error.message, { cause: error });
    }
    throw error;
  }
  loaded.add(module);
  return module;
}

function localPath(url: URL): string {
  return url.protocol === "file:" ? decodeURIComponent(url.pathname) : url.href;
}

/**
 * Load a module once for this Worker and reuse it. `options` are Emscripten module options and only apply
 * to the first load. Use `fresh: true` for a separate instance that is not reused, and `changeImport` to
 * change the functions that the module imports.
 */
export function loadWasm<T extends EmscriptenModule>(
  name: string,
  options: Record<string, unknown> & { fresh?: boolean; changeImport?: ChangeImport } = {},
): Promise<T> {
  const { fresh = false, ...moduleOptions } = options;
  if (fresh) return instantiate(name, moduleOptions) as Promise<T>;
  let module = modules.get(name);
  if (!module) {
    module = instantiate(name, moduleOptions);
    modules.set(name, module);
    module.catch(() => modules.delete(name));
  }
  return module as Promise<T>;
}

/** Stop counting a module loaded with `fresh: true` that is no longer used, so it can be freed. */
export function unloadWasm(module: EmscriptenModule): void {
  loaded.delete(module);
}

/** Total memory of the modules loaded in this Worker. */
export function wasmMemoryBytes(): number {
  let total = 0;
  for (const module of loaded) total += module.HEAPU8?.buffer.byteLength ?? 0;
  return total;
}
