// SPDX-License-Identifier: AGPL-3.0-only
// Checks that the G-code comparison finds wrong heights, tool changes, amounts, materials, order and
// settings. The small text below is made up; it only follows the format of Bambu Studio.
import { describe, expect, it } from "vitest";
import { type GcodeExpectation, checkGcode, compareGcode, parseGcode } from "./support/gcode.ts";

const VERSION = "02.09.02.62";

/** One line around each rectangle, and a short line in the prime tower. */
function printed(tool: number, box: number[], feature = "Outer wall"): string {
  const [x0, y0, x1, y1] = box as [number, number, number, number];
  return [
    `T${tool}`, "; FEATURE: Prime tower", "G1 X200 Y100", "G1 X210 Y100 E.5",
    `; FEATURE: ${feature}`, `G1 X${x0} Y${y0} F3000`, `G1 X${x1} Y${y0} E1.23456 F1200`,
    `G1 X${x1} Y${y1} E.5`, `G2 X${x0} Y${y1} I-1.5 J.25 E.75`, `G1 X${x0} Y${y0} E.5`, "G1 E-.8 F1800",
  ].join("\n");
}

const layer = (z: number, height: number, ...parts: string[]): string =>
  ["; CHANGE_LAYER", `; Z_HEIGHT: ${z}`, `; LAYER_HEIGHT: ${height}`, `G1 Z${z} F500`, ...parts].join("\n");

const GOOD = `; HEADER_BLOCK_START
; BambuStudio ${VERSION}
; model printing time: 1m 2s; total estimated time: 8m 2s
; total layer number: 3
; total filament length [mm] : 10.00,20.00,30.00
; HEADER_BLOCK_END

; CONFIG_BLOCK_START
; filament_colour = #FFFFFF;#0086D6;#EC008C
; layer_height = 0.08
; CONFIG_BLOCK_END

; EXECUTABLE_BLOCK_START
M73 P0 R8
T1000
T255
; FEATURE: Custom
G1 X0 Y0 E5
${layer(0.08, 0.08, printed(0, [0, 0, 40, 30]))}
${layer(0.24, 0.16, printed(0, [0, 0, 40, 30], "Internal solid infill"))}
${layer(0.32, 0.0799999, printed(1, [0, 0, 20, 30]), printed(2, [20, 0, 40, 30], "Top surface"))}
; EXECUTABLE_BLOCK_END
`;

const EXPECTED: GcodeExpectation = {
  version: VERSION,
  layers: [{ z: 0.08, height: 0.08 }, { z: 0.24, height: 0.16 }, { z: 0.32, height: 0.08 }],
  tools: [
    { minX: 0, maxX: 40, minZ: 0, maxZ: 0.24 },
    { minX: 0, maxX: 20, minZ: 0.24, maxZ: 0.32 },
    { minX: 20, maxX: 40, minZ: 0.24, maxZ: 0.32 },
  ],
  bounds: { minX: 0, minY: 0, maxX: 40, maxY: 30 },
  edgeTolerance: 0.5,
  config: { filament_colour: "#FFFFFF;#0086D6;#EC008C", layer_height: "0.08" },
};

const compare = (text: string): string[] => compareGcode(parseGcode(GOOD, 3), parseGcode(text, 3));
const check = (text: string): string[] => checkGcode(parseGcode(text, 3), EXPECTED);

/** Replace exactly one part (the first, or the last), so that a typing error cannot hide a test. */
function change(from: string, to: string, last = false): string {
  const index = last ? GOOD.lastIndexOf(from) : GOOD.indexOf(from);
  if (index < 0) throw new Error(`not found: ${from}`);
  return GOOD.slice(0, index) + to + GOOD.slice(index + from.length);
}

describe("G-code comparison", () => {
  it("reads the parts of a file", () => {
    const gcode = parseGcode(GOOD, 3);
    expect(gcode.layers.map(({ z }) => z)).toEqual([0.08, 0.24, 0.32]);
    // T1000 and T255 are not filaments.
    expect(gcode.toolChanges).toEqual([
      { layer: 0, tool: 0 }, { layer: 1, tool: 0 }, { layer: 2, tool: 1 }, { layer: 2, tool: 2 },
    ]);
    expect(gcode.extrusion.get("-1/Custom")).toBe(5);
    expect(gcode.extrusion.get("2/Top surface")).toBeCloseTo(1.23456 + 0.5 + 0.75 + 0.5 - 0.8, 10);
    expect(gcode.segments.filter(({ tool }) => tool === 1)).toHaveLength(5);
    expect(gcode.config.get("layer_height")).toBe("0.08");
    expect(gcode.header.get("total layer number")).toBe("3");
    expect(gcode.header.get("total filament length [mm]")).toBe("10.00,20.00,30.00");
  });

  it("accepts the same file, and moves that differ by one printed unit", () => {
    expect(compare(GOOD)).toEqual([]);
    expect(check(GOOD)).toEqual([]);
    expect(compare(change("G1 X40 Y0 E1.23456 F1200", "G1 X40.001 Y0 E1.23457 F1200"))).toEqual([]);
    expect(compare(change("I-1.5 J.25", "I-1.501 J.251"))).toEqual([]);
  });

  it.each([
    ["coordinate", change("G1 X40 Y0 E1.23456 F1200", "G1 X40.002 Y0 E1.23456 F1200")],
    ["arc centre", change("I-1.5 J.25", "I-1.5 J.252")],
    ["height of a move", change("G1 Z0.24 F500", "G1 Z0.242 F500")],
    ["amount", change("E1.23456", "E1.23458")],
    ["speed", change("F1200", "F1201")],
    ["missing parameter", change("G1 X40 Y0 E1.23456 F1200", "G1 X40 E1.23456 F1200")],
    ["order of parameters", change("G1 X40 Y0 E1.23456", "G1 Y0 X40 E1.23456")],
    ["move instead of an arc", change("G2 X0 Y30 I-1.5 J.25", "G3 X0 Y30 I-1.5 J.25")],
    ["comment after a move", change("G1 X40 Y0 E1.23456 F1200", "G1 X40 Y0 E1.23456 F1200 ; wipe")],
    ["layer height", change("; LAYER_HEIGHT: 0.16", "; LAYER_HEIGHT: 0.2")],
    ["tool", change("T2\n", "T1\n")],
    ["feature", change("; FEATURE: Top surface", "; FEATURE: Outer wall")],
    ["colour", change("#0086D6", "#EC008C")],
    ["setting", change("; layer_height = 0.08", "; layer_height = 0.12")],
    ["missing setting", change("; layer_height = 0.08\n", "")],
    ["time", change("1m 2s", "1m 3s")],
    ["filament length in the header", change("20.00", "20.01")],
    ["version", change(VERSION, "02.09.02.63")],
    ["missing line", change("G1 X40 Y30 E.5\n", "")],
    ["added line", change("M73 P0 R8\n", "M73 P0 R8\nM400\n")],
    ["order of lines", change("T1000\nT255", "T255\nT1000")],
    ["order of colours", GOOD.replace(
      `${printed(1, [0, 0, 20, 30])}\n${printed(2, [20, 0, 40, 30], "Top surface")}`,
      `${printed(2, [20, 0, 40, 30], "Top surface")}\n${printed(1, [0, 0, 20, 30])}`,
    )],
  ])("finds a different %s", (_name, text) => {
    expect(text).not.toBe(GOOD);
    expect(compare(text)).not.toEqual([]);
  });

  it("ignores the progress lines", () => {
    expect(compare(change("M73 P0 R8", "M73 P0 R9"))).toEqual([]);
    expect(compare(change("M73 P0 R8\nT1000", "T1000\nM73 P0 R8"))).toEqual([]);
    expect(compare(change("M73 P0 R8\n", ""))).toEqual([]);
  });

  describe("patches of one tool in one layer", () => {
    /** Travels, retractions and wipes depend on the patch that was printed before. */
    const patch = (x: number, hop: number, options: { e?: string; speed?: number; start?: number; accel?: number } = {}): string => [
      `G1 X${x + hop} Y5 Z.4 F9000`, `G1 X${options.start ?? x} Y0 Z.4`, "G1 Z.08", "G1 E.8 F1800",
      `G1 F${options.speed ?? 1200}`, `M204 S${options.accel ?? 5000}`,
      `G1 X${x + 4} Y0 E${options.e ?? ".1"}`, `G1 X${x + 4} Y4 E.1`, `G1 X${x} Y4 E.1`,
      "; WIPE_START", "M204 S10000", `G1 X${x + hop / 10} Y4 E-.76`, "; WIPE_END", "G1 E-.04 F1800",
    ].join("\n");
    const tower = (x: number): string => `; FEATURE: Prime tower\nG1 X${x} Y100 F9000\nG1 X${x + 9} Y100 E.5`;
    const file = (patches: string[], { towers = [200, 220], time = "8m 2s", fan = "M106 S9", tail = "" } = {}): string => GOOD
      .replace("8m 2s", time)
      .replace("; EXECUTABLE_BLOCK_END", `${layer(0.4, 0.08, "T0", ...towers.map(tower), "; OBJECT_ID: 1", "; FEATURE: Outer wall",
        ...patches, fan, tail, "T1", tower(240))}\n; EXECUTABLE_BLOCK_END`);
    const [a, b, c] = [patch(0, 3), patch(10, -5), patch(20, 1)];
    const first = file([a, b, c]);
    const differences = (text: string): string[] => compareGcode(parseGcode(first, 3), parseGcode(text, 3));

    it("may be in another order, with other travels, wipes and total time", () => {
      expect(differences(file([patch(20, 7), patch(0, -2), patch(10, 4)], { time: "8m 3s" }))).toEqual([]);
    });

    it.each([
      ["amount", file([c, a, patch(10, -5, { e: ".101" })])],
      ["speed", file([c, a, patch(10, -5, { speed: 1300 })])],
      ["acceleration", file([c, a, patch(10, -5, { accel: 6000 })])],
      ["start", file([c, a, patch(10, -5, { start: 11 })])],
      ["feature", file([c, a, `; FEATURE: Top surface\n${b}`])],
      ["missing patch", file([c, a])],
      ["repeated patch", file([c, a, a])],
      ["direction", file([c, a, b!.replace("G1 X14 Y0 E.1\nG1 X14 Y4 E.1", "G1 X14 Y4 E.1\nG1 X14 Y0 E.1")])],
      ["fan line", file([c, a, b], { fan: "M106 S10" })],
      ["order in the prime tower", file([c, a, b], { towers: [220, 200] })],
      ["much longer time", file([c, a, b], { time: "9m 2s" })],
      ["layer", file([a, b], { tail: "" }).replace("; EXECUTABLE_BLOCK_END", `${layer(0.48, 0.08, "; OBJECT_ID: 1", "; FEATURE: Outer wall", c)}\n; EXECUTABLE_BLOCK_END`)],
      ["time in the same order", file([a, b, c], { time: "8m 3s" })],
      ["travel in the same order", file([patch(0, 4), b, c])],
    ])("still finds a different %s", (_name, text) => {
      expect(differences(text)).not.toEqual([]);
    });
  });

  it("finds many small differences in the same direction", () => {
    // Each move is inside its limit, but the sum is not.
    const moves = (extra: string): string => GOOD.replace(
      "G1 X40 Y30 E.5", `${"G1 X39 Y30 E.00010\nG1 X40 Y30 E.00010\n".replaceAll("10", extra).repeat(500)}G1 X40 Y30 E.5`,
    );
    const differences = compareGcode(parseGcode(moves("10"), 3), parseGcode(moves("11"), 3));
    expect(differences).toHaveLength(1);
    expect(differences[0]).toMatch(/^extrusion of 0\/Outer wall/);
  });

  it.each([
    ["layer height", change("; LAYER_HEIGHT: 0.16", "; LAYER_HEIGHT: 0.2"), /^layer 2/],
    ["layer Z", change("; Z_HEIGHT: 0.24", "; Z_HEIGHT: 0.28"), /^layer 2/],
    ["missing layer", change("; CHANGE_LAYER\n; Z_HEIGHT: 0.32\n; LAYER_HEIGHT: 0.0799999\n", ""), /number of layers: 2/],
    ["total in the header", change("total layer number: 3", "total layer number: 4"), /total layer number/],
    ["version", change(VERSION, "02.09.02.63"), /not made by/],
    ["colour", change("#0086D6", "#0086D7"), /filament_colour/],
    ["colour in the other half", change("G1 X20 Y0 F3000", "G1 X10 Y0 F3000", true), /^tool 2 prints Top surface at X 10/],
    ["colour in the base", change("T0\n", "T1\n"), /^tool 1 prints Outer wall/],
    ["base colour on top", change("T1\n", "T0\n"), /^tool 0 prints Outer wall/],
    ["missing colour", change("T2\n", "T1\n"), /^tool 2 prints nothing of the model/],
    ["size of the model", GOOD.replaceAll("X40 ", "X41 "), /^bounds of the model/],
    ["prime tower", GOOD.replaceAll("Prime tower", "Skirt"), /prints nothing of the prime tower/],
  ])("checks one file for its %s", (_name, text, message) => {
    expect(text).not.toBe(GOOD);
    expect(check(text).some((problem) => message.test(problem)), check(text).join("\n")).toBe(true);
  });

  it("reads indented tool changes and moves with several spaces", () => {
    const text = change("T0\n", "    T0\n").replace("G1 X210 Y100 E.5", "G1  X210 Y100  E.5");
    expect(check(text)).toEqual([]);
    const gcode = parseGcode(text, 3);
    expect(gcode.toolChanges[0]).toEqual({ layer: 0, tool: 0 });
    expect(gcode.segments.filter(({ feature }) => feature === "Prime tower")).toHaveLength(4);
    expect(compare(text.replace("G1  X210 Y100  E.5", "G1  X210 Y100  E.6"))).not.toEqual([]);
    expect(compare(text)).not.toEqual([]);
  });

  it("subtracts the extruder offset from the expected positions", () => {
    const shifted = GOOD.replaceAll(/ Y(\d+)/g, (_, y: string) => ` Y${Number(y) - 2}`)
      .replace("; layer_height = 0.08", "; extruder_offset = 0x2\n; layer_height = 0.08");
    expect(check(shifted)).toEqual([]);
    // Without the offset the same positions are outside the model.
    expect(check(shifted.replace("extruder_offset = 0x2", "extruder_offset = 0x0")).join())
      .toMatch(/bounds of the model/);
    expect(check(GOOD.replace("; layer_height = 0.08", "; extruder_offset = 0x2\n; layer_height = 0.08")).join())
      .toMatch(/bounds of the model/);
  });

  it("requires a tool change in a layer with two colours", () => {
    const text = change("T1\n", "").replace("T2\n", "");
    expect(check(text)).toContain("layer 3: no tool change");
  });
});
