// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { loadNpz, type NpyArray } from '../../src/lib/npy.ts';

const root = new URL('../../../tests/fixtures/numerics/', import.meta.url);

export const fixtureBytes = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(name, root)));
export const fixtureJson = (name: string) => JSON.parse(readFileSync(new URL(name, root), 'utf8'));

/** Loads every array of an .npz fixture; `data` is loosely typed for tests. */
export function fixtureNpz(name: string): Record<string, NpyArray & { data: any }> {
  const npz = loadNpz(fixtureBytes(name));
  return Object.fromEntries(npz.files.map((f) => [f, npz.get(f)]));
}
