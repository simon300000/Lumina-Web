// SPDX-License-Identifier: AGPL-3.0-only
// Runs core/color_merger.ts on the stored inputs. Used in Node by web/test/lut_color_merger.test.ts and in the
// Worker of each browser by lut_color_merger.spec.ts.
import { setLogSink } from "../../../../web/src/api/structured_logging.ts";
import { ColorMerger, type PaletteColor } from "../../../../web/src/core/color_merger.ts";
import { serializeError } from "../../../../web/src/engine/errors.ts";
import { pyRound } from "../../../../web/src/lib/py_builtins.ts";
import { floatRepr } from "../../../../web/src/lib/python_json.ts";
import { COLOR_RGB2LAB, loadOpenCV } from "../../../../web/src/wasm/opencv.ts";

type Pairs = [string, string][];
export type Outcome = { value: unknown } | { error: [type: string | null, message: string] };

export interface MergerFixture {
  distances: string[];
  distance_errors: [color: number[], result: Outcome][];
  builds: {
    palette: string[]; threshold: number | string; max_distance: number | string; map: Pairs; quality: number;
    rounded: number; logs: [level: string, message: string, fields: object][];
  }[];
  lookups: { palette: string[]; cases: { source: string; excluded: string[]; target: string | null }[] };
  applied: { image: number[][][]; map: Pairs; result: Outcome }[];
  quality: { palette: string[]; cases: { map: Pairs; result: Outcome }[] };
}

const rgb = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
const palette = (lines: string[]): PaletteColor[] =>
  lines.map((line) => line.split(" ") as [string, string])
    .map(([hex, percentage]) => ({ hex, color: rgb(hex), percentage: Number(percentage) }));
const limit = (value: number | string) =>
  typeof value === "number" ? value : { nan: NaN, inf: Infinity, "-inf": -Infinity }[value]!;

function attempt(call: () => unknown): Outcome {
  try {
    return { value: call() };
  } catch (error) {
    return { error: [serializeError(error).registered, (error as Error).message] };
  }
}

/** The results, in the same form as the fixture. */
export async function run(fixture: MergerFixture): Promise<unknown> {
  const cv = await loadOpenCV();
  const merger = new ColorMerger((data) =>
    Float64Array.from(cv.cvtColor({ data, height: 1, width: data.length / 3, channels: 3 }, COLOR_RGB2LAB).data));
  let logs: unknown[] = [];
  setLogSink((text) => {
    const { timestamp, module, level, message, ...fields } = JSON.parse(text) as Record<string, string>;
    logs.push([level, message, fields]);
  });
  return {
    distances: fixture.distances.map((line) => {
      const [a, b] = line.split(" ") as [string, string];
      return `${a} ${b} ${floatRepr(merger.calculateColorDistance(rgb(a), rgb(b)))}`;
    }),
    distance_errors: fixture.distance_errors.map(([color]) =>
      [color, attempt(() => merger.calculateColorDistance(color as [number, number, number], [0, 0, 0]))]),
    builds: fixture.builds.map((item) => {
      logs = [];
      const colors = palette(item.palette);
      const before = JSON.stringify(colors);
      const map = merger.buildMergeMap(colors, limit(item.threshold), limit(item.max_distance));
      const quality = merger.calculateQualityMetric(colors, [], map);
      if (JSON.stringify(colors) !== before) throw new Error("the palette was changed");
      return { ...item, map: [...map], quality, rounded: pyRound(quality, 2), logs };
    }),
    lookups: {
      ...fixture.lookups,
      cases: fixture.lookups.cases.map((item) => ({
        ...item,
        target: merger.findMergeTarget(item.source, palette(fixture.lookups.palette), 20, new Set(item.excluded)),
      })),
    },
    applied: fixture.applied.map((item) => {
      const [height, width] = [item.image.length, item.image[0]?.length ?? 0];
      const data = Uint8Array.from(item.image.flat(2));
      const result = attempt(() => {
        const merged = merger.applyColorMerging({ data, height, width, channels: 3 }, new Map(item.map));
        if (merged.data === data || !(merged.data instanceof Uint8Array)) throw new Error("not a uint8 copy");
        return Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) =>
          [...merged.data.subarray((y * width + x) * 3, (y * width + x + 1) * 3)]));
      });
      if (String(data) !== String(item.image.flat(2))) throw new Error("the image was changed");
      return { ...item, result };
    }),
    quality: {
      ...fixture.quality,
      cases: fixture.quality.cases.map((item) => ({
        ...item,
        result: attempt(() => merger.calculateQualityMetric(palette(fixture.quality.palette), [], new Map(item.map))),
      })),
    },
  };
}
