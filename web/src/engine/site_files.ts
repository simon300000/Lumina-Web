// SPDX-License-Identifier: AGPL-3.0-only

/**
 * URLs of the WASM modules and data files that the site publishes (see `staticFiles` in `web/vite-plugins.ts`).
 *
 * The build puts each module and data file into a folder named after its content, such as
 * `/wasm/<version>/geos.js` and `/wasm/<version>/geos.wasm`. The files of one module are in the same folder, so a
 * page can never load the JavaScript of one version with the WASM of another. Use these functions instead of
 * writing a URL, and load other files of a module relative to its JavaScript.
 */
import { MemoryError, registerError } from "./errors";

/**
 * A file of the site (code, WASM or data) could not be loaded: offline before its first use, missing, or with
 * another version on the server. It is not a Python error, so code that handles Python errors does not treat
 * it as a problem with the user's input. The API answers 503 with the code `resource_load_failed`, and the
 * Worker that saw it is replaced, so the next request can load the file again.
 */
export class ResourceLoadError extends Error {
  constructor(readonly resource: string, options?: ErrorOptions) {
    super(`Could not load ${resource}`, options);
  }
}
registerError("ResourceLoadError", ResourceLoadError);

/**
 * A WASM module could not reserve its memory when it started. Not an error of Python; it stays a `MemoryError`
 * for upstream code. WebKit 27.2 keeps about 14 WASM memories with a 4 GiB maximum alive in one page, in all of
 * its Workers together, and a shared memory cannot use another kind. Memories of idle Workers count as well, so
 * the pool frees them and runs the task again (`worker_pool.ts`).
 */
export class WasmMemoryReservationError extends MemoryError {}
registerError("WasmMemoryReservationError", WasmMemoryReservationError);

/** The URL of a published file. `path` is `wasm/<module>/<file>` or `data/<upstream path>`. */
export function siteFileUrl(path: string): string {
  // The development server uses the paths without versions, so that rebuilt modules work without a restart.
  if (__STATIC_PATHS__ === null) return new URL(`/${path}`, location.origin).href;
  if (!Object.hasOwn(__STATIC_PATHS__, path)) throw new ResourceLoadError(path);
  return new URL(__STATIC_PATHS__[path], location.origin).href;
}

/** The published files of a module, as paths for `siteFileUrl`. */
export function moduleFiles(name: string): string[] {
  if (__STATIC_PATHS__ === null) return [`wasm/${name}/${name}.wasm`];
  return Object.keys(__STATIC_PATHS__).filter((path) => path.startsWith(`wasm/${name}/`));
}

/** Fetch a published file. A file that cannot be loaded is a `ResourceLoadError`. */
export async function fetchSiteFile(path: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(siteFileUrl(path));
  } catch (error) {
    if (error instanceof ResourceLoadError) throw error;
    throw new ResourceLoadError(path, { cause: error });
  }
  if (!response.ok) throw new ResourceLoadError(`${path} (HTTP ${response.status})`);
  return response;
}
