// SPDX-License-Identifier: AGPL-3.0-only
// Times the vectorizer WebAssembly on the cases of tools/oracle/gen_vectorizer_large.py, which must run
// first. Every run uses a new page (or Node process) and a new module, and the fastest of three counts.
// The output must be identical to the wheel. Times include copying the pixels and starting the module.
//
//   node tools/bench/vectorizer.mjs [--node] [--stages] [--runs=3] [--out=<file>] <case or group>...
//
// The default is Chromium, as tolerances.json requires. --node is for finding causes, for example
// with "node --cpu-prof". --stages uses the profiling build (build.sh wasm-profile) and prints the
// time of each step.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(import.meta.dirname, "../..");
const DATA = join(ROOT, "tests/local-data/vectorizer-large");
const args = process.argv.slice(2);
const option = (name, fallback) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const stages = args.includes("--stages");
const moduleDir = join(ROOT, stages ? "build/test/vectorizer-profile" : "build/wasm/vectorizer");

const FIELDS = [
  ["num_colors", 0], ["smoothness", 0.5], ["detail_level", -1], ["svg_enable_stroke", true],
  ["svg_stroke_width", 0.5], ["thin_line_max_radius", 2.5], ["enable_coverage_fix", true],
  ["min_coverage_ratio", 0.998], ["smoothing_spatial", 15], ["smoothing_color", 25],
  ["max_working_pixels", 3000000], ["slic_region_size", 20], ["edge_sensitivity", 0.8],
  ["refine_passes", 6], ["enable_antialias_detect", false], ["aa_tolerance", 10], ["curve_fit_error", 0.8],
  ["contour_simplify", 0.45], ["merge_segment_tolerance", 0.05], ["min_region_area", 50],
  ["max_merge_color_dist", 200], ["min_contour_area", 10], ["min_hole_area", 4],
];

/** Runs in the browser page or in Node. Same steps as VectorizerJob in web/src/wasm/vectorizer.ts. */
async function measure({ url, data, width, height, channels, params }) {
  const pixels = data instanceof Uint8Array ? data : new Uint8Array(await (await fetch(data)).arrayBuffer()).slice(-width * height * channels);
  const start = performance.now();
  const m = await (await import(url)).default();
  const job = m._nv_create(width, height, channels, 0);
  const error = () => m.UTF8ToString(m._nv_error());
  if (!job) throw new Error(error());
  const rowBytes = width * channels;
  const rows = Math.max(1, Math.min(height, Math.floor(2 ** 20 / rowBytes)));
  const buffer = m._malloc(rows * rowBytes);
  for (let y = 0; y < height; y += rows) {
    const n = Math.min(rows, height - y);
    m.HEAPU8.set(pixels.subarray(y * rowBytes, (y + n) * rowBytes), buffer);
    if (m._nv_put_rows(job, buffer, y, n)) throw new Error(error());
  }
  m._free(buffer);
  const config = m._malloc(params.length * 8);
  m.HEAPF64.set(params, config / 8);
  if (m._nv_run(job, config)) throw new Error(error());
  const svg = m._nv_svg(job) >>> 0;
  const text = new TextDecoder().decode(m.HEAPU8.subarray(svg, svg + m._nv_svg_size(job)));
  return { seconds: (performance.now() - start) / 1000, peak: m.HEAPU8.byteLength, shapes: m._nv_num_shapes(job), text };
}

function load(name) {
  const info = JSON.parse(readFileSync(join(DATA, `${name}.json`), "utf8"));
  const file = readFileSync(join(DATA, `${info.image}.npy`));
  const header = file.toString("latin1", 10, 10 + file.readUInt16LE(8));
  const shape = header.match(/'shape': \(([^)]*)\)/)[1].split(",").map(Number);
  const [height, width, channels] = [shape[0], shape[1], shape[2] || 1];
  const values = FIELDS.map(([key, value]) => Number(info.params[key] ?? value));
  return { info, file, width, height, channels, params: values };
}

if (args[0] === "--child") {
  const c = load(args[1]);
  const data = new Uint8Array(c.file.buffer, c.file.byteOffset, c.file.length).slice(-c.width * c.height * c.channels);
  const { file, info, ...input } = c;
  const result = await measure({ ...input, data, url: new URL(`file://${args[2]}/vectorizer.js`).href });
  console.log("RESULT " + JSON.stringify({ ...result, text: createHash("sha256").update(result.text).digest("hex") }));
  process.exit(0);
}

async function inNode(name) {
  const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--child", name, moduleDir], { encoding: "utf8", maxBuffer: 2 ** 28 });
  const lines = out.split("\n");
  return { ...JSON.parse(lines.find((l) => l.startsWith("RESULT ")).slice(7)), log: lines.filter((l) => l.startsWith("NVSTAGE")) };
}

let browser, server;
async function inChromium(name) {
  if (!browser) {
    const { chromium } = await import("@playwright/test");
    browser = await chromium.launch();
    server = createServer((request, response) => {
      const path = decodeURIComponent(request.url.split("?")[0]);
      const file = path === "/" ? null : path.startsWith("/data/") ? join(DATA, path.slice(6)) : join(moduleDir, path);
      if (file && /\/\.\.(\/|$)/.test(path)) return response.writeHead(404).end();
      const type = path.endsWith(".js") ? "text/javascript" : path.endsWith(".wasm") ? "application/wasm" : "text/html";
      try {
        response.setHeader("Content-Type", type);
        response.end(file ? readFileSync(file) : "<!doctype html>");
      } catch { response.writeHead(404).end(); }
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  const log = [];
  page.on("console", (message) => message.text().startsWith("NVSTAGE") && log.push(message.text()));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(origin);
  const { file, info, ...input } = load(name);
  // In a Worker, like the app
  const result = await page.evaluate(async ([source, value]) => {
    const code = `${source}; onmessage = async (e) => { try { postMessage({ ok: await measure(e.data) }); } catch (x) { postMessage({ error: String(x) }); } };`;
    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module" });
    const answer = await new Promise((done) => { worker.onmessage = (e) => done(e.data); worker.postMessage(value); });
    if (answer.error) throw new Error(answer.error);
    return answer.ok;
  }, [measure.toString(), { ...input, data: `${origin}/data/${info.image}.npy`, url: `${origin}/vectorizer.js` }]);
  await context.close();
  return { ...result, text: createHash("sha256").update(result.text).digest("hex"), log };
}

const wanted = args.filter((a) => !a.startsWith("--"));
const all = readdirSync(DATA).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
const names = all.filter((name) => wanted.includes(name) || wanted.includes(load(name).info.group));
if (names.length === 0) throw new Error("No matching case. Run tools/oracle/gen_vectorizer_large.py first.");
let failed = false;
for (const name of names) {
  const { info } = load(name);
  const runs = [];
  for (let i = 0; i < Number(option("runs", "3")); i++) runs.push(await (args.includes("--node") ? inNode(name) : inChromium(name)));
  const best = runs.reduce((a, b) => (b.seconds < a.seconds ? b : a));
  const same = runs.every((r) => r.text === info.svg_sha256);
  // Only a ratio: the rule for passing is in tolerances.json, and the computer must be idle.
  const one = info.upstream.one_thread;
  const oneThread = one?.one_thread_confirmed ? one.wall_s : null;
  failed ||= !same;
  const line = {
    name, where: args.includes("--node") ? "node" : "chromium", same, seconds: +best.seconds.toFixed(3),
    all: runs.map((r) => +r.seconds.toFixed(3)), wheel_one_thread: oneThread,
    wheel_18_threads: info.upstream["18_threads"]?.wall_s ?? null,
    wheel_default: info.upstream.default_threads.wall_s,
    ratio_to_one_thread: oneThread ? +(best.seconds / oneThread).toFixed(2) : null, peak_mib: Math.round(best.peak / 2 ** 20),
  };
  console.log(JSON.stringify(line));
  if (option("out")) appendFileSync(option("out"), JSON.stringify(line) + "\n");
  if (stages) {
    let first;
    for (const entry of best.log) {
      const [, time, ...text] = entry.split(" ");
      const label = text.join(" ");
      if (/^(TraceMask|AssembleContoursFromGraph label|MergeSmall|RefineLabelsBoundary)/.test(label)) continue;
      first ??= Number(time);
      console.log(`  ${((Number(time) - first) / 1000).toFixed(3)} ${label.slice(0, 80)}`);
    }
  }
}
await browser?.close();
server?.close();
process.exit(failed ? 1 : 0);
