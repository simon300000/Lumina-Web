// SPDX-License-Identifier: AGPL-3.0-only

/** Read upstream data files that are listed in `web/static-data.ts` with a `/data/…` URL. */
import { fetchSiteFile } from "./site_files";

/** `path` is relative to the upstream repository, such as `machine_registry/registry.json`. */
export async function readStaticData(path: string): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof location === "undefined") {
    // Tests in Node read the upstream file directly.
    const fs = await import(/* @vite-ignore */ "node:fs/promises" as string) as typeof import("node:fs/promises");
    // Not a template inside `new URL`: Vite would publish every file of `upstream/` that it can match.
    const file = `../../../upstream/${path}`;
    return new Uint8Array(await fs.readFile(new URL(/* @vite-ignore */ file, import.meta.url)));
  }
  // A file that cannot be loaded is a ResourceLoadError. The site always publishes these files.
  return new Uint8Array(await (await fetchSiteFile(`data/${path}`)).arrayBuffer());
}

export async function readStaticJson<T>(path: string): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await readStaticData(path))) as T;
}
