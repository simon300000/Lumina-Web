// SPDX-License-Identifier: AGPL-3.0-only
//
// ColorReplacementManager (web/src/core/color_replacement.ts) against core/color_replacement.py. Rules fixed on
// 2026-12-02, before the reference was generated and before the implementation.
//
// Reference: tests/fixtures/color_replacement/cases.json (tools/oracle/gen_color_replacement.py): steps on one
// manager, each with its result or error.
//
// E (exact) for every step: the result (colours, booleans, counts, hex strings, the order of mappings in
// get_all_replacements and to_dict, every value of apply_to_image and its shape and dtype), and for errors the
// Python type and message.
//
// Known difference: the Web has no tuples. Colours are arrays, and results that are tuples upstream are arrays.
// An error message that shows a tuple argument would show it as a list; the reference only passes lists.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ColorReplacementManager } from "../../src/core/color_replacement.ts";

const cases = JSON.parse(readFileSync(new URL("../../../tests/fixtures/color_replacement/cases.json", import.meta.url), "utf8"));

/** Arguments: {"f": ...} floats and {"pairs": ...} dicts (as a Map, keeping order and key types). */
function arg(value: any): any {
  if (Array.isArray(value)) return value.map(arg);
  if (value !== null && typeof value === "object") {
    if ("f" in value) return value.f === "nan" ? NaN : value.f === "inf" ? Infinity : -Infinity;
    if ("pairs" in value) return new Map(value.pairs.map(([k, v]: [unknown, unknown]) => [arg(k), arg(v)]));
  }
  return value;
}

/** The Web result in the reference's form: arrays for tuples, pairs for dicts and Python-like ndarrays. */
function asReference(op: string, value: any): any {
  if (value === undefined || value === null) return null;
  if (op === "get_all_replacements") return { pairs: value.map(([a, b]: number[][]) => [{ tuple: a }, { tuple: b }]) };
  if (op === "to_dict") return { pairs: Object.entries(value) };
  if (op === "apply") return { ndarray: "|u1", shape: value.shape, data: Array.from(value.data) };
  if (Array.isArray(value)) return { tuple: value };
  return value;
}

describe("ColorReplacementManager", () => {
  for (const [name, steps] of Object.entries(cases) as [string, any[]][]) {
    it(`matches every step: ${name}`, () => {
      let manager = new ColorReplacementManager();
      const found = steps.map((step) => {
        const args = arg(step.args);
        try {
          let value: unknown;
          switch (step.op) {
            case "from_dict": manager = ColorReplacementManager.fromDict(args[0]); value = null; break;
            case "validate": value = ColorReplacementManager.validateColor(args[0]); break;
            case "hex": value = ColorReplacementManager.hexToColor(args[0]); break;
            case "to_hex": value = ColorReplacementManager.colorToHex(args[0]); break;
            case "len": value = manager.size; break;
            case "contains": value = manager.contains(args[0]); break;
            case "apply": {
              const [data, shape] = args;
              value = manager.applyToImage({ dtype: "uint8", shape, data: Uint8Array.from(data) });
              break;
            }
            case "add_replacement": manager.addReplacement(args[0], args[1]); value = null; break;
            case "remove_replacement": value = manager.removeReplacement(args[0]); break;
            case "get_replacement": value = manager.getReplacement(args[0]); break;
            case "get_all_replacements": value = manager.getAllReplacements(); break;
            case "to_dict": value = manager.toDict(); break;
            case "clear": manager.clear(); value = null; break;
            default: throw new Error(`unknown step ${step.op}`);
          }
          return { op: step.op, args: step.args, result: asReference(step.op, value) };
        } catch (error) {
          if (!(error instanceof Error) || error.name === "Error") throw error;
          return { op: step.op, args: step.args, error: [error.name, error.message] };
        }
      });
      expect(found).toEqual(steps);
    });
  }
});
