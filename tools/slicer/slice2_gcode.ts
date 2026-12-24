// SPDX-License-Identifier: AGPL-3.0-only
// Measures the toolpaths of the round 2 samples that tools/slicer/bambu.sh sliced (slice-s2-<name>).
//
//   node tools/slicer/slice2_gcode.ts photo <directory> <name>...  the filament of every place against the solved recipe
//   node tools/slicer/slice2_gcode.ts planes <name>...             Z planes, tools and flow of the model and the prime tower
//   node tools/slicer/slice2_gcode.ts cloisonne <name>...          wire, enamel, empty chambers, coating and support
//
// The recipes (<name>.recipe, .json) are what the pipeline solved, before any mesh was made. Only coordinates, extruded
// lengths and tool commands are used. Every extruding move is painted with its own width on a grid of 0.05 mm.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const base = new URL("../../build/bambu/", import.meta.url).pathname;
const CELL = 0.05;
const FILAMENT_AREA = Math.PI * (1.75 / 2) ** 2;
const unzip = (file: string, entry: string): string =>
  execFileSync("/usr/bin/unzip", ["-p", file, entry], { maxBuffer: 2 ** 30 }).toString("utf8");
const fixed = (value: number, digits = 2): string => value.toFixed(digits);
const percent = (part: number, all: number): string => (all ? `${(100 * part / all).toFixed(2)}%` : "-");

interface Move { z: number; layer: number; tool: number; feature: string; x0: number; y0: number; x1: number; y1: number; volume: number }
interface Gcode { moves: Move[]; config: Map<string, string>; layers: { z: number; height: number }[] }

/** Extruding moves in plate coordinates. Arcs become short lines. */
function readGcode(name: string): Gcode {
  const text = unzip(`${base}work/runs/slice-s2-${name}/output/sliced.3mf`, "Metadata/plate_1.gcode");
  const config = new Map<string, string>();
  for (const match of text.matchAll(/^; (\S+) = ?(.*)$/gm)) if (!config.has(match[1]!)) config.set(match[1]!, match[2]!);
  const [ox, oy] = (config.get("extruder_offset") || "0x0").split(/[;,]/)[0]!.split("x").map(Number) as [number, number];
  const flows = (config.get("filament_flow_ratio") ?? "1").split(",").map(Number);
  const moves: Move[] = [];
  const layers: Gcode["layers"] = [];
  let [x, y, z, tool, feature] = [NaN, NaN, NaN, -1, ""];
  for (const raw of text.split("\n")) {
    if (raw.startsWith(";")) {
      if (raw.startsWith("; FEATURE: ")) feature = raw.slice(11).trim();
      else if (raw.startsWith("; Z_HEIGHT: ")) layers.push({ z: Number(raw.slice(12)), height: 0 });
      else if (raw.startsWith("; LAYER_HEIGHT: ") && layers.length && !layers.at(-1)!.height) layers.at(-1)!.height = Number(raw.slice(16));
      continue;
    }
    const line = raw.split(";")[0]!.trim();
    if (line.startsWith("M82")) throw new Error("absolute extrusion is not supported");
    const change = /^T(\d+)$/.exec(line);
    if (change && Number(change[1]) < flows.length) tool = Number(change[1]);
    const command = /^G([0-3]) /.exec(line);
    if (!command) continue;
    const value = (letter: string): number | undefined => {
      const match = new RegExp(` ${letter}(-?[\\d.]+)`).exec(line);
      return match ? Number(match[1]) : undefined;
    };
    const [nx, ny, e] = [value("X") ?? x, value("Y") ?? y, value("E") ?? 0];
    z = value("Z") ?? z;
    if (layers.length && e > 0 && (nx !== x || ny !== y)) {
      const points: [number, number][] = [[x, y]];
      if (Number(command[1]) >= 2) {
        const [cx, cy] = [x + (value("I") ?? 0), y + (value("J") ?? 0)];
        const radius = Math.hypot(x - cx, y - cy);
        const start = Math.atan2(y - cy, x - cx);
        let sweep = Math.atan2(ny - cy, nx - cx) - start;
        if (command[1] === "3" && sweep <= 0) sweep += 2 * Math.PI;
        if (command[1] === "2" && sweep >= 0) sweep -= 2 * Math.PI;
        const steps = Math.max(1, Math.ceil(Math.abs(sweep) * radius / 0.1));
        for (let i = 1; i < steps; i += 1) points.push([cx + radius * Math.cos(start + sweep * i / steps), cy + radius * Math.sin(start + sweep * i / steps)]);
      }
      points.push([nx, ny]);
      const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i]![0], p[1] - points[i]![1]));
      const total = lengths.reduce((a, b) => a + b, 0);
      lengths.forEach((length, i) => {
        const [a, b] = [points[i]!, points[i + 1]!];
        moves.push({ z, layer: layers.length - 1, tool, feature, x0: a[0] + ox, y0: a[1] + oy, x1: b[0] + ox, y1: b[1] + oy,
          volume: e * FILAMENT_AREA / (flows[tool] ?? flows[0]!) * length / total });
      });
    }
    [x, y] = [nx, ny];
  }
  return { moves, config, layers };
}

interface Part { name: string; tool: number; vertices: Float64Array; triangles: Int32Array }
function readParts(name: string): Part[] {
  const file = `${base}input/s2-${name}.3mf`;
  const settings = unzip(file, "Metadata/model_settings.config");
  const root = unzip(file, "3D/3dmodel.model");
  if ([...root.matchAll(/<component [^>]*transform="([^"]*)"/g)].length) throw new Error("component transforms are not supported");
  const transform = /<item [^>]*transform="([^"]*)"/.exec(root)?.[1]?.split(/\s+/).map(Number) ?? [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  if (transform.slice(0, 9).join() !== "1,0,0,0,1,0,0,0,1") throw new Error(`transform ${transform}`);
  const parts: Part[] = [];
  const model = unzip(file, "3D/Objects/object_1.model");
  for (const match of settings.matchAll(/<part id="(\d+)"[\s\S]*?<\/part>/g)) {
    const at = model.indexOf(`<object id="${match[1]}"`);
    const text = model.slice(at, model.indexOf("</object>", at));
    const read = (pattern: RegExp): number[] => { const out: number[] = []; for (const m of text.matchAll(pattern)) out.push(+m[1]!, +m[2]!, +m[3]!); return out; };
    const vertices = Float64Array.from(read(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"/g));
    for (let i = 0; i < vertices.length; i += 1) vertices[i]! += transform[9 + (i % 3)]!;
    parts.push({ name: /key="name" value="([^"]*)"/.exec(match[0])![1]!, tool: Number(/key="extruder" value="(\d+)"/.exec(match[0])![1]) - 1,
      vertices, triangles: Int32Array.from(read(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"/g)) });
  }
  return parts;
}

interface Grid { x: number; y: number; w: number; h: number }
function bounds(parts: Part[]): number[] {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const { vertices } of parts) for (let i = 0; i < vertices.length; i += 1) {
    b[i % 3] = Math.min(b[i % 3]!, vertices[i]!); b[3 + (i % 3)] = Math.max(b[3 + (i % 3)]!, vertices[i]!);
  }
  return b;
}
const gridOf = (b: number[], margin = 1): Grid =>
  ({ x: b[0]! - margin, y: b[1]! - margin, w: Math.round((b[3]! - b[0]! + 2 * margin) / CELL), h: Math.round((b[4]! - b[1]! + 2 * margin) / CELL) });

/** The inside of a closed mesh at height z, sampled at the middle of each cell (nonzero winding). */
function section(part: Part, z: number, grid: Grid): Uint8Array {
  const rows: { x: number; d: number }[][] = Array.from({ length: grid.h }, () => []);
  const { vertices: v, triangles: t } = part;
  for (let i = 0; i < t.length; i += 3) {
    const ids = [t[i]! * 3, t[i + 1]! * 3, t[i + 2]! * 3];
    const up = ids.map((id) => v[id + 2]! > z);
    if (up[0] === up[1] && up[1] === up[2]) continue;
    const ends: number[][] = []; let first = false;
    for (let k = 0; k < 3; k += 1) {
      const [a, b] = [ids[k]!, ids[(k + 1) % 3]!];
      if (up[k] === up[(k + 1) % 3]) continue;
      const s = (z - v[a + 2]!) / (v[b + 2]! - v[a + 2]!);
      if (!ends.length) first = up[k]!;
      ends.push([v[a]! + s * (v[b]! - v[a]!), v[a + 1]! + s * (v[b + 1]! - v[a + 1]!)]);
    }
    const [p, q] = first ? [ends[0]!, ends[1]!] : [ends[1]!, ends[0]!]; // consistent direction along the outline
    const [y0, y1] = [(p[1]! - grid.y) / CELL - 0.5, (q[1]! - grid.y) / CELL - 0.5];
    const d = y1 > y0 ? 1 : -1;
    for (let row = Math.max(0, Math.ceil(Math.min(y0, y1))); row < Math.min(grid.h, Math.ceil(Math.max(y0, y1))); row += 1) {
      rows[row]!.push({ x: (p[0]! + (q[0]! - p[0]!) * (row - y0) / (y1 - y0) - grid.x) / CELL - 0.5, d });
    }
  }
  const out = new Uint8Array(grid.w * grid.h);
  rows.forEach((row, r) => {
    row.sort((a, b) => a.x - b.x);
    let winding = 0;
    for (let i = 0; i + 1 < row.length; i += 1) {
      winding += row[i]!.d;
      if (winding) out.fill(1, r * grid.w + Math.max(0, Math.ceil(row[i]!.x)), r * grid.w + Math.max(0, Math.ceil(row[i + 1]!.x)));
    }
  });
  return out;
}

const widthOf = (move: Move, height: number): number =>
  move.volume / Math.hypot(move.x1 - move.x0, move.y1 - move.y0) / height + height * (1 - Math.PI / 4);

/** One bit for each filament that covers a cell. */
function paint(moves: Move[], height: number, grid: Grid): Uint8Array {
  const out = new Uint8Array(grid.w * grid.h);
  for (const move of moves) {
    const r = widthOf(move, height) / 2 / CELL;
    const [ax, ay, bx, by] = [(move.x0 - grid.x) / CELL - 0.5, (move.y0 - grid.y) / CELL - 0.5, (move.x1 - grid.x) / CELL - 0.5, (move.y1 - grid.y) / CELL - 0.5];
    const [dx, dy] = [bx - ax, by - ay]; const l2 = dx * dx + dy * dy;
    for (let y = Math.max(0, Math.ceil(Math.min(ay, by) - r)); y <= Math.min(grid.h - 1, Math.max(ay, by) + r); y += 1) {
      // The part of this row near the line
      let [lo, hi] = [Math.min(ax, bx) - r, Math.max(ax, bx) + r];
      if (Math.abs(dy) > 1e-9) { const s0 = (y - r * 1.5 - ay) / dy; const s1 = (y + r * 1.5 - ay) / dy; const [m, n] = [Math.max(0, Math.min(s0, s1)), Math.min(1, Math.max(s0, s1))];
        lo = Math.min(ax + m * dx, ax + n * dx) - r; hi = Math.max(ax + m * dx, ax + n * dx) + r; }
      for (let x = Math.max(0, Math.ceil(lo)); x <= Math.min(grid.w - 1, hi); x += 1) {
        const s = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
        if ((x - ax - s * dx) ** 2 + (y - ay - s * dy) ** 2 <= r * r) out[y * grid.w + x]! |= 1 << move.tool;
      }
    }
  }
  return out;
}

/** Cells whose neighbours up to `radius` cells (a square) all have the same label. */
function interior(labels: Int8Array, grid: Grid, radius: number): Uint8Array {
  const run = (source: Uint8Array, dx: number, dy: number): Uint8Array => {
    const out = source.slice();
    for (let y = 0; y < grid.h; y += 1) for (let x = 0; x < grid.w; x += 1) {
      const i = y * grid.w + x;
      for (let k = -radius; k <= radius && out[i]; k += 1) {
        const [nx, ny] = [x + k * dx, y + k * dy];
        if (nx < 0 || ny < 0 || nx >= grid.w || ny >= grid.h || !source[ny * grid.w + nx] || labels[ny * grid.w + nx] !== labels[i]) out[i] = 0;
      }
    }
    return out;
  };
  return run(run(new Uint8Array(labels.length).fill(1), 1, 0), 0, 1);
}

const inBox = (move: Move, b: number[], margin = 0.3): boolean => {
  const [x, y] = [(move.x0 + move.x1) / 2, (move.y0 + move.y1) / 2];
  return x > b[0]! - margin && x < b[3]! + margin && y > b[1]! - margin && y < b[4]! + margin;
};
const planesOf = (moves: Move[]): number[] => [...new Set(moves.map((move) => Math.round(move.z * 1e4) / 1e4))].sort((a, b) => a - b);

// ---------------------------------------------------------------------------------------------- photo

/** The recipe layer rule of upstream e31d78c8, s06_voxel_building.py: index 0 is the viewing surface. */
function photo(directory: string, names: string[]): void {
  const seen = new Map<string, { labels: Int8Array[]; planes: number[]; sure: Uint8Array }>();
  for (const name of names) {
    const kind = JSON.parse(readFileSync(`${directory}/${name.replace("photo-", "")}.json`, "utf8"));
    const bytes = readFileSync(`${directory}/${name.replace("photo-", "")}.recipe`);
    const recipe = new Int32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
    const [rows, columns, n] = kind.shape as [number, number, number];
    const { moves, config, layers } = readGcode(name);
    const b = bounds(readParts(name)); const grid = gridOf(b);
    const scale = kind.pixel_scale as number;
    const relief = name.includes("relief");
    let start: Int32Array | null = null;
    if (relief) {
      const rgb = readFileSync(`${directory}/relief.rgb`);
      start = Int32Array.from({ length: rows * columns }, (_, i) => {
        const height = kind.heightMap[`#${[0, 1, 2].map((k) => rgb[i * 3 + k]!.toString(16).padStart(2, "0")).join("")}`];
        return Math.ceil(height / 0.08 - 1e-6) - n;
      });
    }
    const baseMm = kind.base as number; const color = kind.color as number;
    /** The filament at a pixel and height; -1 is air. The backing is White, slot 0. */
    const want = (row: number, column: number, z: number): number => {
      const i = row * columns + column;
      let k: number;
      if (start) { k = Math.floor(z / 0.08) - start[i]!; return k < 0 ? 0 : k < n ? recipe[i * n + n - 1 - k]! : -1; }
      if (kind.face !== "up" && z < color) return recipe[i * n + Math.floor(z / 0.08)]!;
      const top = kind.face === "up" ? baseMm : kind.face === "double" ? color + baseMm : Infinity;
      if (z < top) return 0;
      k = Math.floor((z - top) / 0.08); return recipe[i * n + n - 1 - k]!;
    };
    const model = moves.filter((move) => inBox(move, b));
    const planes = planesOf(model);
    console.log(`\n== ${name}: model X ${fixed(b[0]!)}..${fixed(b[3]!)} Y ${fixed(b[1]!)}..${fixed(b[4]!)} Z ${fixed(b[2]!)}..${fixed(b[5]!)}; ${rows}x${columns}x${n} recipe, face ${kind.face}`);
    console.log(`planes: ${planes.map((z) => fixed(z)).join(" ")}; other planes outside the model: ${planesOf(moves).filter((z) => !planes.includes(z)).join(" ") || "none"}; ` +
      `ironing ${config.get("ironing_type")}; layers in the file ${layers.length}`);
    // Which way does the picture lie? The centre lines of all moves, with every combination of mirrors.
    for (const [mx, my] of [[false, true], [true, true], [false, false], [true, false]] as const) {
      let [good, all] = [0, 0];
      for (const move of model) {
        const x = (move.x0 + move.x1) / 2 - b[0]!; const y = (move.y0 + move.y1) / 2 - b[1]!;
        const z = move.z - 0.04; const c = Math.min(columns - 1, Math.max(0, Math.floor(x / scale))); const r = Math.min(rows - 1, Math.max(0, Math.floor(y / scale)));
        const label = want(my ? rows - 1 - r : r, mx ? columns - 1 - c : c, z);
        all += 1; if (label === move.tool) good += 1;
      }
      console.log(`  picture ${mx ? "mirrored in X" : "not mirrored in X"}, ${my ? "row 0 at the back (large Y)" : "row 0 at the front"}: ${percent(good, all)} of the moves have the filament of the recipe`);
    }
    const mirrored = kind.face === "down";
    const labels: Int8Array[] = [];
    console.log("  Z     dZ    tools     interior cells: right only, right+other, wrong, empty | on air | centre lines: exact, <=0.3 mm, wrong | widest empty square (mm)");
    const totals = [0, 0, 0, 0, 0, 0, 0, 0];
    let previous = 0;
    for (const z of planes) {
      const height = z - previous; previous = z;
      const layer = model.filter((move) => Math.abs(move.z - z) < 1e-3);
      const covered = paint(layer, height, grid);
      const expected = new Int8Array(grid.w * grid.h).fill(-2);
      const mid = z - height / 2;
      const at = (x: number, y: number): number => {
        const c = Math.floor((x - b[0]!) / scale); const r = Math.floor((y - b[1]!) / scale);
        return c < 0 || r < 0 || c >= columns || r >= rows ? -1 : want(rows - 1 - r, mirrored ? columns - 1 - c : c, mid);
      };
      for (let y = 0; y < grid.h; y += 1) for (let x = 0; x < grid.w; x += 1) expected[y * grid.w + x] = at(grid.x + (x + 0.5) * CELL, grid.y + (y + 0.5) * CELL);
      const sure = interior(expected, grid, 8); // 0.4 mm, about one line
      const count = [0, 0, 0, 0, 0];
      for (let i = 0; i < expected.length; i += 1) {
        if (!sure[i]) continue;
        const label = expected[i]!; const bits = covered[i]!;
        if (label < 0) { if (bits) count[4]! += 1; continue; }
        if (bits === 1 << label) count[0]! += 1; else if (bits & (1 << label)) count[1]! += 1; else if (bits) count[2]! += 1; else count[3]! += 1;
      }
      const hole = widest(Uint8Array.from(expected, (label, i) => (label >= 0 && !covered[i] ? 1 : 0)), grid);
      const lines = [0, 0, 0];
      for (const move of layer) {
        const steps = Math.max(1, Math.round(Math.hypot(move.x1 - move.x0, move.y1 - move.y0) / 0.1));
        for (let s = 0; s < steps; s += 1) {
          const [x, y] = [move.x0 + (move.x1 - move.x0) * (s + 0.5) / steps, move.y0 + (move.y1 - move.y0) * (s + 0.5) / steps];
          if (at(x, y) === move.tool) { lines[0]! += 1; continue; }
          let near = false;
          for (let dy = -3; dy <= 3 && !near; dy += 1) for (let dx = -3; dx <= 3; dx += 1) if (dx * dx + dy * dy <= 9 && at(x + dx * 0.1, y + dy * 0.1) === move.tool) { near = true; break; }
          lines[near ? 1 : 2]! += 1;
        }
      }
      [...count, ...lines].forEach((value, i) => { totals[i]! += value; });
      const solid = count.slice(0, 4).reduce((a, c) => a + c, 0);
      console.log(`${fixed(z).padStart(5)} ${fixed(height).padStart(5)}  T${[...new Set(layer.map((move) => move.tool))].sort().join(",").padEnd(8)} ` +
        `${String(solid).padStart(7)}: ${count.slice(0, 4).map((c) => percent(c, solid)).join(" ")} | ${count[4]} | ${lines.join(" ")} | ${fixed(hole)}`);
      // The printed filament at the middle of every pixel, in picture coordinates
      const seenLabels = new Int8Array(rows * columns).fill(-1);
      for (let r = 0; r < rows; r += 1) for (let c = 0; c < columns; c += 1) {
        const px = b[0]! + ((mirrored ? columns - 1 - c : c) + 0.5) * scale; const py = b[1]! + (rows - 1 - r + 0.5) * scale;
        const bits = covered[Math.floor((py - grid.y) / CELL) * grid.w + Math.floor((px - grid.x) / CELL)]!;
        if (bits && (bits & (bits - 1)) === 0) seenLabels[r * columns + c] = Math.log2(bits);
      }
      labels.push(seenLabels);
    }
    const solid = totals.slice(0, 4).reduce((a, c) => a + c, 0);
    console.log(`all: ${solid} interior cells: right only ${percent(totals[0]!, solid)}, right+other ${percent(totals[1]!, solid)}, wrong ${totals[2]}, empty ${percent(totals[3]!, solid)}; ` +
      `printed on air ${totals[4]}; centre-line points exact ${totals[5]}, within 0.3 mm ${totals[6]}, wrong ${totals[7]}`);
    // Pixels whose whole recipe is the same within 0.4 mm
    const id = new Int8Array(rows * columns); const ids = new Map<string, number>();
    for (let i = 0; i < id.length; i += 1) { const key = Array.from(recipe.subarray(i * n, i * n + n)).join(""); if (!ids.has(key)) ids.set(key, ids.size); id[i] = ids.get(key)!; }
    seen.set(name, { labels, planes, sure: interior(id, { x: 0, y: 0, w: columns, h: rows }, 4) });
    if (name === names[0]) console.log(`recipes (index 0 = viewing surface): ${[...ids.keys()].join(" ")}`);
  }
  // Printed order of the colour layers of one picture point, straight from the G-code
  const stack = (name: string, from: "bed" | "top"): Int8Array[] => { const { labels } = seen.get(name)!; return from === "bed" ? labels.slice(0, 5) : labels.slice(-5); };
  const compare = (title: string, a: Int8Array[], b: Int8Array[], sure: Uint8Array): void => {
    let [same, reversed, both, all] = [0, 0, 0, 0];
    for (let i = 0; i < sure.length; i += 1) {
      const [p, q] = [a.map((layer) => layer[i]!), b.map((layer) => layer[i]!)];
      if (!sure[i] || p.includes(-1) || q.includes(-1)) continue;
      all += 1;
      const s = p.join() === q.join(); const r = p.join() === [...q].reverse().join();
      if (s && r) both += 1; else if (s) same += 1; else if (r) reversed += 1;
    }
    console.log(`${title}: ${all} picture points: only reversed ${reversed}, only the same ${same}, symmetric recipe ${both}, neither ${all - reversed - same - both}`);
  };
  if (["photo-down", "photo-up", "photo-double"].every((name) => seen.has(name))) {
    const { sure } = seen.get("photo-down")!;
    console.log("\nfrom the bed to the top, at the same picture point:");
    compare("down and up", stack("photo-down", "bed"), stack("photo-up", "top"), sure);
    compare("down and the lower side of double", stack("photo-down", "bed"), stack("photo-double", "bed"), sure);
    compare("up and the upper side of double", stack("photo-up", "top"), stack("photo-double", "top"), sure);
    compare("lower and upper side of double", stack("photo-double", "bed"), stack("photo-double", "top"), sure);
  }
}

// --------------------------------------------------------------------------------------------- planes

function planes(names: string[]): void {
  for (const name of names) {
    const { moves, config, layers } = readGcode(name);
    const b = bounds(readParts(name));
    const real = layers.map((layer) => layer.z);
    console.log(`\n== ${name}: ${config.get("printer_model")}, enable_mixed_color_sublayer=${config.get("enable_mixed_color_sublayer")} ` +
      `filament_is_mixed=${config.get("filament_is_mixed")} components=${config.get("filament_mixed_components")}`);
    for (const [title, list] of [["model", moves.filter((move) => inBox(move, b))], ["outside", moves.filter((move) => !inBox(move, b))]] as const) {
      const found = planesOf(list);
      console.log(`${title}: ${found.length} planes (${found.map((z) => Number(z.toFixed(4))).join(" ")}); not on a layer: ${found.filter((z) => !real.some((r) => Math.abs(r - z) < 1e-3)).join(" ") || "none"}; ` +
        `features ${[...new Set(list.map((move) => move.feature))].join(", ")}`);
    }
    const model = moves.filter((move) => inBox(move, b));
    layers.forEach((layer, index) => {
      const own = model.filter((move) => move.layer === index);
      const height = layer.z - (layers[index - 1]?.z ?? 0);
      const list = [...new Set(own.map((move) => `${move.z.toFixed(3)}/T${move.tool}`))].sort();
      const volume = own.reduce((sum, move) => sum + move.volume, 0) / ((b[3]! - b[0]!) * (b[4]! - b[1]!));
      console.log(`  layer ${String(index + 1).padStart(2)} Z ${fixed(layer.z)} (${fixed(height)}): ${list.join(" ")}; volume/area ${fixed(volume, 3)}`);
    });
  }
}

// --------------------------------------------------------------------------------------------- cloisonné

/** Connected areas (4 neighbours) of the cells that are 1. Returns the label of every cell from 1, and the sizes. */
function areas(cells: Uint8Array, grid: Grid): { id: Int32Array; size: number[] } {
  const id = new Int32Array(cells.length); const size = [0]; const stack: number[] = [];
  for (let s = 0; s < cells.length; s += 1) {
    if (!cells[s] || id[s]) continue;
    const label = size.length; size.push(0); id[s] = label; stack.push(s);
    while (stack.length) {
      const i = stack.pop()!; size[label]! += 1; const x = i % grid.w;
      for (const j of [x > 0 ? i - 1 : -1, x < grid.w - 1 ? i + 1 : -1, i - grid.w, i + grid.w]) if (j >= 0 && j < cells.length && cells[j] && !id[j]) { id[j] = label; stack.push(j); }
    }
  }
  return { id, size };
}

/** Grows (or, with `value` 0, shrinks) by a square of `radius` cells. */
function spread(cells: Uint8Array, grid: Grid, radius: number, value: 0 | 1 = 1): Uint8Array {
  const run = (source: Uint8Array, step: number, horizontal: boolean): Uint8Array => {
    const out = source.slice();
    for (let i = 0; i < source.length; i += 1) if ((source[i] ? 1 : 0) === value) {
      const x = i % grid.w;
      for (let k = -radius; k <= radius; k += 1) { if (horizontal && (x + k < 0 || x + k >= grid.w)) continue; const j = i + k * step; if (j >= 0 && j < out.length) out[j] = value; }
    }
    return out;
  };
  return run(run(cells, 1, true), grid.w, false);
}
const sizeMm2 = (cells: number): number => cells * CELL * CELL;
const quantiles = (values: number[]): string => { const v = values.sort((a, b) => a - b); return [0, 0.05, 0.5, 0.95, 1].map((q) => fixed(v[Math.min(v.length - 1, Math.floor(q * v.length))] ?? NaN)).join("/"); };

/** The side of the largest square that fits into the cells, in mm. */
function widest(cells: Uint8Array, grid: Grid): number {
  let side = 0;
  for (let left = cells; left.some((v) => v); left = spread(left, grid, 1, 0)) side += side ? 2 : 1;
  return side * CELL;
}

/** Width of the wire across its narrowest direction, at points along its middle: the design and the print. */
function wireWidths(design: Uint8Array, print: Uint8Array, grid: Grid): { design: number[]; print: number[]; breaks: number } {
  const chord = (cells: Uint8Array, x: number, y: number, dx: number, dy: number): number => {
    let length = 0;
    for (const s of [1, -1]) for (let k = s > 0 ? 0 : 1; k < 80; k += 1) {
      const step = k * 0.25 * s; if (!cells[Math.round(y + dy * step) * grid.w + Math.round(x + dx * step)]) break; length += 0.25;
    }
    return length * CELL;
  };
  // Distance to the edge of the design, in cells. The middle is where it is largest.
  const edge = new Float32Array(design.length);
  const near: [number, number, number][] = [];
  for (let dy = -30; dy <= 30; dy += 1) for (let dx = -30; dx <= 30; dx += 1) near.push([Math.hypot(dx, dy), dx, dy]);
  near.sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < design.length; i += 1) if (design[i]) edge[i] = near.find(([, dx, dy]) => !design[i + dy * grid.w + dx])?.[0] ?? 30;
  const result = { design: [] as number[], print: [] as number[], breaks: 0 };
  for (let y = 0; y < grid.h; y += 1) for (let x = 0; x < grid.w; x += 1) {
    const i = y * grid.w + x;
    if (!design[i] || (x + y) % 3) continue;
    let middle = true;
    for (let dy = -3; dy <= 3 && middle; dy += 1) for (let dx = -3; dx <= 3; dx += 1) if (edge[i + dy * grid.w + dx]! > edge[i]! + 0.3) { middle = false; break; }
    if (!middle) continue;
    let [best, angle] = [Infinity, 0];
    for (let a = 0; a < 24; a += 1) { const w = chord(design, x, y, Math.cos(a * Math.PI / 24), Math.sin(a * Math.PI / 24)); if (w < best) { best = w; angle = a * Math.PI / 24; } }
    result.design.push(best);
    const w = chord(print, x, y, Math.cos(angle), Math.sin(angle)); result.print.push(w); if (!w) result.breaks += 1;
  }
  return result;
}

function cloisonne(names: string[]): void {
  for (const name of names) {
    const { moves, config, layers } = readGcode(name);
    const parts = readParts(name); const b = bounds(parts); const grid = gridOf(b);
    const wire = parts.find((part) => part.name === "Wire")!; const zs = bounds([wire]);
    const model = moves.filter((move) => inBox(move, b));
    const outside = moves.filter((move) => !inBox(move, b));
    const planes = planesOf(model);
    console.log(`\n== ${name}: Z 0..${fixed(b[5]!)}, wire Z ${fixed(zs[2]!)}..${fixed(zs[5]!)} T${wire.tool}; ${layers.length} layers; planes outside the model that are not layers: ` +
      `${planesOf(outside).filter((z) => !layers.some((layer) => Math.abs(layer.z - z) < 1e-3)).join(" ") || "none"} (${[...new Set(outside.map((move) => move.feature))].join(", ")}); ironing ${config.get("ironing_type")}`);
    console.log("  Z     dZ    tools        interior cells: right only, right+other, wrong, empty | on air >0.1 mm | centre lines: exact, <=0.3 mm, wrong | not supported: area, largest (mm2) | widest empty square (mm) | volume/area by filament");
    let previous = 0; let below: Uint8Array | null = null;
    const wireLog: string[] = [];
    for (const z of planes) {
      const height = z - previous; const mid = (z + previous) / 2; previous = z;
      const layer = model.filter((move) => Math.abs(move.z - z) < 1e-3);
      const covered = paint(layer, height, grid);
      const labels = new Int8Array(grid.w * grid.h).fill(-1);
      for (const part of parts) { const cut = section(part, mid, grid); for (let i = 0; i < cut.length; i += 1) if (cut[i]) labels[i] = part.tool; }
      const sure = interior(labels, grid, 5); // 0.25 mm: also inside the wire
      const count = [0, 0, 0, 0]; let air = 0;
      const solidNear = spread(Uint8Array.from(labels, (label) => (label >= 0 ? 1 : 0)), grid, 2);
      const wrong = new Map<string, number>();
      for (let i = 0; i < labels.length; i += 1) {
        const bits = covered[i]!; const label = labels[i]!;
        if (bits && !solidNear[i]) air += 1;
        if (!sure[i] || label < 0) continue;
        const k = bits === 1 << label ? 0 : bits & (1 << label) ? 1 : bits ? 2 : 3; count[k]! += 1;
        if (k === 2) { const key = `T${label} printed as ${bits.toString(2)}`; wrong.set(key, (wrong.get(key) ?? 0) + 1); }
      }
      const hole = widest(Uint8Array.from(labels, (label, i) => (label >= 0 && !covered[i] ? 1 : 0)), grid);
      const thickness = [...new Set(layer.map((move) => move.tool))].sort().map((tool) =>
        `T${tool} ${fixed(layer.reduce((sum, move) => sum + (move.tool === tool ? move.volume : 0), 0) / sizeMm2(labels.reduce((sum, label) => sum + (label === tool ? 1 : 0), 0)), 3)}`).join(" ");
      const lines = [0, 0, 0];
      for (const move of layer) {
        const steps = Math.max(1, Math.round(Math.hypot(move.x1 - move.x0, move.y1 - move.y0) / 0.1));
        for (let s = 0; s < steps; s += 1) {
          const cx = Math.floor((move.x0 + (move.x1 - move.x0) * (s + 0.5) / steps - grid.x) / CELL); const cy = Math.floor((move.y0 + (move.y1 - move.y0) * (s + 0.5) / steps - grid.y) / CELL);
          if (labels[cy * grid.w + cx] === move.tool) { lines[0]! += 1; continue; }
          let near = false;
          for (let dy = -6; dy <= 6 && !near; dy += 1) for (let dx = -6; dx <= 6; dx += 1) if (dx * dx + dy * dy <= 36 && labels[(cy + dy) * grid.w + cx + dx] === move.tool) { near = true; break; }
          lines[near ? 1 : 2]! += 1;
        }
      }
      // Printed cells with nothing within 0.2 mm in the layer below
      let hanging = "-";
      const now = Uint8Array.from(covered, (bits) => (bits ? 1 : 0));
      if (below) {
        const support = spread(below, grid, 4); const loose = now.map((v, i) => (v && !support[i] ? 1 : 0)) as Uint8Array;
        const { size } = areas(loose, grid);
        // An area of this layer that touches nothing below
        const whole = areas(now, grid); const touches = new Set<number>(); for (let i = 0; i < now.length; i += 1) if (now[i] && below[i]) touches.add(whole.id[i]!);
        hanging = `${fixed(sizeMm2(size.reduce((a, c) => a + c, 0)), 3)}, ${fixed(sizeMm2(Math.max(...size)), 3)}; loose parts ${whole.size.length - 1 - touches.size}`;
      }
      below = now;
      const solid = count.reduce((a, c) => a + c, 0);
      console.log(`${fixed(z).padStart(5)} ${fixed(height).padStart(5)}  T${[...new Set(layer.map((move) => move.tool))].sort().join(",").padEnd(10)} ${String(solid).padStart(7)}: ` +
        `${count.map((c) => percent(c, solid)).join(" ")} | ${fixed(sizeMm2(air), 3)} mm2 | ${lines.join(" ")} | ${hanging} | ${fixed(hole)} | ${thickness}${wrong.size ? `  WRONG ${[...wrong].map(([k, v]) => `${k}: ${v}`).join("; ")}` : ""}`);
      if (mid > zs[2]! && mid < zs[5]!) {
        const design = section(wire, mid, grid); const print = Uint8Array.from(covered, (bits) => (bits & (1 << wire.tool) ? 1 : 0));
        const [d, p] = [areas(design, grid), areas(print, grid)];
        // Chambers: what the wire separates. Each one of the design must be one of the print, without a way into another.
        const chambers = areas(design.map((v) => (v ? 0 : 1)) as Uint8Array, grid); const openings = areas(print.map((v) => (v ? 0 : 1)) as Uint8Array, grid);
        const core = spread(design.map((v) => (v ? 0 : 1)) as Uint8Array, grid, 4, 0); // 0.2 mm away from the wire
        const links = new Map<number, Set<number>>(); // printed area -> chambers of the design
        const found = new Set<number>();
        for (let i = 0; i < core.length; i += 1) if (core[i] && openings.id[i]) { const own = links.get(openings.id[i]!) ?? new Set(); own.add(chambers.id[i]!); links.set(openings.id[i]!, own); found.add(chambers.id[i]!); }
        const leaks = [...links.values()].filter((set) => set.size > 1).map((set) => set.size);
        const missing = design.map((v, i) => (v && !print[i] ? 1 : 0)) as Uint8Array;
        const width = wireWidths(design, print, grid);
        const sum = (a: Uint8Array): number => a.reduce((x, v) => x + v, 0);
        wireLog.push(`${fixed(z).padStart(5)}  pieces ${d.size.length - 1} -> ${p.size.length - 1}; chambers ${chambers.size.length - 1} (${found.size} with room) -> joined by gaps: ${leaks.join(",") || "none"}; ` +
          `area ${fixed(sizeMm2(sum(design)), 1)} -> ${fixed(sizeMm2(sum(print)), 1)} mm2; not covered ${percent(sum(missing), sum(design))}, largest ${fixed(sizeMm2(Math.max(0, ...areas(missing, grid).size)), 3)} mm2; ` +
          `width min/5%/50%/95%/max ${quantiles(width.design)} -> ${quantiles(width.print)}; middle points without wire ${width.breaks} of ${width.design.length}; ` +
          `bead ${quantiles(layer.filter((move) => move.tool === wire.tool && Math.hypot(move.x1 - move.x0, move.y1 - move.y0) > 0.05).map((move) => widthOf(move, height)))}`);
      }
    }
    console.log(`wire, design -> print:\n${wireLog.join("\n")}`);
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "photo") photo(rest[0]!, rest.slice(1));
else if (mode === "planes") planes(rest);
else if (mode === "cloisonne") cloisonne(rest);
