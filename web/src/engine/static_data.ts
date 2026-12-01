// SPDX-License-Identifier: AGPL-3.0-only

/** Read upstream data files that are listed in `web/static-data.ts` with a `/data/…` URL. */
import { OSError } from "./errors";

/** `path` is relative to the upstream repository, such as `machine_registry/registry.json`. */
export async function readStaticData(path: string): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof location === "undefined") {
    // Tests in Node read the upstream file directly.
    const fs = await import(/* @vite-ignore */ "node:fs/promises" as string) as typeof import("node:fs/promises");
    return new Uint8Array(await fs.readFile(new URL(`../../../upstream/${path}`, import.meta.url)));
  }
  const response = await fetch(`/data/${path}`);
  if (!response.ok) throw new OSError(`Static data is missing: ${path}`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function readStaticJson<T>(path: string): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await readStaticData(path))) as T;
}
