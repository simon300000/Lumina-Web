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

import { WasmMemoryReservationError } from "../engine/errors";
import { ResourceLoadError, fetchSiteFile, moduleFiles, siteFileUrl } from "../engine/site_files";

type ModuleFactory = (options: Record<string, unknown>) => Promise<EmscriptenModule>;

const modules = new Map<string, Promise<EmscriptenModule>>();
const loaded = new Set<EmscriptenModule>();

async function instantiate(name: string, options: Record<string, unknown>): Promise<EmscriptenModule> {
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
    module = await factory({ locateFile: (file: string) => localPath(new URL(file, url)), ...options });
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
 * to the first load. Use `fresh: true` for a separate instance that is not reused.
 */
export function loadWasm<T extends EmscriptenModule>(
  name: string,
  options: Record<string, unknown> & { fresh?: boolean } = {},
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
