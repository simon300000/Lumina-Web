// SPDX-License-Identifier: AGPL-3.0-only
// Checks the files that Bambu Studio wrote in tools/slicer/bambu.sh. It only runs with
// LUMINA_BAMBU_STAGE=slice or LUMINA_BAMBU_STAGE=reopen, because the files are not committed.
//
// Rules, committed before Bambu Studio opened a model. Both the original's and Web's file must pass:
// - every run ends with exit status 0 and without a timeout, result.json says "Success.", and no plate
//   has a warning;
// - slice: each file has G-code with the expected 13 layers, colours, places, prime tower, printer, plate
//   and settings (these values follow from the model, not from a slicer). The model, materials, main
//   settings and layer ranges of the input are kept. The two G-code files are the same as defined in
//   support/gcode.ts, and the two projects and results as defined in support/sliced_3mf.ts. Bambu Studio may
//   print the patches of one tool in one layer in another order each time, so this order, the travels
//   and times that follow from it, and the progress lines (M73) are not compared (added later);
// - reopen: the saved project has lost nothing and gained no file or setting. It has the same meshes, and
//   both reopened projects are the same.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type GcodeExpectation, checkGcode, compareGcode, hasOtherPatchOrder, parseGcode } from "./support/gcode.ts";
import {
  GCODE_PATH, type SavedProject, compareInputWithSliced, compareReopened, compareResults, compareSlicedProjects,
  normalizeResult, readSavedProject,
} from "./support/sliced_3mf.ts";

const base = new URL("../../build/bambu/", import.meta.url);
const stage = process.env.LUMINA_BAMBU_STAGE;
const SOURCES = ["original", "web"] as const;

const read = (path: string): Buffer => readFileSync(new URL(path, base));
const project = (path: string): Promise<SavedProject> =>
  readSavedProject(new Blob([new Uint8Array(read(path))]));

// The model is at X 108 to 148 and Y 113 to 143. The base (0 to 1.2 mm) has one first layer of 0.08 mm and
// then the layer range of 0.16 mm; the colours (1.2 to 1.6 mm) have layers of 0.08 mm.
const heights = [0.08, ...Array<number>(7).fill(0.16), ...Array<number>(5).fill(0.08)];
let z = 0;
const layers = heights.map((height) => ({ z: (z = Number((z + height).toFixed(2))), height }));

const EXPECTED: GcodeExpectation = {
  version: "02.09.02.62",
  layers,
  tools: [
    { minX: 108, maxX: 148, minZ: 0, maxZ: 1.2 },
    { minX: 108, maxX: 128, minZ: 1.2, maxZ: 1.6 },
    { minX: 128, maxX: 148, minZ: 1.2, maxZ: 1.6 },
  ],
  bounds: { minX: 108, minY: 113, maxX: 148, maxY: 143 },
  edgeTolerance: 0.5,
  config: {
    printer_model: "Bambu Lab X1 Carbon",
    nozzle_diameter: "0.4",
    curr_bed_type: "Textured PEI Plate",
    filament_colour: "#FFFFFF;#0086D6;#EC008C",
    filament_type: "PLA;PLA;PLA",
    layer_height: "0.08",
    initial_layer_print_height: "0.08",
    enable_prime_tower: "1",
    prime_tower_width: "30",
    wipe_tower_x: "192",
    wipe_tower_y: "100.75",
  },
};

it("the expected layers end at the base and at the top", () => {
  expect(layers).toHaveLength(13);
  expect(layers[7]!.z).toBe(1.2);
  expect(layers[12]!.z).toBe(1.6);
});

function checkRun(name: string): string {
  expect(read(`runs/${name}/status.txt`).toString().trim(), name).toBe("0");
  expect(() => read(`runs/${name}/timeout.txt`), name).toThrow(/ENOENT/);
  const result = JSON.parse(read(`work/runs/${name}/output/result.json`).toString());
  expect({ code: result.return_code, text: result.error_string }, name).toEqual({ code: 0, text: "Success." });
  for (const plate of result.sliced_plates ?? []) expect(plate.warning_message ?? "", name).toBe("");
  return normalizeResult(read(`work/runs/${name}/output/result.json`).toString());
}

describe.runIf(stage === "slice")("sliced by Bambu Studio", () => {
  it("both files are correct and the same", async () => {
    const results = SOURCES.map((source) => checkRun(`slice-${source}`));
    const projects: SavedProject[] = [];
    const gcodes = [];
    for (const source of SOURCES) {
      const input = await project(`input/${source}.3mf`);
      const sliced = await project(`work/runs/slice-${source}/output/sliced.3mf`);
      expect(sliced.files.has(GCODE_PATH), source).toBe(true);
      const gcode = parseGcode(Buffer.from(sliced.files.get(GCODE_PATH)!).toString("utf8"), 3);
      expect(checkGcode(gcode, EXPECTED), source).toEqual([]);
      expect(compareInputWithSliced(input, sliced), source).toEqual([]);
      projects.push(sliced);
      gcodes.push(gcode);
      console.log(source, {
        layers: gcode.layers.length, toolChanges: gcode.toolChanges.length,
        extrusion: Object.fromEntries(gcode.extrusion), lines: gcode.lines.length,
        sameBytes: gcodes.length === 2 && gcodes[0]!.lines.join("\n") === gcode.lines.join("\n"),
      });
    }
    expect(compareGcode(gcodes[0]!, gcodes[1]!)).toEqual([]);
    const otherOrder = hasOtherPatchOrder(gcodes[0]!, gcodes[1]!);
    expect(compareSlicedProjects(projects[0]!, projects[1]!, otherOrder)).toEqual([]);
    expect(compareResults(results[0]!, results[1]!, otherOrder)).toEqual([]);
  });
});

describe.runIf(stage === "reopen")("opened and saved again by Bambu Studio", () => {
  it("nothing is lost or added", async () => {
    const results = SOURCES.map((source) => checkRun(`reopen-${source}`));
    const projects: SavedProject[] = [];
    for (const source of SOURCES) {
      const sliced = await project(`work/runs/slice-${source}/output/sliced.3mf`);
      const reopened = await project(`work/runs/reopen-${source}/output/reopened.3mf`);
      expect(compareReopened(sliced, reopened), source).toEqual([]);
      projects.push(reopened);
    }
    expect(compareSlicedProjects(projects[0]!, projects[1]!)).toEqual([]);
    expect(results[0]).toBe(results[1]);
  });
});
