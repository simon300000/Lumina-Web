// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Larger comparisons and timings. Skipped by default:
 *
 *   tools/oracle/run.sh python tools/oracle/gen_vector_bench.py
 *   VECTOR_BENCH=all pnpm --dir web exec vitest run test/core/vector_bench.test.ts \
 *     --disable-console-intercept    (keep this flag last: it takes the next argument as its value)
 *
 * Acceptance, fixed before the first comparison: the same normalized print regions,
 * and, from the same print regions, the same vertices and triangle indices. The
 * union area may differ by 1e-12 (relative). Timings have no limit. For memory
 * numbers, run one case per process: VECTOR_BENCH=<case name>.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PRINT_GRID_KEY, projectPrintRegions } from "../../src/core/svg_coordinate_domain.ts";
import { buildVectorLayeredVolume } from "../../src/core/vector_layer_geometry.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import * as g from "../../src/wasm/geos.ts";
import * as svgCore from "../../src/wasm/svg_core.ts";
import { readNpz, readPool } from "../wasm/geos_fixtures.ts";

interface Case {
  name: string; grid: number; input: number[]; projected: number[]; union_area: number;
  coordinates: number; cells: number;
  meshes: ({ faces: string; face_count: number; vertices: string } | null)[];
  desktop_s: { union: number; projection: number; mesh: number };
}

const local = new URL("../../../tests/local-data/vector_bench/cases.json", import.meta.url);
const selected = process.env.VECTOR_BENCH;

function digest(dtype: string, data: Float64Array | Uint32Array): string {
  return createHash("sha256")
    .update(`${dtype}|${data.length / 3},3|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    .digest("hex");
}

describe.skipIf(!selected || !existsSync(local))("vector benchmark", () => {
  const cases: Case[] = selected && existsSync(local) ? JSON.parse(readFileSync(local, "utf8")) : [];
  const pool = cases.length > 0 ? readPool(readNpz("../../local-data/vector_bench/geometry.npz"), "pool") : [];

  beforeAll(async () => {
    await Promise.all([g.initGeos(), initEarcut(), svgCore.initSvgCore({ threads: 1 })]);
  });
  afterAll(() => svgCore.disposeSvgCore());

  test.each(cases.filter(({ name }) => selected === "all" || selected === name))("$name", (c) => {
    const regions = c.input.map((index) => pool[index]!);
    const seconds: Record<string, number> = {};
    const timed = <T>(name: string, action: () => T): T => {
      const start = performance.now();
      const result = action();
      seconds[name] = (performance.now() - start) / 1000;
      return result;
    };
    const wasmMb: Record<string, number> = {};
    const memory = (name: string): void => {
      wasmMb[name] = Math.round(g.geosMemoryBytes() / 2 ** 20);
    };

    const union = timed("union", () => g.unionAll(regions));
    expect(Math.abs(union.area - c.union_area)).toBeLessThanOrEqual(1e-12 * c.union_area);
    memory("union");
    const projected = timed("projection", () => projectPrintRegions(regions, {
      kernel: svgCore, mmPerUnit: 1, gridMm: c.grid,
    }));
    memory("projection");
    const desktop = c.projected.map((index) => pool[index]!);
    // Use the desktop regions, so that the polygon order is the same.
    const meshes = timed("mesh", () => c.meshes.map((_, slot) => {
      const slabs = desktop.filter((_geometry, index) => index % 4 === slot).map((geometry) => ({
        geometry, height: 0.08, z_offset: 0, [PRINT_GRID_KEY]: c.grid,
      }));
      return slabs.length === 0 ? null : buildVectorLayeredVolume(slabs, {
        scaleMmPerSvgUnit: 1, policy: { gridMm: c.grid },
      });
    }));
    memory("mesh");
    const ratio = Object.fromEntries(Object.entries(c.desktop_s).map(([name, value]) => [
      name, `${seconds[name]!.toFixed(3)}s / ${value.toFixed(3)}s`,
    ]));
    console.log(JSON.stringify({
      name: c.name, coordinates: c.coordinates, cells: c.cells,
      faces: c.meshes.reduce((total, mesh) => total + (mesh?.face_count ?? 0), 0),
      "web / desktop": ratio, "GEOS MB": wasmMb, "svg-core MB": Math.round(svgCore.svgCoreMemoryBytes() / 2 ** 20),
      "peak RSS MB": Math.round(process.resourceUsage().maxRSS / 1024),
    }));

    meshes.forEach((mesh, slot) => {
      const expected = c.meshes[slot]!;
      expect(mesh && {
        vertices: digest("<f8", Float64Array.from(mesh.vertices, (value) => value + 0)),
        faces: digest("<u4", Uint32Array.from(mesh.faces)), face_count: mesh.faceCount,
      }).toEqual(expected);
    });
    projected.forEach((geometry, index) => {
      if (!g.equalsIdentical(g.normalize(geometry), g.normalize(desktop[index]!))) {
        throw new Error(`region ${index} is different`);
      }
    });
  }, 600_000);
});
