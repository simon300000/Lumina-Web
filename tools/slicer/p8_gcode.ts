// SPDX-License-Identifier: AGPL-3.0-only
// Measures the toolpaths of the P8 samples that tools/slicer/bambu.sh sliced. It uses coordinates, extruded
// lengths and tool commands; the feature names of the slicer are only printed next to them.
//
//   node tools/slicer/p8_gcode.ts <name>...       print the layers and check them (name without `p8-`)
//   node tools/slicer/p8_gcode.ts same <a> <b>    compare two G-code files line by line
//
// Everything outside the outline of the model (prime tower, brim, purging) is separated by position.
import { execFileSync } from "node:child_process";

const base = new URL("../../build/bambu/", import.meta.url).pathname;
const LAYER = 0.08;
const EPSILON = 0.0015;
const FILAMENT_AREA = Math.PI * (1.75 / 2) ** 2;

interface Box { tool: number; min: number[]; max: number[] }
interface Move { z: number; tool: number; feature: string; from: number[]; to: number[]; e: number }

const unzip = (file: string, entry: string): string =>
  execFileSync("/usr/bin/unzip", ["-p", file, entry], { maxBuffer: 2 ** 30 }).toString("utf8");
const gcodeOf = (name: string): string =>
  unzip(`${base}work/runs/slice-p8-${name}/output/sliced.3mf`, "Metadata/plate_1.gcode");
const round = (value: number, digits = 2): number => Number(value.toFixed(digits));
const times = (count: number, height: number): number[] => Array<number>(count).fill(height);

/** The layer heights that follow from the design of the sample: 1.6 mm backing, 5 colour layers, coating. */
function expectedHeights(name: string): number[] {
  const coat = Number(/coating-([\d.]+)$/.exec(name)?.[1] ?? 0);
  const film = coat ? [coat] : [];
  if (name.endsWith("separate-model")) return times(5, LAYER);
  if (name.endsWith("separate-backing")) return times(20, LAYER);
  if (name.includes("double")) return [...film, ...times(30, LAYER), ...film];
  if (name.startsWith("down")) return [...film, ...times(5, LAYER), ...times(8, 0.2)];
  return [...times(8, 0.2), ...times(5, LAYER), ...film];
}

/** The boxes of the input meshes (8 vertices each) with the filament slot of their part. */
function readBoxes(name: string): Box[] {
  const file = `${base}input/p8-${name}.3mf`;
  if (/transform=/.test(unzip(file, "3D/3dmodel.model"))) throw new Error("transforms are not supported");
  const settings = unzip(file, "Metadata/model_settings.config");
  const tools = new Map([...settings.matchAll(/<part id="(\d+)"[\s\S]*?key="extruder" value="(\d+)"[\s\S]*?<\/part>/g)]
    .map((match) => [match[1]!, Number(match[2]) - 1]));
  const boxes: Box[] = [];
  for (const object of unzip(file, "3D/Objects/object_1.model").matchAll(/<object id="(\d+)"[\s\S]*?<\/object>/g)) {
    const points = [...object[0].matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"/g)]
      .map((match) => [Number(match[1]), Number(match[2]), Number(match[3])]);
    if (points.length % 8 !== 0 || !tools.has(object[1]!)) throw new Error(`unexpected mesh ${object[1]}`);
    for (let index = 0; index < points.length; index += 8) {
      const part = points.slice(index, index + 8);
      const axis = (pick: typeof Math.min) => [0, 1, 2].map((a) => pick(...part.map((point) => point[a]!)));
      const box = { tool: tools.get(object[1]!)!, min: axis(Math.min), max: axis(Math.max) };
      const corners = new Set(part.map((point) => point.join()));
      if (corners.size !== 8 || part.some((point) => point.some((v, a) => v !== box.min[a] && v !== box.max[a]))) {
        throw new Error(`mesh ${object[1]} is not made of boxes`);
      }
      boxes.push(box);
    }
  }
  return boxes;
}

function readMoves(text: string): { moves: Move[]; config: Map<string, string>; tools: number } {
  const config = new Map<string, string>();
  const moves: Move[] = [];
  let [x, y, z, tool, feature, printing, tools] = [NaN, NaN, NaN, -1, "", false, 0];
  for (const raw of text.split("\n")) {
    const setting = /^; (\S+) = (.*)$/.exec(raw);
    if (setting && !printing) config.set(setting[1]!, setting[2]!);
    if (/^; CHANGE_LAYER/.test(raw)) printing = true;
    if (/^; FEATURE: /.test(raw)) feature = raw.slice(11).trim();
    const line = raw.split(";")[0]!.trim();
    if (/^M82\b/.test(line)) throw new Error("absolute extrusion is not supported");
    if (/^T\d+$/.test(line) && Number(line.slice(1)) < 200) { tool = Number(line.slice(1)); tools += 1; }
    if (!/^G[0-3] /.test(line)) continue;
    const value = (letter: string): number | undefined => {
      const match = new RegExp(` ${letter}(-?[\\d.]+)`).exec(line);
      return match ? Number(match[1]) : undefined;
    };
    const next = [value("X") ?? x, value("Y") ?? y];
    z = value("Z") ?? z;
    const e = value("E") ?? 0;
    if (printing && e > 0 && (next[0] !== x || next[1] !== y)) moves.push({ z, tool, feature, from: [x, y], to: next, e });
    [x, y] = next as [number, number];
  }
  return { moves, config, tools };
}

const isWall = (feature: string): boolean => /wall/i.test(feature);

/** The lines of one area in printing order: their angle, whether they only advance, and their directions. */
function describeLines(moves: Move[]): { angles: Set<number>; ordered: boolean; forward: number; count: number } {
  const angles = new Set<number>();
  const lines = moves.filter((move) => Math.hypot(move.to[0]! - move.from[0]!, move.to[1]! - move.from[1]!) > 2);
  const offsets: number[] = [];
  let forward = 0;
  for (const { from, to } of lines) {
    let angle = Math.atan2(to[1]! - from[1]!, to[0]! - from[0]!) * 180 / Math.PI;
    if (angle > -0.5 && angle < 179.5) forward += 1;
    angle = (Math.round(angle) + 360) % 180;
    angles.add(angle);
    const normal = (angle + 90) * Math.PI / 180;
    offsets.push(from[0]! * Math.cos(normal) + from[1]! * Math.sin(normal));
  }
  const steps = offsets.slice(1).map((offset, index) => offset - offsets[index]!).filter((step) => Math.abs(step) > 0.01);
  return { angles, count: lines.length, forward, ordered: steps.every((step) => step > 0) || steps.every((step) => step < 0) };
}

/** Prints the measured layers. Returns the problems, and the filament of every cell from the bed to the top. */
function measure(name: string): { problems: string[]; columns: Map<string, number[]> } {
  const problems: string[] = [];
  const boxes = readBoxes(name);
  const { moves, config, tools } = readMoves(gcodeOf(name));
  const offset = (config.get("extruder_offset") ?? "0x0").split(/[;,]/)[0]!.split("x").map(Number);
  const low = [0, 1, 2].map((a) => Math.min(...boxes.map((box) => box.min[a]!)));
  const high = [0, 1, 2].map((a) => Math.max(...boxes.map((box) => box.max[a]!)));
  const place = (move: Move): number[] => [0, 1].map((a) => (move.from[a]! + move.to[a]!) / 2 + offset[a]!);
  const inside: Move[] = [];
  const outside: Move[] = [];
  for (const move of moves) {
    const at = place(move);
    (at.every((v, a) => v > low[a]! - 0.3 && v < high[a]! + 0.3) ? inside : outside).push(move);
  }
  const heights = expectedHeights(name);
  const planes: number[] = [];
  heights.reduce((sum, height) => (planes.push(round(sum + height, 4)), sum + height), 0);
  const actual = [...new Set(inside.map((move) => move.z))].sort((a, b) => a - b);

  console.log(`\n== ${name}: model X ${low[0]}..${high[0]} Y ${low[1]}..${high[1]} Z ${low[2]}..${high[2]}; ${tools} tool commands`);
  if (outside.length) {
    const extent = [0, 1].map((a) => {
      const values = outside.flatMap((move) => [move.from[a]! + offset[a]!, move.to[a]! + offset[a]!]);
      return `${round(Math.min(...values))}..${round(Math.max(...values))}`;
    });
    const z = [...new Set(outside.map((move) => move.z))].sort((a, b) => a - b);
    const extra = z.filter((value) => !planes.some((plane) => Math.abs(plane - value) < EPSILON));
    console.log(`outside the model: X ${extent[0]} Y ${extent[1]}, ${[...new Set(outside.map((move) => move.feature))].join(", ")}; ` +
      `planes that are not model planes: ${extra.join(" ") || "none"}`);
    if (extra.length) problems.push(`planes outside the model: ${extra.join(" ")}`);
  } else console.log("outside the model: nothing");
  console.log(`settings: enable_mixed_color_sublayer=${config.get("enable_mixed_color_sublayer")} ` +
    `filament_is_mixed=${config.get("filament_is_mixed")} ironing_type=${config.get("ironing_type")} ` +
    `shells=${config.get("bottom_shell_layers")}/${config.get("top_shell_layers")} ` +
    `thickness=${config.get("bottom_shell_thickness")}/${config.get("top_shell_thickness")}`);

  if (actual.length !== planes.length || actual.some((z, index) => Math.abs(z - planes[index]!) > EPSILON)) {
    problems.push(`planes ${actual.join(" ")}, expected ${planes.join(" ")}`);
  }

  const flows = (config.get("filament_flow_ratio") ?? "1").split(",").map(Number);
  const area = (high[0]! - low[0]!) * (high[1]! - low[1]!);
  const columns = new Map<string, number[]>();
  console.log("layer  Z     dZ    volume/area  tools      angle (areas)  advancing areas  +/- lines  features");
  actual.forEach((z, index) => {
    const height = z - (actual[index - 1] ?? 0);
    const layer = inside.filter((move) => move.z === z);
    const volume = layer.reduce((sum, move) => sum + move.e * FILAMENT_AREA / (flows[move.tool] ?? flows[0]!), 0);
    const areas = new Map<Box, Move[]>();
    let wrong = 0;
    for (const move of layer) {
      const at = [...place(move), z - height / 2];
      const box = boxes.find((item) => at.every((v, a) => v >= item.min[a]! && v <= item.max[a]!));
      if (!box || box.tool !== move.tool) { wrong += 1; continue; }
      areas.set(box, [...(areas.get(box) ?? []), move]);
    }
    if (wrong) problems.push(`Z ${z}: ${wrong} moves with another filament than the model`);
    const expected = boxes.filter((box) => box.min[2]! < z - height / 2 && box.max[2]! > z - height / 2);
    if (expected.some((box) => !areas.has(box))) problems.push(`Z ${z}: an area of the model is not printed`);
    for (const [box, printed] of areas) {
      const key = `${box.min[0]},${box.min[1]}`;
      if (box.max[0]! - box.min[0]! < 6) columns.set(key, [...(columns.get(key) ?? []), printed[0]!.tool]);
    }
    const lines = [...areas.values()].map((printed) => describeLines(printed.filter((move) => !isWall(move.feature))));
    // `0+90` is an area with lines in both directions, such as concentric filling.
    const angles = new Map<string, number>();
    for (const item of lines) {
      const key = [...item.angles].sort((a, b) => a - b).join("+");
      angles.set(key, (angles.get(key) ?? 0) + 1);
    }
    const forward = lines.reduce((sum, item) => sum + item.forward, 0);
    const count = lines.reduce((sum, item) => sum + item.count, 0);
    console.log([
      String(index + 1).padStart(3), z.toFixed(2).padStart(6), height.toFixed(2).padStart(6),
      (volume / area).toFixed(3).padStart(9), `  T${[...new Set(layer.map((move) => move.tool))].sort().join(",")}`.padEnd(14),
      [...angles].map(([key, number]) => `${key} (${number})`).join(", ").padEnd(12),
      `${lines.filter((item) => item.ordered).length}/${lines.length}`.padEnd(14), `${forward}/${count - forward}`.padEnd(10),
      [...new Set(layer.map((move) => move.feature))].join(", "),
    ].join(" "));
  });
  console.log(problems.length ? `PROBLEMS\n  ${problems.join("\n  ")}` : "planes, filaments and areas are as in the model");
  return { problems, columns };
}

const names = process.argv.slice(2);
if (names[0] === "same") {
  const [a, b] = names.slice(1).map((name) => gcodeOf(name).split("\n"));
  // How many lines are the same in any order. M73 only shows the progress and moves with the order.
  const rest = new Map<string, number>();
  for (const line of a!) if (!line.startsWith("M73 ")) rest.set(line, (rest.get(line) ?? 0) + 1);
  let extra = 0;
  for (const line of b!) if (!line.startsWith("M73 ")) rest.get(line) ? rest.set(line, rest.get(line)! - 1) : (extra += 1);
  const missing = [...rest].filter(([, count]) => count > 0);
  console.log(`without M73 and order: ${missing.reduce((sum, [, count]) => sum + count, 0)} lines only in the first, ${extra} only in the second`);
  const extruded = [a!, b!].map((lines) => lines.filter((line) => /^G[1-3] .*E\d*\.?\d/.test(line) && / [XY]/.test(line)).sort().join("\n"));
  console.log(`extruding moves in any order: ${extruded[0] === extruded[1] ? "the same" : "different"}`);
  const different = a!.flatMap((line, index) => (line === b![index] ? [] : [`${index + 1}: ${line} | ${b![index]}`]));
  console.log(`${a!.length} and ${b!.length} lines, ${different.length} different`);
  console.log(different.slice(0, 20).join("\n"));
} else {
  const all = names.map((name) => [name, measure(name)] as const);
  const stacks = all.filter(([, item]) => item.columns.size > 0);
  console.log("\ncolour order of the cells, from the bed to the top (first cells):");
  for (const [name, { columns }] of stacks) console.log(`  ${name}: ${[...columns.values()].slice(0, 4).map((tools) => tools.join("")).join(" ")}`);
  const first = stacks[0];
  for (const [name, { columns }] of stacks.slice(1)) {
    const compare = (reverse: boolean): number => [...columns].filter(([key, tools]) =>
      (reverse ? [...tools].reverse() : tools).join() === first![1].columns.get(key)?.join()).length;
    // A model that is viewed from the bed is mirrored in X; the plate is centred at X 128.
    const mirrored = [...columns].filter(([key, tools]) => {
      const [x, y] = key.split(",").map(Number);
      return tools.join() === first![1].columns.get(`${256 - x! - 5},${y}`)?.join();
    }).length;
    console.log(`  ${name} and ${first![0]}: ${compare(false)} of ${columns.size} cells in the same order, ${compare(true)} reversed, ` +
      `${mirrored} in the same order as the cell mirrored in X`);
  }
  process.exitCode = all.some(([, item]) => item.problems.length) ? 1 : 0;
}
