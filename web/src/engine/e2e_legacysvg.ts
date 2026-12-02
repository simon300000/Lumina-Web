// SPDX-License-Identifier: AGPL-3.0-only

/** Compares the core samples of the legacy SVG parser in a compute Worker. See web/test/core/legacy_svg_core.ts. */
import type { CoreSamples } from "../../test/core/legacy_svg_core";
import { bytesOf, checkRun, newReport } from "../../test/core/legacy_svg_cases";
import { analyzeLegacySvg, initLegacySvg } from "../core/vector_engine/legacy_entry";
import { type MaybeGeometry, decodeGeometries, encodeGeometries } from "../wasm/geos";

export interface LegacySvgCheckResult {
  name: string;
  /** What breaks the rules in legacy_svg.test.ts. The sample fails unless this is empty. */
  differences: string[];
  /** Compared geometries, and how many of them have identical coordinates. */
  geometries: [compared: number, identical: number];
  /** SHA-256 of the clipped regions or the error, to compare browsers with each other. This decides nothing. */
  digest: string;
}

/** `samples` is the JSON text from `coreSamples()`: the API must not convert any number. */
export async function runLegacySvgCheck({ samples }: { samples: string }) {
  await initLegacySvg();
  const { documents, geometry, indices }: CoreSamples = JSON.parse(samples);
  const pool: MaybeGeometry[] = [];
  decodeGeometries({
    count: indices.length,
    ints: Int32Array.from(geometry.ints),
    scales: new Float64Array(geometry.scales),
    coords: Float64Array.from(geometry.coords),
  }).forEach((item, index) => { pool[indices[index]!] = item; });

  const results: LegacySvgCheckResult[] = [];
  for (const { name, svg, runs } of documents) {
    for (const run of runs) {
      const bytes = bytesOf(svg);
      const report = newReport();
      checkRun(report, bytes, run, pool, null);
      let data: Uint8Array<ArrayBuffer>;
      try {
        const { clippedShapes } = analyzeLegacySvg(bytes, {
          targetWidthMm: run.options.width, expandStrokeToFill: run.options.expand,
        });
        data = new Uint8Array(encodeGeometries(clippedShapes.map((item) => item.geometry)).coords.buffer as ArrayBuffer);
      } catch (error) {
        data = new TextEncoder().encode(String(error));
      }
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      results.push({
        name: `${name} ${JSON.stringify(run.options)}`,
        differences: report.differences,
        geometries: [report.geometries, report.identical],
        digest: Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(""),
      });
    }
  }
  return { scope: self.constructor.name, userAgent: navigator.userAgent, results };
}
