// SPDX-License-Identifier: AGPL-3.0-only
/** Behavior from upstream tests/test_vector_material_{parallelism,dispatch}_unit.py. */
import { beforeAll, expect, test } from "vitest";
import { PRINT_GRID_KEY } from "../../src/core/svg_coordinate_domain.ts";
import { type VectorSlab, buildVectorLayeredVolume } from "../../src/core/vector_layer_geometry.ts";
import {
  type MaterialPayload, type MaterialResult, type MaterialSlabs, type MaterializeOptions, buildMaterialMesh,
  materializeMaterialMeshes, readMaterialInput, writeMaterialInput,
} from "../../src/core/vector_material_meshing.ts";
import { TaskCancelled } from "../../src/core/task_cancellation.ts";
import { BrokenProcessPool } from "../../src/engine/compute_client.ts";
import { RuntimeError, ValueError } from "../../src/engine/errors.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import * as g from "../../src/wasm/geos.ts";

beforeAll(() => Promise.all([g.initGeos(), initEarcut()]));

type Context = NonNullable<MaterializeOptions["context"]>;

function context(threads: number, build = buildMaterialMesh, calls: MaterialPayload[] = []): Context {
  return {
    threads,
    checkCancelled: () => undefined,
    map: (async (_name: string, payloads: MaterialPayload[]): Promise<(MaterialResult | null)[]> => {
      calls.push(...payloads);
      return Promise.all(payloads.map((payload) => build(payload)));
    }) as unknown as Context["map"],
  };
}

function slots(count = 3): Map<string, MaterialSlabs> {
  return new Map(Array.from({ length: count }, (_, index) => [`M${index}`, {
    mat_id: index + 5,
    slabs: [{ geometry: g.box(index, 0, index + 1, 1 + index), height: 0.2, z_offset: 0.1 }],
    ...(index === 1 ? { export_material: { name: "Red" } } : {}),
  }]));
}

const options = { scaleFactor: 1, geometryPolicy: null };

test("serial and parallel results are identical, ordered, and release the inputs", async () => {
  const serialInput = slots();
  const parallelInput = slots();
  const timings: Record<string, unknown> = {};
  const serial = await materializeMaterialMeshes(serialInput, options);
  // The last material finishes first.
  const delayed = async (payload: MaterialPayload): Promise<MaterialResult | null> => {
    await new Promise((resolve) => setTimeout(resolve, 20 - 2 * payload.geometries.coords[0]!));
    return buildMaterialMesh(payload);
  };
  const parallel = await materializeMaterialMeshes(parallelInput, { ...options, context: context(2, delayed), timings });
  expect([...parallel]).toEqual([...serial]);
  expect([...serial].map(([name, entry]) => [name, entry.mat_id, entry.export_material])).toEqual([
    ["M0", 5, undefined], ["M1", 6, { name: "Red" }], ["M2", 7, undefined],
  ]);
  for (const input of [serialInput, parallelInput]) {
    expect([...input.values()].map((data) => data.slabs.length)).toEqual([0, 0, 0]);
  }
  expect(timings).toMatchObject({
    materialize_total_coordinates: 15, materialize_max_material_coordinates: 5, materialize_parallelism_workers: 2,
  });
});

test("materials without a mesh and empty materials are left out", async () => {
  for (const threads of [1, 4]) {
    const input = slots();
    input.get("M0")!.slabs[0]!.height = 0;
    input.get("M2")!.slabs.length = 0;
    const result = await materializeMaterialMeshes(input, { ...options, context: context(threads) });
    expect([...result.keys()]).toEqual(["M1"]);
  }
});

test("a parallel failure is passed on and leaves every input unchanged", async () => {
  const failures: [Error, abstract new (...args: never[]) => Error, string][] = [
    [new ValueError("bad cap"), ValueError, "bad cap"],
    [new TaskCancelled(), TaskCancelled, new TaskCancelled().message],
    [new BrokenProcessPool(), RuntimeError, "Vector material worker exited unexpectedly"],
  ];
  for (const [failure, type, message] of failures) {
    const input = slots();
    const before = [...input.values()].map((data) => [...data.slabs]);
    const failing = async (payload: MaterialPayload): Promise<MaterialResult | null> => {
      if (payload.geometries.coords[2] === 2) throw failure; // the second material
      return buildMaterialMesh(payload);
    };
    const error = await materializeMaterialMeshes(input, { ...options, context: context(3, failing) }).catch((e) => e);
    expect(error).toBeInstanceOf(type);
    expect(error.message).toBe(message);
    expect([...input.values()].map((data) => data.slabs)).toEqual(before);
  }
});

test("a serial failure stops at that material", async () => {
  const input = slots();
  input.get("M1")!.slabs[0]!.height = "bad";
  await expect(materializeMaterialMeshes(input, options)).rejects.toThrow("slab has invalid height");
  expect([...input.values()].map((data) => data.slabs.length)).toEqual([0, 1, 1]);
});

test("small, shared, unusual or custom work stays serial", async () => {
  const run = async (input: Map<string, MaterialSlabs>, extra: Partial<MaterializeOptions> = {}): Promise<unknown> => {
    const calls: MaterialPayload[] = [];
    const timings: Record<string, unknown> = {};
    await materializeMaterialMeshes(input, {
      ...options, context: context(4, buildMaterialMesh, calls), timings, ...extra,
    });
    expect(calls).toEqual([]);
    return timings.materialize_parallelism_limit;
  };
  expect(await run(slots(1))).toBe("insufficient_items");
  const shared = slots(2);
  shared.get("M1")!.slabs = shared.get("M0")!.slabs;
  expect(await run(shared)).toBe("serial_input");
  const builder: typeof buildVectorLayeredVolume = (slabs, policy) => buildVectorLayeredVolume(slabs, policy);
  expect(await run(slots(2), { serialBuilder: builder })).toBe("serial_input");
});

test("transport keeps precision, SRID, coordinates and the print grid", () => {
  const slabs: VectorSlab[] = [
    { geometry: g.setPrecision(g.box(-2, -2, 8, 8), 1), height: 0.08, z_offset: 0.16, [PRINT_GRID_KEY]: 0.0001 },
    { geometry: g.fromWkb("0103000020E610000000000000"), height: "0.5" },
    { geometry: null },
  ];
  const payload = structuredClone(writeMaterialInput(slabs, 2, { gridMm: 0.25 }));
  const [first, second, third] = readMaterialInput(payload);
  expect([first![PRINT_GRID_KEY], first!.height, first!.z_offset]).toEqual([0.0001, 0.08, 0.16]);
  expect(g.getPrecision(first!.geometry!)).toBe(1);
  expect(g.getCoordinates(first!.geometry!)).toEqual(g.getCoordinates(slabs[0]!.geometry!));
  expect([second!.geometry!.srid, second!.height, PRINT_GRID_KEY in second!]).toEqual([4326, "0.5", false]);
  expect(third!.geometry).toBeNull();
  expect([payload.scaleFactor, payload.gridMm]).toEqual([2, 0.25]);
});
