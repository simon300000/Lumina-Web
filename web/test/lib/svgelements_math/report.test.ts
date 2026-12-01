// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Writes all values that break the rules of svgelements.test.ts to build/svgelements-report/failures.json, with the
 * likely cause. This is not a test: it accepts nothing.
 *
 * Run: SVGELEMENTS_REPORT=1 pnpm exec vitest run test/lib/svgelements_math/report.test.ts   (in web/)
 *
 * A failing sample runs twice, with JavaScript's own functions and with the recorded results, and the decisions are
 * compared: the sign or range that floatMod sees (it selects the sweep and the quarter of an ellipse), whether the
 * cosine of the sweep was clamped, whether the radii were enlarged, and the number of cubics. The results come from
 * libm.json.gz and, for svgelements_extra, from a local recording. If one is missing, the decisions are unknown.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, it, vi } from "vitest";
import { initElementTree } from "../../../src/lib/element_tree.ts";
import { Arc } from "../../../src/lib/svgelements/index.ts";
import { type Difference, type Row, operand, runCase } from "../svgelements_cases.ts";

const state = vi.hoisted(() => ({
  recorded: null as Map<string, number> | null,
  missing: 0,
  decisions: [] as string[],
}));
vi.mock("../../../src/lib/py_math.ts", async (importOriginal) => {
  const original = await importOriginal<Record<string, any>>();
  const TAU = original.TAU as number;
  const quarter = (angle: number) => angle <= TAU / 4 ? "outer" : angle <= 3 * TAU / 4 ? "middle" : "outer";
  const replaced = Object.entries(original).map(([name, value]) => {
    if (!/^(a?sin|a?cos|a?tan|atan2|log|numpySin|numpyCos|floatMod|ceil|sqrt)$/.test(name)) return [name, value];
    return [name, (...args: number[]) => {
      const key = `${name} ${args.join(" ")}`;
      const isLibrary = !["floatMod", "ceil", "sqrt"].includes(name);
      let result = value(...args) as number;
      if (isLibrary && state.recorded !== null) {
        const recorded = state.recorded.get(key);
        if (recorded !== undefined) result = recorded;
        else if (!Number.isNaN(result) && !name.startsWith("numpy")) state.missing += 1;
      }
      if (name === "acos") state.decisions.push(Math.abs(args[0]!) === 1 ? "acos clamped" : "acos");
      if (name === "asin") state.decisions.push(args[0] === 1 ? "asin limit" : "asin");
      if (name === "ceil") state.decisions.push(`ceil ${result}`);
      if (name === "sqrt") state.decisions.push("sqrt");
      if (name === "floatMod") {
        state.decisions.push(args[1] === TAU ? `quarter ${quarter(result)}` : `sign ${Math.sign(args[0]!)}`);
      }
      return result;
    }];
  });
  return Object.fromEntries(replaced) as object;
});

const repository = new URL("../../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repository));
const load = (name: string): any => JSON.parse(gunzipSync(read(`tests/fixtures/${name}.json.gz`)).toString("utf8"));

function recordedResults(functions: Record<string, (number | string)[][]>): Map<string, number> {
  const float = (value: number | string) => operand(value) as number;
  return new Map(Object.entries(functions).flatMap(([name, rows]) =>
    rows.map((row) => [`${name} ${row.slice(0, -1).map(float).join(" ")}`, float(row.at(-1)!)] as const)
  ));
}

/** An arc as it was written, with the reasons why it can amplify a small error. */
function describeArc(start: any, rx: number, ry: number, rotation: number | null, end: any): Row | null {
  const numbers = [start?.x, start?.y, end?.x ?? end?.[0], end?.y ?? end?.[1]];
  if (numbers.some((value) => typeof value !== "number") || rx === 0 || ry === 0) return null;
  const [x0, y0, x1, y1] = numbers as number[];
  const angle = (rotation ?? 0) * Math.PI / 180;
  const dx = (x0! - x1!) / 2;
  const dy = (y0! - y1!) / 2;
  const halfChord = Math.hypot(
    (Math.cos(angle) * dx + Math.sin(angle) * dy) / rx,
    (Math.cos(angle) * dy - Math.sin(angle) * dx) / ry,
  );
  if (halfChord === 0) return null;
  const causes: string[] = [];
  if (halfChord > 1) causes.push("enlarged radii");
  if (Math.abs(halfChord - 1) < 1e-6) causes.push("near sqrt(1 - x)");
  if (Math.max(rx, ry) / (2 * Math.hypot(dx, dy)) > 1000) causes.push("huge radius");
  if ((rotation ?? 0) % 360 !== 0) causes.push("rotated");
  return { rx, ry, rotation, halfChord, causes };
}

const LEVELS: [number, string][] = [
  [1e-12, "<= 1e-12"], [1e-10, "1e-12 to 1e-10"], [1e-8, "1e-10 to 1e-8"], [1e-6, "1e-8 to 1e-6"],
  [1e-3, "1e-6 to 1e-3"], [0.1, "1e-3 to 0.1"], [Infinity, "> 0.1"],
];

function level({ structure, absolute }: Difference): string {
  if (structure || absolute === null) return "structure";
  if (Math.abs(absolute - 2 * Math.PI) < 1e-6) return "2 pi (equal angle, other branch)";
  return LEVELS.find(([limit]) => absolute <= limit)![1];
}

const isRealFile = (name: string) => /\.svg$/.test(name);

beforeAll(initElementTree);

describe.runIf(process.env.SVGELEMENTS_REPORT)("report", () => {
  it("writes all failures", { timeout: 1_200_000 }, () => {
    const arcs: (Row | null)[] = [];
    const fromSvg = Arc.fromSvg;
    vi.spyOn(Arc, "fromSvg").mockImplementation((...args) => {
      arcs.push(describeArc(args[0], args[1], args[2], args[3], args[6]));
      return fromSvg.apply(Arc, args);
    });
    const library = load("svgelements/libm");
    const extra = "build/oracle/data/python/libm-extra.json";
    const recordings: Record<string, Map<string, number> | null> = {
      svgelements: recordedResults(library.functions),
      svgelements_extra: existsSync(new URL(extra, repository))
        ? recordedResults(JSON.parse(read(extra).toString("utf8")).functions)
        : null,
    };

    const failures: Row[] = [];
    const groups: Record<string, { passed: number; failed: number }> = {};
    const levels: Record<string, { values: number; samples: Set<string> }> = {};
    for (const directory of Object.keys(recordings)) {
      const sections = directory === "svgelements" ? ["paths", "transforms", "shapes", "documents"] : ["paths", "documents"];
      for (const section of sections) {
        const data = load(`${directory}/${section}`);
        ((data.cases ?? data) as Row[]).forEach((item, index) => {
          if (/<(?:[\w.-]+:)?(?:text|tspan)\b/.test(item.source ?? "")) return;
          const name = `${directory}/${section} ${index}`;
          arcs.length = 0;
          state.decisions = [];
          const { differences } = runCase(section, item, data.options);
          const own = state.decisions;
          const sampleArcs = arcs.filter((arc) => arc !== null);
          const causes = [...new Set(sampleArcs.flatMap((arc) => arc.causes as string[]))];

          const tags = [`all of ${directory}/${section}`, ...causes.map((cause) => `arc: ${cause}`)];
          if (item.category) tags.push(`category: ${item.category}`);
          if (isRealFile(item.name ?? "")) {
            const isOutput = item.name.endsWith("default-output.svg");
            tags.push(isOutput ? "real: default vectorizer output" : `real: ${item.category ? "repository" : "common/svg"}`);
          }
          for (const tag of tags) {
            groups[tag] ??= { passed: 0, failed: 0 };
            groups[tag][differences.length === 0 ? "passed" : "failed"] += 1;
          }
          if (differences.length === 0) return;

          const recorded = recordings[directory] ?? null;
          let decisions: string | Row = "unknown: no recorded results";
          let diagnosis = "not possible";
          if (recorded !== null) {
            state.recorded = recorded;
            state.missing = 0;
            state.decisions = [];
            const replayed = runCase(section, item, data.options);
            state.recorded = null;
            diagnosis = `${replayed.differences.length} values differ, ${state.missing} unknown arguments`;
            const at = Math.max(own.length, state.decisions.length) === 0
              ? -1
              : Array.from({ length: Math.max(own.length, state.decisions.length) })
                .findIndex((_, i) => own[i] !== state.decisions[i]);
            decisions = at < 0
              ? "unchanged"
              : { first: at, web: own[at] ?? "none", original: state.decisions[at] ?? "none" };
          }
          for (const difference of differences) {
            const entry = levels[level(difference)] ??= { values: 0, samples: new Set() };
            entry.values += 1;
            entry.samples.add(name);
          }
          failures.push({
            name,
            input: item.d ?? item.text ?? (item.attributes ? { type: item.type, ...item.attributes } : item.source),
            causes,
            arcs: sampleArcs.filter((arc) => arc.causes.length > 0).slice(0, 10),
            structureChanged: differences.some(({ structure }) => structure),
            decisions,
            diagnosis,
            values: differences.map((difference) => ({ ...difference, level: level(difference) })),
          });
        });
      }
    }
    mkdirSync(new URL("build/svgelements-report/", repository), { recursive: true });
    const summary = {
      groups,
      levels: Object.fromEntries(
        Object.entries(levels).map(([name, { values, samples }]) => [name, { values, samples: [...samples] }]),
      ),
    };
    writeFileSync(
      new URL("build/svgelements-report/failures.json", repository),
      JSON.stringify({ ...summary, failures }, null, 1),
    );
  });
});
