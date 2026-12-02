// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Times and memory of the legacy SVG parser (Node, for information only). Compare with
 * `gen_legacysvg.py --bench`. Use a new process for each document:
 *
 *   LEGACYSVG_BENCH=large/shapes1000 pnpm --dir web exec vitest run test/core/legacy_svg_bench.test.ts \
 *     --disable-console-intercept
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { test } from "vitest";
import { analyzeLegacySvg, initLegacySvg } from "../../src/core/vector_engine/legacy_entry.ts";
import { geosMemoryBytes } from "../../src/wasm/geos.ts";
import { bytesOf } from "./legacy_svg_cases.ts";

const name = process.env.LEGACYSVG_BENCH;

/** `long_path` of tools/oracle/legacysvg_cases.py. */
function longPath(points: number): Uint8Array {
  const list = Array.from({ length: points }, (_, i) => {
    const t = 2 * Math.PI * i / points;
    const radius = 400 + 60 * Math.cos(37 * t);
    return `${(500 + radius * Math.cos(t)).toFixed(6)} ${(500 + radius * Math.sin(t)).toFixed(6)}`;
  });
  return new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1000 1000">' +
      `<path d="M${list.join("L")}Z" fill="teal" fill-rule="evenodd"/></svg>`,
  );
}

test.runIf(name)("legacy SVG benchmark", async () => {
  await initLegacySvg();
  const file = new URL("../../../tests/fixtures/legacysvg/documents.json.gz", import.meta.url);
  const svg = name === "path100k" ? longPath(100_000) : bytesOf(
    JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")).documents
      .find((item: { name: string }) => item.name === name).svg,
  );
  const before = process.memoryUsage().rss;
  for (const expandStrokeToFill of [false, true]) {
    const runs = Array.from({ length: 3 }, () => {
      const started = performance.now();
      const { stageTimings, shapeData, clippedShapes } =
        analyzeLegacySvg(svg, { targetWidthMm: 40, expandStrokeToFill });
      return { total: (performance.now() - started) / 1000, ...stageTimings, shapes: [shapeData.length, clippedShapes.length] };
    });
    const best = runs.reduce((a, b) => (b.total < a.total ? b : a));
    console.log(name, `expand=${expandStrokeToFill}`, JSON.stringify(best),
      `first=${runs[0]!.total.toFixed(3)}s geos=${geosMemoryBytes() / 2 ** 20}MiB`,
      `rss=${Math.round(process.memoryUsage().rss / 2 ** 20)}MiB (before ${Math.round(before / 2 ** 20)}MiB)`,
      `peak=${Math.round(process.resourceUsage().maxRSS / 2 ** 10)}MiB`);
  }
}, 600_000);
