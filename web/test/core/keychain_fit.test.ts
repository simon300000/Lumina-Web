// SPDX-License-Identifier: AGPL-3.0-only
// fitKeychainLoop() and the check of fitted loops against upstream e31d78c8: tools/oracle/gen_keychain_fit.py.
// Rules: vertices, triangles and their order are equal, and coordinates differ by at most 1e-8 mm (one Clipper2 step,
// see manifold_sections.test.ts). Metadata, colour, the error class and its text are equal.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { validateKeychainExport } from "../../src/core/keychain_attachment.ts";
import { fitKeychainLoop } from "../../src/core/keychain_fit.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { Scene, Trimesh } from "../../src/lib/trimesh.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { initManifold } from "../../src/wasm/manifold.ts";

const root = new URL("../../../tests/fixtures/keychain_fit/", import.meta.url);
const cases = JSON.parse(readFileSync(new URL("cases.json", root), "utf8")) as any[];
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const meshOf = (entry: any) => new Trimesh(
  npz.get(entry.vertices).data as Float64Array, npz.get(entry.faces).data as Uint32Array, { ...entry.metadata },
);

beforeAll(() => Promise.all([initGeos(), initManifold()]));

function sceneOf(entry: any): Scene {
  const scene = new Scene();
  for (const item of entry.meshes) {
    const mesh = meshOf(item);
    mesh.visual.faceColors = [10, 20, 30, 255];
    scene.addGeometry(mesh, item.name, item.name);
  }
  return scene;
}

const outcome = (call: () => unknown) => {
  try {
    call();
    return null;
  } catch (error) {
    return { type: (error as Error).name, message: (error as Error).message };
  }
};

describe.each(cases)("$name", (entry) => {
  test("fits the loop", () => {
    const scene = sceneOf(entry);
    if (entry.error) {
      expect(outcome(() => fitKeychainLoop(scene))).toEqual(entry.error);
      return;
    }
    const fitted = fitKeychainLoop(scene);
    const expected = meshOf(entry.result);
    expect(fitted.metadata).toEqual(entry.result.metadata);
    expect(Array.from(fitted.visual.faceColors.slice(0, 4))).toEqual(entry.result.color);
    expect(fitted.vertices.length).toBe(expected.vertices.length);
    expect(Array.from(fitted.faces)).toEqual(Array.from(expected.faces));
    let largest = 0;
    fitted.vertices.forEach((value, index) => (largest = Math.max(largest, Math.abs(value - expected.vertices[index]!))));
    expect(largest).toBeLessThanOrEqual(1.01e-8);
  });

  test.runIf(entry.result)("checks the fitted loop", () => {
    const scene = sceneOf(entry);
    scene.geometry.set("Keychain_Loop", meshOf(entry.result));
    for (const separateBacking of [false, true]) {
      expect([separateBacking, outcome(() => validateKeychainExport(scene, { separateBacking }))])
        .toEqual([separateBacking, entry.validation[String(separateBacking)]]);
    }
  });
});
