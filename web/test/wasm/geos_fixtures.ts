// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { loadNpz } from "../../src/lib/npy.ts";
import { type MaybeGeometry, decodeGeometries } from "../../src/wasm/geos.ts";

const root = new URL("../../../tests/fixtures/geos/", import.meta.url);

export function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, root), "utf8")) as T;
}

/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
export function readNpz(name: string): (key: string) => any {
  const npz = loadNpz(new Uint8Array(readFileSync(new URL(name, root))));
  return (key) => npz.get(key).data;
}

/** Reads a pool written by tools/oracle/geos_common.py. */
export function readPool(get: ReturnType<typeof readNpz>, prefix: string): MaybeGeometry[] {
  return decodeGeometries({
    count: get(`${prefix}_count`)[0],
    ints: get(`${prefix}_ints`),
    scales: (get(`${prefix}_grids`) as Float64Array).map((grid) => (grid === 0 ? 0 : 1 / grid)),
    coords: get(`${prefix}_coords`),
  });
}
