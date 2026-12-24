// SPDX-License-Identifier: AGPL-3.0-only
//
// The buffer postprocessor of the vector GLB (web/src/core/pipeline/vector_glb_buffers.ts) against
// core/pipeline/vector_glb_preview.py _optimize_v2_glb_buffers. Rules fixed before the first comparison:
// everything is exact (the bytes of every buffer, the accessors, meshes and nodes, extensionsUsed).
//
// Reference: tests/fixtures/vector_glb_buffers/cases.json (tools/oracle/gen_vector_glb_buffers.py).
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { optimizeV2GlbBuffers } from "../../src/core/pipeline/vector_glb_buffers.ts";
import { PyFloat } from "../../src/lib/python_json.ts";
import type { GltfAccessor, GltfTree } from "../../src/lib/trimesh_gltf.ts";

interface State {
  tree: { accessors: GltfAccessor[]; meshes: unknown[]; nodes: unknown[] };
  buffers: number[][];
}
const { cases } = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/vector_glb_buffers/cases.json", import.meta.url), "utf8",
)) as { cases: { name: string; before: State; after: State }[] };

const plain = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_key, item: unknown) => (item instanceof PyFloat ? item.value : item)));

test("the reference has the expected cases", () => {
  expect(cases.length).toBe(223);
});

test.each(cases)("$name", ({ before, after }) => {
  const buffers = new Map(before.buffers.map((bytes, index) => [`b${index}`, Uint8Array.from(bytes)]));
  const tree: GltfTree = {
    ...before.tree, accessors: new Map(before.tree.accessors.map((accessor, index) => [`a${index}`, accessor])),
  };
  optimizeV2GlbBuffers(buffers, tree);
  expect([...buffers.values()].map((bytes) => [...bytes])).toEqual(after.buffers);
  expect(plain({ ...tree, accessors: [...(tree.accessors as Map<string, GltfAccessor>).values()] })).toEqual(after.tree);
});
