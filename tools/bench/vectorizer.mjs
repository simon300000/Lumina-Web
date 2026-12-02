// SPDX-License-Identifier: AGPL-3.0-only
// Measurements of the vectorizer that do not need a browser, to find slow steps and functions. Times for
// acceptance come from tests/e2e/vectorizer_bench.spec.ts instead. The images must exist
// (tools/oracle/gen_vectorizer_large.py).
//
//   node tools/bench/vectorizer.mjs --stages <case>     time of each step (build.sh wasm-profile)
//   node --cpu-prof tools/bench/vectorizer.mjs --child <case> [module directory]
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROOT, load, measure } from "./vectorizer_cases.mjs";

const [mode, name, directory = join(ROOT, "build/test/vectorizer-profile")] = process.argv.slice(2);
if (mode === "--child") {
  const { info, file, width, height, channels, params } = load(name);
  const data = new Uint8Array(file.buffer, file.byteOffset, file.length).slice(-width * height * channels);
  const url = new URL(`file://${resolve(directory)}/vectorizer.js`).href;
  const { text, ...result } = await measure({ url, data, width, height, channels, params });
  const same = createHash("sha256").update(text).digest("hex") === info.svg_sha256;
  console.log("RESULT " + JSON.stringify({ name, same, ...result }));
  process.exit(same ? 0 : 1);
} else if (mode === "--stages") {
  const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--child", name, directory],
    { encoding: "utf8", maxBuffer: 2 ** 28 });
  let first;
  for (const line of out.split("\n")) {
    if (line.startsWith("RESULT ")) console.log(line);
    if (!line.startsWith("NVSTAGE")) continue;
    const [, time, ...text] = line.split(" ");
    const label = text.join(" ");
    if (/^(TraceMask|AssembleContoursFromGraph label|MergeSmall|RefineLabelsBoundary)/.test(label)) continue;
    first ??= Number(time);
    console.log(`${((Number(time) - first) / 1000).toFixed(3)} ${label.slice(0, 90)}`);
  }
} else {
  throw new Error("Use --stages <case> or --child <case> [module directory]");
}
