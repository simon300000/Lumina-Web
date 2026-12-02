// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Additional rules for `lib/element_tree.ts`, with separate reference data (`isolated.json.gz`).
 *
 * **These rules are a correction that was written after the first results were seen.** They do not replace
 * `element_tree.test.ts`. Its rules, its reference data (unchanged) and its known failure stay, and its results
 * are always reported separately from the results of this file.
 *
 * Why: with the original rules, one comparison fails. For `nested/entities` with 1,000 entities, the stored
 * result of `deepcopy(root)` is RecursionError. The generator ran tostring and write on the same tree first.
 * Both raised RecursionError. Reference cycles kept the tracebacks, and so the elements, alive until the
 * next garbage collection. `deepcopy` uses the Python stack for elements that something else also refers to.
 * This was confirmed in the sandbox: without the two failures, the copy succeeds.
 *
 * Basis: the product never does this. In upstream at ec3df716, every production use of tostring, write and
 * deepcopy on elements was checked, with the try blocks around it and around its callers:
 *  - `_filtered_svg_source_for_vector_parse` (tostring) and `_surface_svg_source` (write): nothing catches a
 *    failure inside `_parse_svg` or `parse_svg_geometry`.
 *  - `_clip_path_base_geometry` copies into a new fragment, and only then calls tostring on the fragment. A
 *    failure becomes ValueError. No caller inside `_parse_svg` catches it, so no more elements are copied.
 *  - `generate.py` and `artwork.py` only call write. Later attempts parse the file again (a new tree), and
 *    the thread pools do not use elements.
 *
 * Scope: only results that an earlier failure in the same process can change:
 *  - `outputs`: every result in `output` of a document in `documents.json.gz`, if the document is in the group
 *    `nested` or if any of its `output` results is an error.
 *  - `recursion`: every row of `recursion.json.gz`, at the same four depths as before.
 *  - `flows`: the steps of the product, in the same order (see below).
 * Everything else keeps its original reference data.
 *
 * How: each result comes from its own new Python process in the oracle sandbox. The process parses the document
 * again and then only does the steps of that result, directly at the module level (caller depth 1) or, for
 * `recursion`, at the caller depth of the row. Nothing calls the garbage collector.
 *  - outputs 0 to 2: parse, then tostring(root), write(root) or deepcopy(root).
 *  - outputs 3 to 6, for each of the first two children: parse, then tostring(child); or parse,
 *    deepcopy(child), then write(copy).
 *  - flow `filter`: parse, tostring(root). Flow `surface`: parse, write(root).
 *  - flow `clip`: parse; index the elements that have an id, with the recursion of upstream (the index keeps
 *    references to them, so they are `isHeld`); create a new svg element; append a deepcopy of each child of
 *    the clipPath; tostring of the new element. The result includes the step that failed. The tested
 *    depths are in the range where upstream's own recursion for the index works. Deeper documents stop in
 *    vector_engine.py before they reach this code.
 *  - flow `recover`: as `clip`, but after a failure on a tree that is too deep, which is then dropped. As in the
 *    product, the next attempt parses its document again.
 *
 * Comparison: exact (level E), as in `element_tree.test.ts`: the same class and `str(error)` of each error, the
 * same bytes and the same trees. Long values are compared by length and SHA-256.
 *
 * Not compared, and counted as skipped: deepcopy of trees with more than 50,000 levels. Python crashes there
 * when its native stack is full, so there is no Python result (the original data uses the tree itself instead).
 *
 * Use of the new data: before the Web code runs on it, `gen_element_tree_isolated.py --compare` compares every
 * result in `outputs` and `recursion` with the original data and lists all differences. The new data may only
 * be used if
 *  1. deepcopy(root) of `nested/entities` with 1,000 entities is the only difference, and
 *  2. the Web result for it (behavior, error class and text) is the same as the new data.
 * If there is any other difference, the work stops and the difference is reported. Nothing is updated.
 *
 * The Web code does not imitate Python's tracebacks or garbage collection.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { MemoryError, RecursionError } from "../../src/engine/errors.ts";
import {
  deepcopy,
  Element,
  initElementTree,
  parse,
  tostring,
  write,
} from "../../src/lib/element_tree.ts";
import { loadExpat } from "../../src/wasm/expat.ts";

const LIMIT = 3000;
const SVG = "http://www.w3.org/2000/svg";
const directory = new URL("../../../tests/fixtures/element_tree/", import.meta.url);
const load = (name: string) => JSON.parse(gunzipSync(readFileSync(new URL(name, directory))).toString("utf8"));

type Json = unknown;
type Input = [string, number][];

interface Fixture {
  /** `document` is the index in `documents.json.gz`. `result` is null when there is no Python result. */
  outputs: { name: string; document: number; item: number; result: Json }[];
  recursion: {
    function: "tostring" | "write" | "deepcopy_held";
    shape: string;
    caller: number;
    /** The result at each depth; null is success. */
    results: [depth: number, result: Json][];
  }[];
  flows: { flow: "filter" | "surface" | "clip" | "recover"; shape: string; depth: number; input: Input; result: Json }[];
}

function inputBytes(input: Input): Uint8Array {
  const parts = input.map(([text, count]) => {
    const part = Buffer.from(text, "latin1");
    return Buffer.alloc(part.length * count, part);
  });
  return new Uint8Array(Buffer.concat(parts));
}

function compact(value: Json): Json {
  const json = Buffer.from(JSON.stringify(value), "utf8");
  if (json.length <= LIMIT) return value;
  return { bytes: json.length, sha256: createHash("sha256").update(json).digest("hex") };
}

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");

function attempt(action: () => Json): Json {
  try {
    return compact(action());
  } catch (error) {
    if (!(error instanceof RecursionError)) throw error; // no other error is expected here
    return { error: [error.name, error.message] };
  }
}

function treeJson(root: Element): Json {
  const rows: Json[] = [];
  const stack: [Element, number][] = [[root, 0]];
  while (stack.length > 0) {
    const [element, depth] = stack.pop()!;
    rows.push([depth, element.tag, [...element.attrib], element.text, element.tail]);
    const children = [...element];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push([children[i]!, depth + 1]);
  }
  return rows;
}

function runOutput(data: Uint8Array, item: number): Json {
  const root = parse(data);
  if (item === 0) return attempt(() => latin1(tostring(root)));
  if (item === 1) return attempt(() => latin1(write(root)));
  if (item === 2) return attempt(() => treeJson(deepcopy(root)));
  const child = [...root][Math.floor((item - 3) / 2)]!;
  return item % 2 === 1
    ? attempt(() => latin1(tostring(child)))
    : attempt(() => latin1(write(deepcopy(child))));
}

function runClip(data: Uint8Array): Json {
  const root = parse(data);
  const held = new Map<string, Element>(); // setdefault: the first element with an id
  let definition: Element | undefined;
  for (const element of root.iter()) {
    const id = element.get("id");
    if (id && !held.has(id)) held.set(id, element);
    if (id && element.tag === `{${SVG}}clipPath`) definition = element;
  }
  const heldElements = new Set(held.values());
  const fragment = new Element(`{${SVG}}svg`);
  let step = "deepcopy";
  try {
    for (const child of [...definition!]) {
      fragment.append(deepcopy(child, { isHeld: (element) => heldElements.has(element) }));
    }
    step = "tostring";
    return ["done", compact(latin1(tostring(fragment)))];
  } catch (error) {
    if (!(error instanceof RecursionError)) throw error;
    return [step, { error: [error.name, error.message] }];
  }
}

const fixture = load("isolated.json.gz") as Fixture;
const documents = (load("documents.json.gz") as { cases: { input: Input }[] }).cases;
const shapes = (load("recursion.json.gz") as { shapes: Record<string, [string, string, string]> }).shapes;

beforeAll(initElementTree);

describe("outputs", () => {
  for (const { name, document, item, result } of fixture.outputs) {
    it.skipIf(result === null)(`${name} #${document} item ${item}`, () => {
      expect(runOutput(inputBytes(documents[document]!.input), item)).toEqual(result);
    });
  }
});

describe("recursion", () => {
  for (const row of fixture.recursion) {
    it(`${row.function} ${row.shape} caller ${row.caller}`, () => {
      const [open, leaf, close] = shapes[row.shape]!;
      for (const [depth, expected] of row.results) {
        const bytes = inputBytes([[open, depth - 1], [leaf, 1], [close, depth - 1]]);
        const root = parse(row.shape === "namespaces" && depth > 1 ? bytes.subarray(0, -1) : bytes);
        const actual = attempt(() => {
          if (row.function === "tostring") tostring(root, row.caller);
          else if (row.function === "write") write(root, row.caller);
          else deepcopy(root, { callerDepth: row.caller, isHeld: () => true });
          return null;
        });
        expect(actual, `depth ${depth}`).toEqual(expected);
      }
    });
  }
});

describe("flows", () => {
  for (const { flow, shape, depth, input, result } of fixture.flows) {
    it(`${flow} ${shape} depth ${depth}`, () => {
      const data = inputBytes(input);
      if (flow === "filter") {
        expect(attempt(() => latin1(tostring(parse(data))))).toEqual(result);
      } else if (flow === "surface") {
        expect(attempt(() => latin1(write(parse(data))))).toEqual(result);
      } else {
        if (flow === "recover") {
          expect(() => tostring(parse(inputBytes([["<a>", 5000], ["</a>", 5000]])))).toThrow(RecursionError);
        }
        expect(runClip(data)).toEqual(result);
      }
    });
  }

  it("clip works again after native memory ran out", { timeout: 120_000 }, async () => {
    const module = await loadExpat();
    const sample = fixture.flows.find(({ flow, depth }) => flow === "clip" && depth === 100)!;
    const data = inputBytes(sample.input);
    const blocks: number[] = [];
    try {
      for (let size = 2 ** 30; size >= 16; size /= 2) {
        for (let block = module._malloc(size); block !== 0; block = module._malloc(size)) blocks.push(block);
      }
      expect(() => runClip(data)).toThrow(MemoryError);
    } finally {
      for (const block of blocks) module._free(block);
    }
    expect(runClip(data)).toEqual(sample.result);
  });
});
