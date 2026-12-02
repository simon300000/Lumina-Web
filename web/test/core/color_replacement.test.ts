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
import { describe, it } from "vitest";

describe("ColorReplacementManager", () => {
  it.todo("matches every step of the reference");
});
