// SPDX-License-Identifier: AGPL-3.0-only
// Tests of concurrent work for api/visible_region_cache.ts and api/selection_state.ts. The expected results
// come from reading api/visible_region_cache.py, api/selection_state.py and the routes in replace.py at
// ec3df716. The "prewarm" cases in converter_selection.test.ts compare the same rules with upstream.
//
// Standards (all E), written before any of these functions existed:
//   - Only a result for the current generation is saved. A late result never replaces a newer cache.
//   - Equal requests build the cache once. After a failed build, the next request builds it again.
//   - A late result never creates a session that was closed, nor changes one that is closing.
//   - Sessions do not wait for each other. A request that needs the cache waits for a running build.
//   - selectionLock() runs gestures of one session one at a time. Code that has the lock can use it again.
//     Two gestures based on the same revision: the first is saved and the second is refused.
//   - After an error in a gesture, the mask, revision, tokens and applied recipe masks are the old ones.
//   - Caches survive being sent to another Worker, and the arrays of the preview cache are not detached.
import { expect, test } from "vitest";
import {
  getSelectionMask, getSelectionRevision, mutateColorRangeToggle, mutateColorsSet, mutatePointToggle,
  mutateSameColorRemove, mutateSameColorToggle, packAppliedRegionMask, persistSelectionMask, selectionLock,
} from "../src/api/selection_state";
import { SessionStore } from "../src/api/session_store";
import {
  VISIBLE_REGION_CACHE_KEY, VISIBLE_REGION_GENERATION_KEY, type VisibleRegionCache,
  buildVisibleRegionComponentCache, buildVisibleRegionsWorker, detectSingleComponentAtPoint,
  detectVisibleRegionWorker, ensureComponentContours, getValidVisibleRegionCache,
  getVisibleRegionCacheBuildLock, getVisibleRegionGeneration, invalidateVisibleRegionCache,
  scheduleVisibleRegionCachePrewarm, storeVisibleRegionComponentCache, visibleRegionInput,
} from "../src/api/visible_region_cache";
import type { NdArray } from "../src/core/ndarray";
import { NotImplementedError, RuntimeError, ValueError } from "../src/engine/errors";
import { type LockToken, sessionLocks } from "../src/engine/session_lock";
import { resultTransferList } from "../src/engine/tasks";
import { writeFile } from "../src/engine/storage";
import { loadOpenCV } from "../src/wasm/opencv";

const cv = await loadOpenCV();

/** Red, red, blue, red */
const preview = () => ({
  matched_rgb: {
    dtype: "uint8", shape: [1, 4, 3], data: Uint8Array.of(255, 0, 0, 255, 0, 0, 0, 0, 255, 255, 0, 0),
  } as NdArray<"uint8">,
  mask_solid: { dtype: "bool", shape: [1, 4], data: Uint8Array.of(1, 1, 1, 1) } as NdArray<"bool">,
  target_w: 4,
  target_width_mm: 2,
  material_matrix: { dtype: "int8", shape: [1, 4, 1], data: new Int8Array(4) } as NdArray<"int8">,
});
const built = (generation: number) => buildVisibleRegionComponentCache(cv, preview(), { generation });

/** A build that waits until the test lets it finish. */
function manualBuilds() {
  const waiting: { generation: number; finish: () => void; fail: () => void }[] = [];
  const build = (_previewCache: unknown, generation: number) =>
    new Promise<VisibleRegionCache>((resolve, reject) => {
      waiting.push({
        generation,
        finish: () => resolve(built(generation)),
        fail: () => reject(new RuntimeError("build failed")),
      });
    });
  return { waiting, build };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
let nextId = 0;
function newSession(store: SessionStore) {
  return store.create(`selection-async-${nextId++}`);
}

test("a late result for older content is dropped", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  const { waiting, build } = manualBuilds();
  scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  await settle();
  invalidateVisibleRegionCache(id, store, store.get(id)!);
  scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 1, build });
  await settle();
  expect(waiting.map((w) => w.generation)).toEqual([0]); // The second build waits for the first.
  waiting[0].finish();
  await settle();
  expect(store.get(id)![VISIBLE_REGION_CACHE_KEY]).toBeNull();
  expect(waiting.map((w) => w.generation)).toEqual([0, 1]);
  waiting[1].finish();
  await settle();
  expect(getValidVisibleRegionCache(store.get(id)!)!.generation).toBe(1);
});

test("requests at the same time build once, and a failure can be retried", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  const { waiting, build } = manualBuilds();
  for (let i = 0; i < 3; i++) scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  await settle();
  expect(waiting.length).toBe(1);
  waiting[0].fail();
  await settle();
  // The second request builds again, and the third one uses its result.
  expect(waiting.length).toBe(2);
  expect(store.get(id)![VISIBLE_REGION_CACHE_KEY]).toBeUndefined();
  waiting[1].finish();
  await settle();
  expect(waiting.length).toBe(2);
  expect(getValidVisibleRegionCache(store.get(id)!)).not.toBeNull();
});

test("a request that needs the cache waits for the build and uses its result", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  const { waiting, build } = manualBuilds();
  scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  let found: VisibleRegionCache | null = null;
  const request = getVisibleRegionCacheBuildLock(id).run(async (held) => {
    await getVisibleRegionCacheBuildLock(id).run(() => {
      found = getValidVisibleRegionCache(store.get(id)!);
    }, held);
  });
  await settle();
  expect(found).toBeNull();
  waiting[0].finish();
  await request;
  expect(found).toBe(store.get(id)![VISIBLE_REGION_CACHE_KEY]);
  expect(found).not.toBeNull();
});

test("sessions do not wait for each other", async () => {
  const store = new SessionStore();
  const { waiting, build } = manualBuilds();
  const ids = [newSession(store), newSession(store)];
  for (const id of ids) scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  await settle();
  expect(waiting.length).toBe(2);
  waiting[1].finish();
  await settle();
  expect(ids.map((id) => getValidVisibleRegionCache(store.get(id)!) !== null)).toEqual([false, true]);
  waiting[0].finish();
  await settle();
  expect(getValidVisibleRegionCache(store.get(ids[0])!)).not.toBeNull();
});

test("a late result does not bring back a closed session", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  const { waiting, build } = manualBuilds();
  scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  await settle();
  await store.close(id);
  waiting[0].finish();
  await settle();
  expect(store.exists(id)).toBe(false);
  expect(store.get(id)).toBeNull();
  expect(waiting.length).toBe(1); // The second request sees that the session is gone.
});

test("a late result does not change a session that is closing", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  const session = store.get(id)!;
  store.registerTempFile(id, await writeFile(new Uint8Array(4), ".npy"));
  const { waiting, build } = manualBuilds();
  scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  await settle();
  const closing = store.close(id);
  waiting[0].finish();
  await closing;
  await settle();
  expect(session[VISIBLE_REGION_CACHE_KEY]).toBeUndefined();
  expect(store.exists(id)).toBe(false);
});

test("a result saved by someone else is kept when the older build ends", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  const { waiting, build } = manualBuilds();
  scheduleVisibleRegionCachePrewarm(id, store, preview(), { generation: 0, build });
  await settle();
  invalidateVisibleRegionCache(id, store, store.get(id)!);
  const newer = built(1);
  storeVisibleRegionComponentCache(id, store, newer);
  waiting[0].finish();
  await settle();
  expect(store.get(id)![VISIBLE_REGION_CACHE_KEY]).toBe(newer);
  expect(getVisibleRegionGeneration(store.get(id)!)).toBe(1);
});

/** The parts of mutate_editor_selection() in replace.py that concern revisions and locks. */
const historyLock = sessionLocks();
async function gesture(
  store: SessionStore,
  id: string,
  base: number,
  change: (cache: VisibleRegionCache, current: NdArray<"bool">) => Promise<NdArray<"bool">>,
): Promise<number> {
  return historyLock(id).run(() =>
    selectionLock(id).run(async (held) => {
      const session = store.get(id)!;
      const revision = getSelectionRevision(session);
      if (revision !== base) throw new ValueError(`expected ${base}, current ${revision}`);
      const cache = session[VISIBLE_REGION_CACHE_KEY] as VisibleRegionCache;
      const next = await change(cache, getSelectionMask(session, [1, 4]));
      return persistWithLock(store, id, next, held);
    }));
}
const persistWithLock = (store: SessionStore, id: string, mask: NdArray<"bool">, held: LockToken) =>
  selectionLock(id).run(() =>
    persistSelectionMask(id, store, store.get(id)!, mask, { content_generation: 0 }), held);

test("gestures run one at a time and an old revision is refused", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  storeVisibleRegionComponentCache(id, store, built(0));
  const events: string[] = [];
  const toggle = (name: string, x: number) => async (cache: VisibleRegionCache, current: NdArray<"bool">) => {
    events.push(`${name} starts`);
    await settle();
    events.push(`${name} ends`);
    return mutatePointToggle(cache, current, x, 0);
  };
  const results = await Promise.allSettled([
    gesture(store, id, 0, toggle("a", 0)),
    gesture(store, id, 0, toggle("b", 2)),
    gesture(store, id, 1, toggle("c", 3)),
  ]);
  expect(events).toEqual(["a starts", "a ends", "c starts", "c ends"]);
  expect(results.map((r) => (r.status === "fulfilled" ? r.value : (r.reason as Error).message))).toEqual([
    1, "expected 0, current 1", 2,
  ]);
  const session = store.get(id)!;
  expect([...getSelectionMask(session, [1, 4]).data]).toEqual([1, 1, 0, 1]);
  expect([...session.selected_region_masks.keys()]).toEqual(["__editor_selection__:2"]);
  expect(session.selected_region_masks.get("__editor_selection__:2")).toBe(session.editor_selection_mask);
});

test("nothing changes after an error in a gesture, and the next gesture works", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  storeVisibleRegionComponentCache(id, store, built(0));
  await gesture(store, id, 0, async (cache, current) => mutatePointToggle(cache, current, 2, 0));
  const session = store.get(id)!;
  store.put(id, "recipe_override_applied_masks", new Map([["r", packAppliedRegionMask(session.editor_selection_mask)]]));
  const before = structuredClone(session);
  await expect(gesture(store, id, 1, async (_cache, current) => {
    current.data.fill(1); // A tool only has a copy of the selection.
    await settle();
    throw new RuntimeError("task failed");
  })).rejects.toThrow("task failed");
  await expect(gesture(store, id, 1, async (cache, current) => mutatePointToggle(cache, current, 9, 0)))
    .rejects.toThrow("Coordinates (9, 0) out of bounds for image 4x1.");
  expect(store.get(id)).toEqual(before);
  expect(await gesture(store, id, 1, async (cache, current) => mutatePointToggle(cache, current, 2, 0))).toBe(2);
  expect(store.get(id)!.selected_region_masks).toEqual(new Map());
  expect(store.get(id)!.recipe_override_applied_masks).toEqual(before.recipe_override_applied_masks);
});

test("saving a selection does not bring back a closed session", async () => {
  const store = new SessionStore();
  const id = newSession(store);
  const session = store.get(id)!;
  await store.close(id);
  persistSelectionMask(id, store, session, getSelectionMask(session, [1, 4]), { content_generation: 0 });
  expect(store.exists(id)).toBe(false);
});

test("the selection cannot be changed through its inputs or copies", () => {
  const store = new SessionStore();
  const id = newSession(store);
  const session = store.get(id)!;
  const mask: NdArray<"bool"> = { dtype: "bool", shape: [1, 4], data: Uint8Array.of(0, 1, 0, 0) };
  persistSelectionMask(id, store, session, mask, { content_generation: 0 });
  mask.data.fill(1);
  mask.shape[0] = 9;
  const copy = getSelectionMask(session, [1, 4]);
  expect([...copy.data]).toEqual([0, 1, 0, 0]);
  copy.data.fill(1);
  copy.shape[1] = 0;
  expect([...getSelectionMask(session, [1, 4]).data]).toEqual([0, 1, 0, 0]);
});

test("the worker functions give the same caches and do not detach the preview", async () => {
  const image = preview();
  const input = visibleRegionInput(image);
  expect(Object.keys(input).sort()).toEqual(["mask_solid", "matched_rgb", "target_w", "target_width_mm"]);
  const results = [
    [await buildVisibleRegionsWorker(structuredClone({ previewCache: input, generation: 4 })), built(4)],
    [
      await detectVisibleRegionWorker(structuredClone({ previewCache: input, generation: 4, x: 3, y: 0 })),
      detectSingleComponentAtPoint(cv, image, { generation: 4, x: 3, y: 0 }),
    ],
  ];
  for (const [result, direct] of results) {
    const transfer = resultTransferList(result) as ArrayBuffer[];
    expect(transfer).toEqual([result.label_map.data.buffer, result.components.buffer]);
    const received = structuredClone(result, { transfer });
    expect(received).toEqual(direct);
    const contours = ensureComponentContours(received, 1);
    expect(structuredClone(received).contours.get(1)).toEqual(contours);
  }
  expect(image.matched_rgb.data.length).toBe(12);
  expect(image.mask_solid.data.length).toBe(4);
});

test("only the tool that needs ΔE00 is not available yet", () => {
  const cache = built(0);
  const current: NdArray<"bool"> = { dtype: "bool", shape: [1, 4], data: new Uint8Array(4) };
  const point = { x: 0, y: 0, color_hex: null };
  for (const tolerance of [0, 5, -1]) {
    expect(() => mutateColorRangeToggle(cache, current, { ...point, tolerance })).toThrow(NotImplementedError);
  }
  expect([...mutateColorsSet(cache, ["#ff0000"]).data]).toEqual([1, 1, 0, 1]);
  expect([...mutateSameColorRemove(cache, mutateColorsSet(cache, ["0000FF", "#ff0000"]), point).data])
    .toEqual([0, 0, 1, 0]);
  expect([...mutateSameColorToggle(cache, current, point).data]).toEqual([1, 1, 0, 1]);
  expect(getVisibleRegionGeneration({ [VISIBLE_REGION_GENERATION_KEY]: 0 })).toBe(0);
});
