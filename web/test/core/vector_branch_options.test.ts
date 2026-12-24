// SPDX-License-Identifier: AGPL-3.0-only
//
// The build options of the vector branch at e31d78c8 (separate backing, outline through it, inner outline, separate
// backing project, face orientation, relief, keychain loop) through generateFinalModel, and `vector_relief_points` of
// the preview. Reference: tests/fixtures/vector_branch_options (tools/oracle/gen_vector_branch_options.py).
// The 3MF rules are those of vector_branch.test.ts. Relief points are within 1e-9 of the document.
import { readFileSync, readdirSync } from "node:fs";
import { unzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel, generatePreviewCached } from "../../src/core/converter.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_branch_options/cases.json", fixtures), "utf8"));
const BASE = { lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector",
  quantize_colors: 48 };

/**
 * Known differences: the web app ports the Python mesher, and the reference is made with the C++ mesher of svg-core,
 * the default upstream. Where slabs of different outlines lie on each other they split the walls differently. With the
 * Python mesher upstream gives exactly these counts. Volume, bounding box and everything else are compared as usual.
 */
const KNOWN_DIFFERENCES: Record<string, string[]> = {
  relief_apart_outline: ["3D/Objects/object_1.model object 3 counts: [2290,4568,0], expected [2320,4644,0]"],
};

beforeAll(async () => {
  installMachineRegistry();
  for (const [from, to] of [["common/luts/", "luts"], ["common/svg/", "svg"]]) {
    const dir = new URL(from!, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});

describe("vector build options", () => {
  for (const name of Object.keys(KNOWN_DIFFERENCES)) it.skip(`known differences: ${name} (triangle counts of the C++ mesher)`, () => {});
  it.each<[string, any]>(reference.cases.map((item: any) => [item.name, item]))("%s", async (name, wanted: any) => {
    const run = generateFinalModel({
      ...BASE, image_path: `svg/${wanted.svg}.svg`, spacer_thick: 1.2, structure_mode: wanted.structure_mode,
      add_loop: false, loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5, loop_pos: null, ...wanted.options,
    });
    if (wanted.error) {
      const error = await run.then(() => null, (caught: Error) => caught);
      expect([error?.name, error?.message]).toEqual(wanted.error);
      return;
    }
    const result = await run;
    expect(result[3]).toBe(wanted.status);
    if (wanted.threemf === null) {
      expect(result[0]).toBeNull();
      return;
    }
    const bytes = await readFileBytes(result[0] as string);
    if (!wanted.projects) {
      expect(threemfDifferences(summarise3mf(bytes), wanted.threemf, false)).toEqual(KNOWN_DIFFERENCES[name] ?? []);
      return;
    }
    const files = Object.entries(unzipSync(bytes)).map(([name, data]) => [name.replace(/_\d{8}_\d{6}/g, "_<timestamp>"), data] as const);
    expect(files.map(([name]) => name).sort()).toEqual(Object.keys(wanted.projects).sort());
    for (const [file, data] of files) {
      if (wanted.projects[file]) expect(threemfDifferences(summarise3mf(data), wanted.projects[file], false)).toEqual([]);
    }
  }, 300_000);

  it.each(Object.entries<number[][]>(reference.relief_points))("relief points of %s", async (svg, wanted) => {
    const [, cache] = await generatePreviewCached({ ...BASE, image_path: `svg/${svg}.svg` });
    const points = (cache as any).vector_relief_points;
    const flat = wanted.flat();
    expect([points.dtype, points.shape]).toEqual(["float64", [flat.length / 2, 2]]);
    expect(points.data).toBeInstanceOf(Float64Array);
    expect(flat.reduce((most, value, at) => Math.max(most, Math.abs(value - points.data[at])), 0)).toBeLessThanOrEqual(1e-9);
  }, 300_000);
});
