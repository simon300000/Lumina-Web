// SPDX-License-Identifier: AGPL-3.0-only
// Compares api/visible_region_cache.ts and api/selection_state.ts with Lumina-Layers ec3df716
// (Python 3.12, NumPy 2.5.5, opencv-python 5.1.0.95, macOS arm64).
// Reference data: tools/oracle/gen_converter_selection.py. It must not be changed to make a test pass.
//
// Standards, written before any of these functions existed:
//   E  Everything is identical, without any tolerance:
//      - masks and label maps: dtype, shape and every value (compared by SHA-256 of all three);
//      - component numbers and order, region IDs, colours, areas, boxes and anchors;
//      - contours: loops, their order, start and points. Coordinates are float64 and only use + and *, so
//        tolerances.json (float64_basic_ops) also requires them to be equal. The same is true for pixel_scale;
//      - packed masks: shape, dtype and bytes;
//      - revisions, generations, tokens, session fields and the order in which they are written;
//      - error classes and texts, and the messages and fields of log lines.
//   In a log line, only elapsed_ms is not compared: it must be a number. In a cv2.error, the path before
//   "modules/" depends on the build and is removed; the rest is compared.
//   Inputs never change, also when they are views into a larger buffer. Results do not share memory with
//   inputs. The exceptions are those of upstream: the saved mask is the mask of its token.
//   When persistSelectionMask() raises an error, nothing has changed. This is stricter than upstream, which
//   has already changed some fields in the "persist_error" cases.
//
// Of core/color_similarity.py, only parse_hex_color() is ported. Standard E, written before it existed: the
// values, error class and text are identical for every recorded input. With it as the default, the
// same_color_remove and colors_set cases must still give the same results. They are also run with the
// recorded results.
// The rest waits for ΔE00. The tests pass its recorded results to the selection code. So the "delta_e" cases only test what happens after the colour differences were compared. They do NOT
// show that ΔE00, its threshold or the whole colour-range selection is correct. The reference data also has
// the distances and Lab values for a later test.
// These modules do not choose HTTP status codes. The routes in replace.py do.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, expect, test, vi } from "vitest";
import {
  SELECTION_MASK_KEY, SELECTION_REVISION_KEY, type ColorSimilarity,
  getSelectionMask, getSelectionRevision, mutateBrushAdd, mutateBrushStrokesAdd, mutateColorRangeToggle,
  mutateColorsSet, mutatePointRemove, mutatePointToggle, mutateSameColorRemove, mutateSameColorToggle,
  packAppliedRegionMask, persistSelectionMask, rasterizeBrushStroke, resolveRecipeOverrideMasks,
  resolveSelectionMask, selectionRegionId, selectionSummary, syncSelectionContentGeneration,
  unpackAppliedRegionMask,
} from "../src/api/selection_state";
import { SessionStore } from "../src/api/session_store";
import {
  VISIBLE_REGION_CACHE_KEY, VISIBLE_REGION_GENERATION_KEY, type VisibleRegionCache,
  buildVisibleRegionComponentCache, componentLabelsForColor, componentLabelsForMask, componentMask,
  componentMetadata, componentUnionMask, detectSingleComponentAtPoint, ensureComponentContours, getComponent,
  getComponentAt, getValidVisibleRegionCache, getVisibleRegionCacheBuildLock, getVisibleRegionGeneration,
  invalidateVisibleRegionCache, scheduleVisibleRegionCachePrewarm, unionMaskContours,
} from "../src/api/visible_region_cache";
import { parseHexColor } from "../src/core/color_similarity";
import { type NdArray, isNdArray } from "../src/core/ndarray";
import { BuiltinError, RuntimeError, ValueError } from "../src/engine/errors";
import { loadNpz } from "../src/lib/npy";
import { floatRepr } from "../src/lib/python_json";
import { loadOpenCV } from "../src/wasm/opencv";

const logged = vi.hoisted(() => [] as [string, Record<string, unknown>][]);
vi.mock("../src/api/structured_logging", () => ({
  getLogger: () => ({ debug: (message: string, extra: Record<string, unknown>) => logged.push([message, extra]) }),
}));

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = new URL("../../tests/fixtures/converter-selection/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const cv = await loadOpenCV();
const groups = fixture.groups as Record<string, any[]>;

const DTYPES: Record<string, string> = {
  bool: "|b1", uint8: "|u1", int8: "|i1", uint16: "<u2", int16: "<i2", uint32: "<u4", int32: "<i4",
  uint64: "<u8", int64: "<i8", float32: "<f4", float64: "<f8",
};

/** array_digest() in oracle_common.py */
function digest({ dtype, shape, data }: NdArray) {
  const hash = createHash("sha256").update(`${DTYPES[dtype]}|${shape.join(",")}|`);
  return hash.update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

/** A view into a larger buffer. The bytes around it must not change. */
const guards: Uint8Array[] = [];
function load(key: string): any {
  const { dtype, shape, data } = npz.get(key) as NdArray;
  const bytes = new Uint8Array(data.byteLength + 32).fill(0xa5);
  bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), 16);
  guards.push(bytes.subarray(0, 16), bytes.subarray(16 + data.byteLength));
  const view = new (data.constructor as any)(bytes.buffer, 16, data.length);
  return { dtype, shape: [...shape], data: view };
}
afterAll(() => {
  for (const guard of guards) expect(guard.every((byte) => byte === 0xa5)).toBe(true);
});

/** Input values from the fixture */
function decode(value: any): any {
  if (Array.isArray(value)) return value.map(decode);
  if (value === null || typeof value !== "object") return value;
  if (typeof value.array === "string") return load(value.array);
  if (typeof value.float === "string") return { nan: NaN, inf: Infinity, "-inf": -Infinity }[value.float as "nan"];
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
}

/** Makes values comparable: every array becomes its dtype, shape and SHA-256. */
function plain(value: any): any {
  if (isNdArray(value)) return { dtype: value.dtype, shape: value.shape, sha256: digest(value) };
  if (value instanceof Map) return [...value].map(plain);
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === "number" && !Number.isFinite(value)) return { float: value };
  if (value === null || typeof value !== "object") return value === 0 ? 0 : value; // -0 equals 0
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
}
const wanted = (value: any) => plain(decode(value));

/**
 * The Python dicts keyed by region ID are Maps in sessions. The references store them as JSON objects, whose
 * order JavaScript changes for keys such as "7". Only lookups depend on these inputs, not their order.
 */
const MAP_FIELDS = ["selected_region_masks", "recipe_override_applied_masks"];
const isPlainObject = (value: any) =>
  value !== null && typeof value === "object" && !isNdArray(value) && Object.getPrototypeOf(value) === Object.prototype;
function withMaps(session: Record<string, any>): Record<string, any> {
  for (const key of MAP_FIELDS) {
    if (isPlainObject(session[key])) session[key] = new Map(Object.entries(session[key]));
  }
  return session;
}
/** For comparing with the references: the Maps become objects again. */
function withObjects(session: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(session).map(([key, value]) =>
    [key, MAP_FIELDS.includes(key) && value instanceof Map ? Object.fromEntries(value) : value]));
}

function loadCache(name: string): VisibleRegionCache {
  const { data } = load(`cache:${name}:components`);
  return {
    ...fixture.caches[name],
    label_map: load(`cache:${name}:label_map`),
    components: Int32Array.from(data as Int32Array),
    contours: new Map(),
  };
}
const loadImage = (name: string) => ({
  ...fixture.images[name],
  matched_rgb: load(`image:${name}:matched_rgb`),
  mask_solid: load(`image:${name}:mask_solid`),
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function contoursOf(contours: number[][][]) {
  const points = contours.reduce((n, loop) => n + loop.length, 0);
  if (points <= 16) return contours;
  const hash = createHash("sha256").update(
    new Uint8Array(BigInt64Array.from(contours, (loop) => BigInt(loop.length)).buffer),
  );
  for (const loop of contours) hash.update(new Uint8Array(Float64Array.from(loop.flat()).buffer));
  return { loops: contours.length, points, sha256: hash.digest("hex") };
}

function componentsOf(cache: VisibleRegionCache) {
  const rows: unknown[][] = [];
  for (let label = 1; ; label++) {
    const c = getComponent(cache, label);
    if (!c) break;
    rows.push([label, c.region_id, c.color_hex, c.pixel_count, c.bbox, c.anchor]);
  }
  expect(cache.contours.size).toBe(0);
  if (rows.length <= 12) return rows;
  return { count: rows.length, sha256: sha(rows.map((row) => JSON.stringify(row)).join("\n")) };
}

function cacheOf(cache: VisibleRegionCache) {
  const { components: _components, contours: _contours, ...fields } = cache;
  ownsMemory(cache.label_map);
  return { ...fields, components: componentsOf(cache) };
}

function summaryOf(summary: any) {
  const { components } = summary;
  return {
    ...summary,
    contours: contoursOf(summary.contours),
    components: components.length <= 6
      ? components
      : { count: components.length, sha256: sha(JSON.stringify(components)) },
  };
}

function ownsMemory(array: NdArray) {
  expect(array.data.byteOffset).toBe(0);
  expect(array.data.byteLength).toBe(array.data.buffer.byteLength);
}

/** A recorded result, or its error */
function replay(recorded: any): any {
  if (!recorded.error) return decode(recorded.value);
  expect(recorded.error[0]).toBe("ValueError");
  throw new ValueError(recorded.error[1]);
}

function recordedColors(call?: any): { similarity: ColorSimilarity; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    similarity: {
      parseHexColor(text) {
        const recorded = fixture.parse_hex_color[text];
        expect(recorded, text).toBeDefined();
        return replay(recorded);
      },
      colorsWithinDeltaE(reference, candidates, tolerance) {
        calls += 1;
        expect(plain({ reference, candidates, tolerance })).toEqual(wanted({
          reference: call.reference, candidates: call.candidates, tolerance: call.tolerance,
        }));
        return replay(call);
      },
    },
  };
}

class RecordingStore {
  puts: string[] = [];
  fields: Record<string, unknown> = {};
  put(sessionId: string, key: string, value: unknown) {
    expect(sessionId).toBe("s");
    this.puts.push(key);
    this.fields[key] = value;
  }
}
const recordingStore = () => new RecordingStore() as RecordingStore & SessionStore;

/** Runs a tool and checks that the selection did not change and that the result is a new array. */
function tool(current: any, run: () => NdArray<"bool">) {
  const before = digest(current);
  const result = run();
  expect(digest(current)).toBe(before);
  ownsMemory(result);
  expect(result.data.buffer).not.toBe(current.data.buffer);
  return result;
}

const colors = recordedColors().similarity;
const brush = ([mask, hits]: [NdArray<"bool">, number]) => {
  ownsMemory(mask);
  return { mask, hits };
};

const FUNCTIONS: Record<string, (args: any, testCase: any) => unknown> = {
  build: (a) => {
    const image = loadImage(a.image);
    const before = plain(image);
    const result = cacheOf(buildVisibleRegionComponentCache(cv, image, { generation: a.generation }));
    expect(plain(image)).toEqual(before);
    return result;
  },
  build_bad: (a) => cacheOf(buildVisibleRegionComponentCache(cv, a.cache, { generation: a.generation })),
  pixel_scale: (a) =>
    buildVisibleRegionComponentCache(cv, { ...loadImage("row"), ...a }, { generation: 0 }).pixel_scale,
  detect: (a) => {
    const image = loadImage(a.image);
    const before = plain(image);
    const result = cacheOf(detectSingleComponentAtPoint(cv, image, a));
    expect(plain(image)).toEqual(before);
    return result;
  },
  detect_bad: (a) => cacheOf(detectSingleComponentAtPoint(cv, a.cache, a)),
  get_component_at: (a) => {
    const cache = loadCache(a.cache);
    const { label, component } = getComponentAt(cache, a.x, a.y);
    expect(component.contours).toBeNull();
    return { label, ...component, contours: undefined };
  },
  component_mask: (a) => componentMask(loadCache(a.cache), a.label),
  component_labels_for_color: (a) => componentLabelsForColor(loadCache(a.cache), a.color_hex),
  component_labels_for_mask: (a) => componentLabelsForMask(loadCache(a.cache), a.mask),
  component_union_mask: (a) => componentUnionMask(loadCache(a.cache), a.labels),
  component_metadata: (a) => componentMetadata(loadCache(a.cache), a.labels),
  ensure_component_contours: (a) => {
    const cache = loadCache(a.cache);
    const contours = ensureComponentContours(cache, a.label);
    // They are only computed once.
    expect(ensureComponentContours(cache, a.label)).toBe(contours);
    expect(getComponent(cache, a.label)!.contours).toBe(contours);
    return contoursOf(contours);
  },
  union_mask_contours: (a) => contoursOf(unionMaskContours(loadCache(a.cache), a.mask)),
  every_3x3_mask: (a) => {
    const cache = loadCache(a.cache);
    const json = (value: any, isFloat: boolean): string => {
      if (Array.isArray(value)) return `[${value.map((item) => json(item, true)).join(",")}]`;
      if (typeof value === "number") return isFloat ? floatRepr(value) : String(value);
      if (typeof value === "string") return JSON.stringify(value);
      return `{${Object.entries(value).map(([k, v]) => `"${k}":${json(v, false)}`).join(",")}}`;
    };
    let text = "";
    for (let bits = 0; bits < 512; bits++) {
      const data = Uint8Array.from({ length: 9 }, (_, i) => (bits >> i) & 1);
      text += json(contoursOf(unionMaskContours(cache, { dtype: "bool", shape: [3, 3], data })), false);
    }
    return sha(text);
  },
  point_toggle: (a) => tool(a.current, () => mutatePointToggle(loadCache(a.cache), a.current, a.x, a.y)),
  point_remove: (a) => tool(a.current, () => mutatePointRemove(loadCache(a.cache), a.current, a.x, a.y)),
  same_color_toggle: (a) => tool(a.current, () => mutateSameColorToggle(loadCache(a.cache), a.current, a)),
  same_color_remove: (a) =>
    tool(a.current, () => mutateSameColorRemove(loadCache(a.cache), a.current, a, colors)),
  colors_set: (a) => mutateColorsSet(loadCache(a.cache), a.color_hexes, colors),
  rasterize: (a) => rasterizeBrushStroke(cv, a.shape, a.points, a.radius),
  strokes_add: (a) => brush(mutateBrushStrokesAdd(cv, loadCache(a.cache), a.current, a.strokes, a.radius)),
  brush_add: (a) => brush(mutateBrushAdd(cv, loadCache(a.cache), a.current, a.points, a.radius)),
  point_limit: (a) => {
    const current: NdArray<"bool"> = { dtype: "bool", shape: [3, 4], data: new Uint8Array(12) };
    const strokes = a.counts.map((count: number) => Array.from({ length: count }, () => [0, 0]));
    return brush(mutateBrushStrokesAdd(cv, loadCache(a.cache), current, strokes, 0.5));
  },
  color_range_toggle: (a, testCase) => {
    const call = testCase.colors_within_delta_e;
    const { similarity, calls } = recordedColors(call);
    try {
      return tool(a.current, () => mutateColorRangeToggle(loadCache(a.cache), a.current, a, similarity));
    } finally {
      expect(calls()).toBe(call ? 1 : 0);
    }
  },
  get_selection_revision: (a) =>
    getSelectionRevision("value" in a ? { [SELECTION_REVISION_KEY]: a.value } : {}),
  get_visible_region_generation: (a) =>
    getVisibleRegionGeneration("value" in a ? { [VISIBLE_REGION_GENERATION_KEY]: a.value } : {}),
  selection_region_id: (a) => selectionRegionId(a.value),
  invalidate: (a) => {
    const session = { [VISIBLE_REGION_GENERATION_KEY]: a.value, [VISIBLE_REGION_CACHE_KEY]: {} };
    const store = recordingStore();
    invalidateVisibleRegionCache("s", store, session);
    return { session, fields: store.fields, puts: store.puts };
  },
  sync_selection_content_generation: (a, testCase) => {
    const session = { editor_selection_revision: 5 };
    const store = recordingStore();
    try {
      syncSelectionContentGeneration("s", store, session, a.value);
      return { session, fields: store.fields };
    } finally {
      expect(session).toEqual(testCase.after);
    }
  },
  get_valid: (a) => {
    const unit: any = loadCache("unit");
    const { generation: _generation, ...noGeneration } = unit;
    const cache = {
      valid: unit, old: unit, missing: null, array: { dtype: "float64", shape: [3, 4], data: new Float64Array(12) },
      "no generation": noGeneration, "no generation, -1": noGeneration, "no label map": { ...unit, label_map: null },
      "no components": { ...unit, components: null }, "text generation": { ...unit, generation: "3" },
    }[a.title as string];
    expect(cache).not.toBe(undefined);
    const result = getValidVisibleRegionCache({
      [VISIBLE_REGION_CACHE_KEY]: cache, [VISIBLE_REGION_GENERATION_KEY]: a.generation,
    });
    if (result !== null) expect(result).toBe(cache);
    return result !== null;
  },
  get_selection_mask: (a) => {
    const mask = getSelectionMask({ [SELECTION_MASK_KEY]: a.value }, a.shape);
    ownsMemory(mask);
    return mask;
  },
  resolve_selection_mask: (a) => {
    const session = { [SELECTION_MASK_KEY]: a.value, [SELECTION_REVISION_KEY]: a.revision };
    const mask = resolveSelectionMask(session, [3, 4], a.expected);
    ownsMemory(mask);
    return mask;
  },
  persist: (a) => {
    const session = withMaps(a.start);
    const masksBefore = session.selected_region_masks;
    const store = recordingStore();
    const inputBefore = digest(a.mask);
    const revision = persistSelectionMask("s", store, session, a.mask, a.options);
    expect(digest(a.mask)).toBe(inputBefore);
    const saved = session.editor_selection_mask;
    ownsMemory(saved);
    return {
      revision,
      session: withObjects(session),
      session_keys: Object.keys(session),
      region_ids: [...session.selected_region_masks.keys()],
      puts: store.puts,
      store_has_same_objects: Object.entries(store.fields).every(([key, value]) => session[key] === value),
      mask_was_copied: saved.data.buffer !== a.mask.data.buffer,
      token_is_saved_mask: session.selected_region_masks.get(selectionRegionId(revision)) === saved,
      region_masks_is_same_dict: session.selected_region_masks === masksBefore,
    };
  },
  persist_error: (a) => {
    const old: NdArray<"bool"> = { dtype: "bool", shape: [1, 2], data: Uint8Array.of(1, 0) };
    const masks = new Map([["__editor_selection__:6", old], ["region-1", old]]);
    const applied = new Map([["r", packAppliedRegionMask(old)]]);
    const session = {
      editor_selection_mask: old, editor_selection_revision: 6, selected_region_masks: masks,
      recipe_override_applied_masks: applied,
    };
    const store = recordingStore();
    try {
      const mask: NdArray<"bool"> = { dtype: "bool", shape: [1, 2], data: Uint8Array.of(1, 1) };
      return persistSelectionMask("s", store, session, mask, a.options);
    } finally {
      expect(store.puts).toEqual([]);
      expect(session).toEqual({
        editor_selection_mask: old, editor_selection_revision: 6, selected_region_masks: masks,
        recipe_override_applied_masks: applied,
      });
      expect(masks).toEqual(new Map([["__editor_selection__:6", old], ["region-1", old]]));
      expect([...old.data]).toEqual([1, 0]);
    }
  },
  pack: (a) => {
    const packed = packAppliedRegionMask(a.mask);
    ownsMemory(packed.packed);
    return packed;
  },
  unpack: (a) => {
    const mask = unpackAppliedRegionMask(a.value, a.shape);
    if (mask) ownsMemory(mask);
    return mask;
  },
  resolve_overrides: (a, testCase) => {
    const fallbacks: Record<string, NdArray> = Object.create(null);
    const calls: string[] = [];
    const legacyFallback = (regionId: string) => {
      calls.push(regionId);
      fallbacks[regionId] ??= legacyMask(regionId)!;
      return fallbacks[regionId] ?? null;
    };
    const session = withMaps(a.session);
    const before = plain(session);
    try {
      const result = resolveRecipeOverrideMasks(
        session, a.overrides, a.shape, a.fallback ? { legacyFallback } : {},
      );
      const buffers = [...result.values()].map((mask) => {
        ownsMemory(mask);
        return mask.data.buffer;
      });
      expect(new Set(buffers).size).toBe(buffers.length);
      for (const mask of Object.values(fallbacks)) expect(buffers).not.toContain(mask?.data.buffer);
      return result;
    } finally {
      expect(calls).toEqual(testCase.fallback_calls);
      expect(plain(session)).toEqual(before);
    }
  },
  summary: (a) => {
    const session = { editor_selection_mask: a.mask, editor_selection_revision: a.revision ?? 11 };
    const before = plain(session);
    const result = selectionSummary(session, loadCache(a.cache), loadImage(a.image).matched_rgb);
    expect(plain(session)).toEqual(before);
    return summaryOf(result);
  },
};

/** FALLBACKS in the generator. OLD is true in the first column of a 3x4 mask. */
function legacyMask(regionId: string): NdArray | null {
  const old = (height: number, width: number, value: number) =>
    Uint8Array.from({ length: height * width }, (_, i) =>
      (height === 4 ? i < width : i % width === 0) ? value : 0);
  switch (regionId) {
    case "legacy": return { dtype: "bool", shape: [3, 4], data: old(3, 4, 1) };
    case "empty": return { dtype: "bool", shape: [3, 4], data: new Uint8Array(12) };
    case "transposed": return { dtype: "bool", shape: [4, 3], data: old(4, 3, 1) };
    case "uint8": return { dtype: "uint8", shape: [3, 4], data: old(3, 4, 4) };
    case "flat": return { dtype: "bool", shape: [12], data: old(3, 4, 1) };
    default: return null;
  }
}

function errorOf(error: unknown): [string, string] {
  if (!(error instanceof BuiltinError)) throw error;
  return [error.name, withoutBuildPath(error.message)];
}
const withoutBuildPath = (message: string) => message.replace(/ \S*(?=modules\/)/, " ");

function outcome(run: () => unknown) {
  let value: unknown;
  try {
    value = run();
  } catch (error) {
    return { error: errorOf(error) };
  }
  return { value: plain(value) };
}

for (const [group, cases] of Object.entries(groups)) {
  if (group === "sequence" || group === "prewarm") continue;
  test.each(cases.map((testCase, i) => [i, testCase.fn, testCase] as const))(`${group} %i: %s`, (_i, fn, testCase) => {
    const result = outcome(() => FUNCTIONS[fn](decode(testCase.args), testCase));
    expect(result).toEqual(
      testCase.error
        ? { error: [testCase.error[0], withoutBuildPath(testCase.error[1])] }
        : { value: wanted(testCase.value) },
    );
  });
}

const parseCases = Object.entries(fixture.parse_hex_color as Record<string, any>);
test.each(parseCases.map(([text, recorded]) => [JSON.stringify(text), text, recorded] as const))(
  "parse_hex_color %s",
  (_name, text, recorded) => {
    expect(outcome(() => parseHexColor(text))).toEqual(recorded);
  },
);

const parseTools = groups.tools.filter(({ fn }) => fn === "same_color_remove" || fn === "colors_set");
test.each(parseTools.map((testCase, i) => [i, testCase.fn, testCase] as const))(
  "with the default parse_hex_color %i: %s",
  (_i, fn, testCase) => {
    const a = decode(testCase.args);
    const result = outcome(() =>
      fn === "colors_set"
        ? mutateColorsSet(loadCache(a.cache), a.color_hexes)
        : tool(a.current, () => mutateSameColorRemove(loadCache(a.cache), a.current, a)));
    expect(result).toEqual(testCase.error ? { error: testCase.error } : { value: wanted(testCase.value) });
  },
);

test("a sequence of 48 tool gestures", () => {
  const session: Record<string, any> = {};
  const store = recordingStore();
  const shape: [number, number] = [12, 16];
  groups.sequence.forEach((step, i) => {
    const cache = loadCache("paint");
    const current = getSelectionMask(session, shape);
    const { op, x, y } = step;
    const point = { x, y, color_hex: null };
    const run = (): NdArray<"bool"> => {
      switch (op) {
        case "point_toggle": return mutatePointToggle(cache, current, x, y);
        case "point_remove": return mutatePointRemove(cache, current, x, y);
        case "same_color_toggle": return mutateSameColorToggle(cache, current, point);
        case "same_color_remove": return mutateSameColorRemove(cache, current, point, colors);
        case "colors_set": return mutateColorsSet(cache, ["#ff0000", "#fefefe"], colors);
        case "brush": return mutateBrushAdd(cv, cache, current, [[x, y], [x / 2, y / 3]], 0.5 + i / 20)[0];
        default: return { dtype: "bool", shape: [...shape], data: new Uint8Array(12 * 16) };
      }
    };
    const actual: Record<string, unknown> = { op, x, y };
    let next: NdArray<"bool"> | undefined;
    try {
      next = run();
    } catch (error) {
      actual.error = errorOf(error);
    }
    if (next) {
      actual.changed = digest(next) !== digest(current);
      if (actual.changed) persistSelectionMask("s", store, session, next, { content_generation: 3 });
      actual.region_ids = [...(session.selected_region_masks ?? new Map()).keys()];
      actual.summary = summaryOf(selectionSummary(session, cache, loadImage("paint").matched_rgb));
      actual.mask = session.editor_selection_mask ?? null;
    }
    expect(plain(actual), `step ${i}`).toEqual(wanted(step));
  });
});

interface Prewarm {
  schedules: number[];
  start?: number;
  create?: boolean;
  cached?: number;
  fail?: number;
  preview?: boolean;
  during?: (store: SessionStore, sessionId: string) => unknown;
}
const PREWARMS: Record<string, Prewarm> = {
  once: { schedules: [0] },
  "no preview cache": { schedules: [0], preview: false },
  "no session": { schedules: [0], create: false },
  "same request twice": { schedules: [2, 2], start: 2 },
  "cache exists": { schedules: [2], start: 2, cached: 2 },
  "older cache exists": { schedules: [2], start: 2, cached: 1 },
  "older request": { schedules: [1], start: 2 },
  "content changes during the build": {
    schedules: [0], during: (store, id) => store.put(id, VISIBLE_REGION_GENERATION_KEY, 1),
  },
  "session closes during the build": { schedules: [0], during: (store, id) => store.close(id) },
  "failure, then retry": { schedules: [0, 0], fail: 1 },
};

test.each(groups.prewarm.map((testCase) => [testCase.args.title as string, testCase.value] as const))(
  "prewarm: %s",
  async (title, value) => {
    const options = PREWARMS[title];
    const store = new SessionStore();
    const sessionId = "prewarm1";
    if (options.create ?? true) {
      store.create(sessionId);
      store.put(sessionId, VISIBLE_REGION_GENERATION_KEY, options.start ?? 0);
    }
    if (options.cached !== undefined) {
      store.put(sessionId, VISIBLE_REGION_CACHE_KEY, { ...loadCache("unit"), generation: options.cached });
    }
    const builds: number[] = [];
    logged.length = 0;
    const build = async (previewCache: any, generation: number) => {
      builds.push(generation);
      const result = buildVisibleRegionComponentCache(cv, previewCache, { generation });
      await options.during?.(store, sessionId);
      if (builds.length <= (options.fail ?? 0)) throw new RuntimeError("build failed");
      return result;
    };
    for (const generation of options.schedules) {
      const previewCache = options.preview ?? true ? loadImage("unit") : null;
      scheduleVisibleRegionCachePrewarm(sessionId, store, previewCache, { generation, build });
      await getVisibleRegionCacheBuildLock(sessionId).run(() => {});
    }
    const session = store.get(sessionId);
    const log = logged.map(([message, { elapsed_ms, ...extra }]) => {
      if (extra.event === "visible_region_component_cache_built") expect(typeof elapsed_ms).toBe("number");
      else expect(elapsed_ms).toBeUndefined();
      return [message, extra];
    });
    expect({
      builds,
      session_exists: session !== null,
      cache_generation: session?.[VISIBLE_REGION_CACHE_KEY]?.generation ?? null,
      log,
    }).toEqual(value);
  },
);

test("every case is covered", () => {
  expect(Object.fromEntries(Object.entries(groups).map(([name, cases]) => [name, cases.length]))).toEqual({
    build: 33, detect: 283, scale: 79, query: 116, contours: 108, tools: 480, brush: 150, delta_e: 145,
    state: 152, packed: 206, summary: 60, sequence: 48, prewarm: 10,
  });
  expect([parseCases.length, parseTools.length]).toEqual([116, 198]);
});
