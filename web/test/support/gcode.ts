// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reads and compares Bambu Studio G-code. The rules were written before any G-code was made. The names of
 * the marks and features are those in the source of Bambu Studio v02.09.02.62.
 *
 * `compareGcode`: every line, in order, must be the same text, including comments, settings, features,
 * tool changes and times. Nothing is ignored: this version writes no date into the file. There is one
 * exception: in G0 to G3 moves, X, Y, Z, I and J may differ by 0.001 mm and E by 0.00001 mm, which is one
 * unit in the last printed digit. The command, its parameters and F must still be the same. The length of
 * filament that each tool extrudes in each feature may differ by 0.01 %.
 *
 * Added later, because Bambu Studio itself does not repeat them when it slices one file again:
 * - M73 lines, which only show the progress, are left out;
 * - the patches that one tool prints in one layer may be in another order. A patch is what is extruded
 *   between two travels. Its start, moves, amounts, speeds, acceleration, feature, width and height must
 *   be the same, and the travels, retractions and wipes around the patches then differ too. Only if such
 *   an order is different, the estimated total time may differ by 0.1 %. The order of the layers, tools
 *   and all other lines, and everything of the prime tower except the wipe before it, stay strict.
 */
export const COORDINATE_TOLERANCE_MM = 0.001;
export const EXTRUSION_TOLERANCE_MM = 0.00001;
export const TOTAL_EXTRUSION_RELATIVE_TOLERANCE = 1e-4;
/** Covers the binary rounding of decimal numbers such as 0.001. */
const ROUNDING = 1e-9;

export interface Layer {
  z: number;
  height: number;
}

/** An extruding move that changes X or Y. Arcs are only known by their end points. */
export interface Segment {
  layer: number;
  z: number;
  tool: number;
  feature: string;
  from: [x: number, y: number];
  to: [x: number, y: number];
}

export interface Gcode {
  lines: string[];
  /** `; key: value` lines of the header. */
  header: Map<string, string>;
  /** `; key = value` lines of the settings. */
  config: Map<string, string>;
  layers: Layer[];
  /** Every tool selection with the layer (from 0, or -1 before the first). */
  toolChanges: { layer: number; tool: number }[];
  /** Net length of filament, by `tool/feature`. */
  extrusion: Map<string, number>;
  segments: Segment[];
}

// Bambu Studio writes some moves with two spaces, such as `G1  X197.505 Y101.291  E0.0482 F1782`.
const MOVE = /^G([0-3])((?: +[XYZIJEF]-?(?:\d+\.?\d*|\.\d+))+)$/;

function parseMove(line: string): { command: string; values: Map<string, string> } | null {
  const code = line.split(";", 1)[0]!.trimEnd();
  const match = MOVE.exec(code);
  if (!match) return null;
  const values = new Map(match[2]!.trim().split(/ +/).map((word) => [word[0]!, word.slice(1)]));
  return { command: `G${match[1]}`, values };
}

const comment = (line: string): string => (line.includes(";") ? line.slice(line.indexOf(";")) : "");

/** `toolCount` limits tools to the filaments, because Bambu also uses T255 and T1000 for other things. */
export function parseGcode(text: string, toolCount: number): Gcode {
  const result: Gcode = {
    lines: text.replace(/\r\n/g, "\n").split("\n"),
    header: new Map(), config: new Map(), layers: [], toolChanges: [], extrusion: new Map(), segments: [],
  };
  let section = "";
  let tool = -1;
  let feature = "";
  let x = NaN;
  let y = NaN;
  let z = NaN;
  let pendingZ: number | null = null;
  for (const line of result.lines) {
    const block = /^; (HEADER|CONFIG|EXECUTABLE)_BLOCK_(START|END)$/.exec(line);
    if (block) {
      section = block[2] === "START" ? block[1]! : "";
      continue;
    }
    if (section === "HEADER") {
      const entry = /^; ([^:]+?) ?: ?(.*)$/.exec(line);
      if (entry) result.header.set(entry[1]!, entry[2]!);
      continue;
    }
    if (section === "CONFIG") {
      const entry = /^; (\S+) = ?(.*)$/.exec(line);
      if (entry) result.config.set(entry[1]!, entry[2]!);
      continue;
    }
    if (section !== "EXECUTABLE") continue;

    const height = /^; Z_HEIGHT: (\S+)$/.exec(line);
    const layerHeight = /^; LAYER_HEIGHT: (\S+)$/.exec(line);
    const featureName = /^; FEATURE: (.+)$/.exec(line);
    // The start G-code selects the first filament with an indented `    T0`.
    const toolLine = /^\s*T(\d+)\s*(?:;.*)?$/.exec(line);
    if (height) pendingZ = Number(height[1]);
    else if (layerHeight && pendingZ !== null) {
      result.layers.push({ z: pendingZ, height: Number(layerHeight[1]) });
      pendingZ = null;
    } else if (featureName) feature = featureName[1]!;
    else if (toolLine && Number(toolLine[1]) < toolCount) {
      tool = Number(toolLine[1]);
      result.toolChanges.push({ layer: result.layers.length - 1, tool });
    } else {
      const move = parseMove(line);
      if (!move) continue;
      const number = (name: string, fallback: number): number =>
        (move.values.has(name) ? Number(move.values.get(name)) : fallback);
      const nextX = number("X", x);
      const nextY = number("Y", y);
      z = number("Z", z);
      const extruded = number("E", 0);
      if (extruded !== 0) {
        const key = `${tool}/${feature}`;
        result.extrusion.set(key, (result.extrusion.get(key) ?? 0) + extruded);
      }
      if (extruded > 0 && (nextX !== x || nextY !== y)) {
        result.segments.push({
          layer: result.layers.length - 1, z, tool, feature, from: [x, y], to: [nextX, nextY],
        });
      }
      x = nextX;
      y = nextY;
    }
  }
  return result;
}

function compareMoves(first: string, second: string): boolean {
  const a = parseMove(first);
  const b = parseMove(second);
  if (!a || !b || a.command !== b.command || comment(first) !== comment(second)) return false;
  if ([...a.values.keys()].join() !== [...b.values.keys()].join()) return false;
  return [...a.values].every(([name, value]) => {
    const other = b.values.get(name)!;
    if (name === "F") return value === other;
    const tolerance = name === "E" ? EXTRUSION_TOLERANCE_MM : COORDINATE_TOLERANCE_MM;
    return Math.abs(Number(value) - Number(other)) <= tolerance + ROUNDING;
  });
}

/** The lines without M73, split where a layer or a tool starts. */
function splitVisits(lines: readonly string[]): string[][] {
  const visits: string[][] = [[]];
  let executable = false;
  for (const line of lines) {
    if (/^M73 /.test(line)) continue;
    if (line === "; EXECUTABLE_BLOCK_START") executable = true;
    if (executable && (line === "; CHANGE_LAYER" || /^\s*T\d+\s*(?:;.*)?$/.test(line))) visits.push([]);
    visits.at(-1)!.push(line);
  }
  return visits;
}

const NOT_MODEL = new Set(["Prime tower", "Brim", "Skirt", "Custom", "Flush", ""]);

interface Patches {
  /** Start and context first, then the moves. The context of a move is in front of it if it changes. */
  patches: string[][];
  /** Every line that does not depend on the order of the patches. */
  rest: string[];
}

const STATE = /^(; FEATURE: |; LINE_WIDTH: |; LAYER_HEIGHT: |M204 )/;

/** Separates the patches of the model in each visit. The state of the printer goes on from visit to visit. */
function readPatches(visits: readonly string[][]): Patches[] {
  const state = new Map<string, string>();
  const at = new Map<string, string>();
  return visits.map((lines) => {
    const patches: string[][] = [];
    const rest: string[] = [];
    let patch: string[] | null = null;
    let context = "";
    let model = false;
    let wiping = false;
    for (const line of lines) {
      if (line === "; WIPE_START") wiping = true;
      const move = parseMove(line);
      const start = [...at.values()].join(" ");
      for (const name of ["X", "Y", "Z"]) if (move?.values.has(name)) at.set(name, name + move.values.get(name));
      if (move?.values.has("F")) state.set("F", move.values.get("F")!);
      const setting = STATE.exec(line);
      if (setting) state.set(setting[1]!, line);
      if (line.startsWith("; OBJECT_ID: ")) model = true;
      else if (line.startsWith("; FEATURE: ")) model = !NOT_MODEL.has(line.slice(11));
      if (wiping) {
        if (line === "; WIPE_END") wiping = false;
        patch = null;
        continue;
      }
      if (!model || (!move && !setting)) {
        rest.push(line);
        continue;
      }
      if (!move) continue;
      const place = move.values.has("X") || move.values.has("Y");
      if (!place || !(Number(move.values.get("E") ?? 0) > 0)) {
        if (place || move.values.has("E")) patch = null; // a travel or a retraction
        continue;
      }
      if (!patch) {
        patches.push(patch = [`start ${start}`]);
        context = "";
      }
      const now = [...state].sort().map(([key, value]) => (key === "F" ? `F${value}` : value)).join(" ");
      if (now !== context) patch.push(context = now);
      patch.push(line.replace(/ +F[\d.]+/, ""));
    }
    return { patches, rest };
  });
}

const sameLines = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((line, index) => line === b[index] || compareMoves(line, b[index]!));

/** Removes the patches that are in both lists, and returns what is left of each. */
function unmatchedPatches(a: readonly string[][], b: readonly string[][]): [string[][], string[][]] {
  const byText = new Map<string, number>();
  for (const patch of b) byText.set(patch.join("\n"), (byText.get(patch.join("\n")) ?? 0) + 1);
  const take = (patch: string[]): boolean => {
    const count = byText.get(patch.join("\n")) ?? 0;
    if (count) byText.set(patch.join("\n"), count - 1);
    return count > 0;
  };
  const left = a.filter((patch) => !take(patch));
  const right = b.filter(take);
  // The start is compared like a move, so it may also differ by one printed unit.
  const asMove = (patch: string[]): string[] => [patch[0]!.replace("start", "G1"), ...patch.slice(1)];
  for (let index = left.length - 1; index >= 0; index -= 1) {
    const other = right.findIndex((patch) => sameLines(asMove(left[index]!), asMove(patch)));
    if (other >= 0) {
      left.splice(index, 1);
      right.splice(other, 1);
    }
  }
  return [left, right];
}

const TIMES = /^; model printing time: .*; total estimated time: .*$/;
const seconds = (text: string): number =>
  [...text.matchAll(/(\d+)([dhms])/g)].reduce((sum, [, count, unit]) =>
    sum + Number(count) * { d: 86400, h: 3600, m: 60, s: 1 }[unit as "d" | "h" | "m" | "s"], 0);
/** Two estimated times in seconds of the same patches in another order. */
export const closeTimes = (a: number, b: number): boolean => Math.abs(a - b) <= 1 + 0.001 * Math.max(a, b);

function sameButTimes(a: string, b: string): boolean {
  if (!TIMES.test(a) || !TIMES.test(b)) return false;
  const [x, y] = [a, b].map((line) => line.split("; ").slice(1).map(seconds));
  return x!.every((value, index) => closeTimes(value, y![index]!));
}

/** Whether the same patches are printed in another order in some layer. Other differences are not looked at. */
export function hasOtherPatchOrder(first: Gcode, second: Gcode): boolean {
  const [a, b] = [first, second].map((gcode) => readPatches(splitVisits(gcode.lines)));
  return a!.length === b!.length && a!.some(({ patches }, index) => {
    const other = b![index]!.patches;
    return patches.length === other.length && patches.some((patch, i) => !sameLines(patch.slice(1), other[i]!.slice(1))) &&
      unmatchedPatches(patches, other).every((left) => left.length === 0);
  });
}

/** The first differences, or an empty list. */
export function compareGcode(first: Gcode, second: Gcode, limit = 20): string[] {
  const differences: string[] = [];
  const [visitsA, visitsB] = [splitVisits(first.lines), splitVisits(second.lines)];
  if (hasOtherPatchOrder(first, second)) {
    const [patchesA, patchesB] = [readPatches(visitsA), readPatches(visitsB)];
    visitsA.forEach((lines, index) => {
      if (differences.length >= limit || sameLines(lines, visitsB[index]!)) return;
      const [x, y] = [patchesA[index]!, patchesB[index]!];
      const [left, right] = unmatchedPatches(x.patches, y.patches);
      const name = `part ${index} (${lines[0]})`;
      for (const patch of left) differences.push(`${name}: only in the first: ${patch.slice(0, 3).join(" | ")}`);
      for (const patch of right) differences.push(`${name}: only in the second: ${patch.slice(0, 3).join(" | ")}`);
      if (x.rest.length !== y.rest.length) differences.push(`${name}: ${x.rest.length} and ${y.rest.length} other lines`);
      x.rest.forEach((line, i) => {
        const other = y.rest[i];
        if (other === undefined || line === other || compareMoves(line, other) || sameButTimes(line, other)) return;
        differences.push(`${name}: ${line} | ${other}`);
      });
    });
    differences.splice(limit);
    return [...differences, ...compareExtrusion(first, second)];
  }
  const [a, b] = [visitsA.flat(), visitsB.flat()];
  if (a.length !== b.length) differences.push(`number of lines: ${a.length} and ${b.length}`);
  for (let index = 0; index < Math.min(a.length, b.length) && differences.length < limit; index += 1) {
    if (a[index] !== b[index] && !compareMoves(a[index]!, b[index]!)) {
      differences.push(`line ${index + 1} without M73: ${a[index]} | ${b[index]}`);
    }
  }
  return [...differences, ...compareExtrusion(first, second)];
}

function compareExtrusion(first: Gcode, second: Gcode): string[] {
  const differences: string[] = [];
  for (const key of new Set([...first.extrusion.keys(), ...second.extrusion.keys()])) {
    const x = first.extrusion.get(key);
    const y = second.extrusion.get(key);
    if (
      x === undefined || y === undefined ||
      Math.abs(x - y) > TOTAL_EXTRUSION_RELATIVE_TOLERANCE * Math.max(Math.abs(x), Math.abs(y)) + ROUNDING
    ) {
      differences.push(`extrusion of ${key}: ${x} and ${y}`);
    }
  }
  return differences;
}

export interface GcodeExpectation {
  version: string;
  layers: Layer[];
  /** In the order of the filaments: where each colour is allowed, in millimetres. */
  tools: { minX: number; maxX: number; minZ: number; maxZ: number }[];
  /** The printed model without brim, skirt and prime tower. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** How far the centre of a line may be from the edge of the model. */
  edgeTolerance: number;
  config: Record<string, string>;
}

/** Compare one file with values that do not come from a slicer. */
export function checkGcode(gcode: Gcode, expected: GcodeExpectation): string[] {
  const problems: string[] = [];
  if (gcode.lines.filter((line) => line === `; BambuStudio ${expected.version}`).length !== 1) {
    problems.push(`not made by BambuStudio ${expected.version}`);
  }
  if (gcode.header.get("total layer number") !== String(expected.layers.length)) {
    problems.push(`total layer number: ${gcode.header.get("total layer number")}`);
  }
  if (gcode.layers.length !== expected.layers.length) {
    problems.push(`number of layers: ${gcode.layers.length}, expected ${expected.layers.length}`);
  }
  expected.layers.forEach((layer, index) => {
    const actual = gcode.layers[index];
    if (
      !actual || Math.abs(actual.z - layer.z) > COORDINATE_TOLERANCE_MM + ROUNDING ||
      Math.abs(actual.height - layer.height) > COORDINATE_TOLERANCE_MM + ROUNDING
    ) {
      problems.push(`layer ${index + 1}: ${JSON.stringify(actual)}, expected ${JSON.stringify(layer)}`);
    }
  });

  for (const [key, value] of Object.entries(expected.config)) {
    if (gcode.config.get(key) !== value) problems.push(`${key} = ${gcode.config.get(key)}, expected ${value}`);
  }

  // G-code positions are model positions minus the extruder offset (0x2 for the X1 Carbon).
  const [offsetX, offsetY] = (gcode.config.get("extruder_offset") ?? "0x0").split(";")[0]!.split("x").map(Number);
  const model = gcode.segments.filter((segment) => segment.layer >= 0 && !NOT_MODEL.has(segment.feature));
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  const reported = new Set<string>();
  for (const { layer, tool, feature, from, to } of model) {
    const region = expected.tools[tool];
    const z = gcode.layers[layer]!.z;
    for (const [x, y] of [from, to]) {
      bounds[0] = Math.min(bounds[0]!, x);
      bounds[1] = Math.min(bounds[1]!, y);
      bounds[2] = Math.max(bounds[2]!, x);
      bounds[3] = Math.max(bounds[3]!, y);
      const inside = region && x + offsetX! >= region.minX - expected.edgeTolerance &&
        x + offsetX! <= region.maxX + expected.edgeTolerance && z > region.minZ + ROUNDING && z <= region.maxZ + ROUNDING +
          COORDINATE_TOLERANCE_MM;
      const key = `${tool}/${feature}/${layer}`;
      if (!inside && !reported.has(key)) {
        reported.add(key);
        problems.push(`tool ${tool} prints ${feature} at X ${x}, Y ${y} in the layer at Z ${z}`);
      }
    }
  }
  const limits = [
    expected.bounds.minX - offsetX!, expected.bounds.minY - offsetY!,
    expected.bounds.maxX - offsetX!, expected.bounds.maxY - offsetY!,
  ];
  if (!bounds.every((value, index) => Math.abs(value - limits[index]!) <= expected.edgeTolerance)) {
    problems.push(`bounds of the model: ${bounds.join(", ")}, expected ${limits.join(", ")}`);
  }

  expected.tools.forEach((_, tool) => {
    if (!model.some((segment) => segment.tool === tool)) problems.push(`tool ${tool} prints nothing of the model`);
    if (!gcode.segments.some((segment) => segment.tool === tool && segment.feature === "Prime tower")) {
      problems.push(`tool ${tool} prints nothing of the prime tower`);
    }
    if (!gcode.toolChanges.some((change) => change.tool === tool)) problems.push(`tool ${tool} is never selected`);
  });
  // In each layer with both colours, every colour is printed, and the material changes at least once.
  expected.layers.forEach((layer, index) => {
    const colors = expected.tools.flatMap((region, tool) =>
      (layer.z > region.minZ + ROUNDING && layer.z <= region.maxZ + ROUNDING ? [tool] : []));
    const printed = new Set(model.filter((segment) => segment.layer === index).map((segment) => segment.tool));
    if (colors.some((tool) => !printed.has(tool))) {
      problems.push(`layer ${index + 1}: printed with ${[...printed].join()}, expected ${colors.join()}`);
    }
    const changes = gcode.toolChanges.filter((change) => change.layer === index).length;
    if (colors.length > 1 && changes === 0) problems.push(`layer ${index + 1}: no tool change`);
  });
  return problems;
}
