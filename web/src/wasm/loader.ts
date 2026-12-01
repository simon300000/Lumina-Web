// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Load Emscripten modules from `build/wasm/<name>/<name>.js` (built with `-sMODULARIZE -sEXPORT_ES6` and
 * `-sENVIRONMENT=web,worker,node`). The site serves these files from `/wasm/<name>/`.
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

type ModuleFactory = (options: Record<string, unknown>) => Promise<EmscriptenModule>;

const modules = new Map<string, Promise<EmscriptenModule>>();
const loaded = new Set<EmscriptenModule>();

async function instantiate(name: string, options: Record<string, unknown>): Promise<EmscriptenModule> {
  let url: string;
  if (typeof location === "undefined") {
    // Tests in Node use the build output directly.
    url = new URL(`../../../build/wasm/${name}/${name}.js`, import.meta.url).href;
  } else {
    url = new URL(`/wasm/${name}/${name}.js`, location.origin).href;
  }
  const factory = ((await import(/* @vite-ignore */ url)) as { default: ModuleFactory }).default;
  const module = await factory({ locateFile: (file: string) => localPath(new URL(file, url)), ...options });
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
