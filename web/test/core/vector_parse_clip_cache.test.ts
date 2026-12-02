// SPDX-License-Identifier: AGPL-3.0-only
//
// The session's parse/clip cache file (web/src/core/vector_engine/parse_clip_cache.ts), which replaces upstream's
// pickle in core/vector_engine.py (_serialize_vector_parse_clip_cache, _vector_parse_clip_cache_provenance,
// _read_vector_parse_clip_cache_artifact, _load_vector_parse_clip_cache_artifact and ..._by_provenance). Rules fixed
// on 2026-12-02, before the implementation.
//
// Known difference (main's decision): the file only has to be read back by the Web. It is UTF-8 JSON, not a pickle,
// and is not interchangeable with upstream's files. The cache key is legacysvg's (no file path), so it has 10 items
// where upstream has 11; the runtime check of the last five items therefore applies from 10 items.
//
// E (exact):
//   - Round trip: reading a written file gives the same entry: the same records with the same keys in the same
//     order, the same values (also -0, NaN, infinities, bigint, typed arrays, Maps with their key types and nested
//     records), geometries with the same type and the same coordinates, and the same SvgCoordinateDomain fields.
//   - The read accepts and refuses exactly as upstream: a wrong schema, an empty or missing key, a provenance that
//     does not match the key, other runtime values in the last five items of the key, an entry without
//     shape_data, clipped_shapes, silhouette, scale_factor or bbox, and bytes that cannot be decoded all give null,
//     never an error. Loading by key needs the same key; loading by provenance needs a non-empty string equal to
//     the provenance, and without shape data it gives an empty shape_data.
//   - Writing a value that cannot be encoded raises, so that nothing is silently dropped.
import { beforeAll, describe, expect, it } from "vitest";
import {
  type NativeSvgModule, loadNativeModule, nativeBuildIdentity, nativeRuntimeIdentity,
} from "../../src/core/native_svg_adapter.ts";
import { SvgCoordinateDomain } from "../../src/core/svg_coordinate_domain.ts";
import { type ParseClipCacheEntry, copyParseClipCacheEntry } from "../../src/core/vector_engine/legacy_cache.ts";
import {
  PARSE_CLIP_ARTIFACT_SCHEMA, loadParseClipCacheArtifact, loadParseClipCacheArtifactByProvenance,
  parseClipCacheProvenance, readParseClipCacheArtifact, serializeParseClipCache,
} from "../../src/core/vector_engine/parse_clip_cache.ts";
import { Polygon, fromWkt, initGeos, toWkbHex } from "../../src/wasm/geos.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { identical } from "./legacy_svg_compare.ts";

let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
  native = await loadNativeModule(1);
  return () => disposeSvgCore();
});

/** A key as legacy_cache.parseClipCacheKey makes it, with this runtime. */
function keyFor(module: NativeSvgModule | null, text = "<svg/>"): string {
  return JSON.stringify([60, 0.02, false, null, text, nativeBuildIdentity(module), 1, ...nativeRuntimeIdentity(module)]);
}

function entry(): ParseClipCacheEntry {
  const square = fromWkt("POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))");
  return {
    shape_data: [{ poly: square, color: [1, 2, 3], source_kind: "fill", native_paint_contributors: [{ source_kind: "fill", weight: 0.5 }] }],
    clipped_shapes: [
      { geometry: square, color: [1, 2, 3], draw_order: 0, odd: -0, missing: NaN, big: Infinity, small: -Infinity },
      { geometry: fromWkt("POLYGON EMPTY"), color: [4, 5, 6], draw_order: 1, wide: 2n ** 70n, rgba: new Float64Array([0.1, 0.2]) },
    ],
    silhouette: square,
    image_vectorizer_bounds: null,
    scale_factor: 0.123456789012345,
    bbox: [0, 0, 10, 10],
    parse_warnings: ["a warning"],
    geometry_stage_timings: { geometry_backend: "native", parse_s: 0.5, extra: new Map<number | string, unknown>([[1, "x"], ["1", "y"]]) },
    svg_coordinate_domain: new SvgCoordinateDomain({ sourceGridSize: 0.001, sourceMmPerUnit: 0.25, sourceBbox: [0, 0, 10, 10] }),
  };
}

const json = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("parse/clip cache file", () => {
  it("reads back exactly what was written", () => {
    const key = keyFor(native);
    // Loading restores the grid precision of the domain, as upstream's copy does: compare with that copy.
    const original = copyParseClipCacheEntry(entry());
    const loaded = loadParseClipCacheArtifact(serializeParseClipCache(key, entry()), key, native)!;
    expect(loaded).not.toBeNull();
    const [a, b] = [loaded.clipped_shapes, original.clipped_shapes];
    expect(a.map((r) => Object.keys(r))).toEqual(b.map((r) => Object.keys(r)));
    expect(Object.is(a[0]!.odd, -0) && Number.isNaN(a[0]!.missing) && a[0]!.big === Infinity && a[0]!.small === -Infinity).toBe(true);
    expect(a[1]!.wide).toBe(2n ** 70n);
    expect(a[1]!.rgba).toEqual(new Float64Array([0.1, 0.2]));
    expect(a.map((r) => toWkbHex(r.geometry as Polygon))).toEqual(b.map((r) => toWkbHex(r.geometry as Polygon)));
    expect(b.map((_, i) => [i, identical(a[i]!.geometry as Polygon, b[i]!.geometry as Polygon), (a[i]!.geometry as Polygon).geomType, (b[i]!.geometry as Polygon).geomType]))
      .toEqual(b.map((r, i) => [i, true, (r.geometry as Polygon).geomType, (r.geometry as Polygon).geomType]));
    expect((a[1]!.geometry as Polygon).isEmpty).toBe(true);
    expect(identical(loaded.silhouette, original.silhouette)).toBe(true);
    expect(loaded.shape_data[0]!.native_paint_contributors).toEqual([{ source_kind: "fill", weight: 0.5 }]);
    expect([loaded.scale_factor, loaded.bbox, loaded.parse_warnings, loaded.image_vectorizer_bounds]).toEqual(
      [original.scale_factor, original.bbox, original.parse_warnings, null]);
    expect([...(loaded.geometry_stage_timings.extra as Map<unknown, unknown>)]).toEqual([[1, "x"], ["1", "y"]]);
    expect(loaded.svg_coordinate_domain).toBeInstanceOf(SvgCoordinateDomain);
    expect({ ...loaded.svg_coordinate_domain }).toEqual({ ...original.svg_coordinate_domain });
    expect(json(serializeParseClipCache(key, original)).provenance).toBe(parseClipCacheProvenance(key));
  });

  it("refuses what upstream refuses, without an error", () => {
    const key = keyFor(native);
    const good = json(serializeParseClipCache(key, entry()));
    expect(readParseClipCacheArtifact(bytesOf(good), native)).not.toBeNull();
    const variants: Record<string, unknown> = {
      schema: { ...good, schema: "lumina_vector_parse_clip_cache_v6" },
      emptyKey: { ...good, cache_key: [] },
      missingKey: { ...good, cache_key: undefined },
      provenance: { ...good, provenance: good.provenance + " " },
      notObject: [good],
    };
    for (const field of ["shape_data", "clipped_shapes", "silhouette", "scale_factor", "bbox"]) {
      variants[`entry without ${field}`] = { ...good, entry: { o: good.entry.o.filter(([k]: [string]) => k !== field) } };
    }
    for (const [name, value] of Object.entries(variants)) {
      expect(readParseClipCacheArtifact(bytesOf(value), native), name).toBeNull();
    }
    for (const bad of [new Uint8Array([0xff, 0xfe]), new TextEncoder().encode("{"), new TextEncoder().encode("null")]) {
      expect(readParseClipCacheArtifact(bad, native)).toBeNull();
    }
    expect(good.schema).toBe(PARSE_CLIP_ARTIFACT_SCHEMA);
  });

  it("checks the runtime values at the end of the key", () => {
    const nativeKey = keyFor(native);
    const file = serializeParseClipCache(nativeKey, entry());
    expect(readParseClipCacheArtifact(file, native)).not.toBeNull();
    expect(readParseClipCacheArtifact(file, null)).toBeNull();
    const legacyKey = keyFor(null);
    expect(readParseClipCacheArtifact(serializeParseClipCache(legacyKey, entry()), null)).not.toBeNull();
    // Shorter keys, or keys whose third item from the end is not a backend name, are not checked (as upstream).
    const shortKey = JSON.stringify(["x", "native", 1, 2]);
    expect(readParseClipCacheArtifact(serializeParseClipCache(shortKey, entry()), null)).not.toBeNull();
  });

  it("loads by key or by provenance", () => {
    const key = keyFor(native);
    const file = serializeParseClipCache(key, entry());
    expect(loadParseClipCacheArtifact(file, keyFor(native, "<svg />"), native)).toBeNull();
    const provenance = parseClipCacheProvenance(key);
    expect(loadParseClipCacheArtifactByProvenance(file, provenance, native)!.shape_data).toHaveLength(1);
    expect(loadParseClipCacheArtifactByProvenance(file, provenance, native, { includeShapeData: false })!.shape_data).toEqual([]);
    for (const wrong of ["", provenance + "x", null as unknown as string]) {
      expect(loadParseClipCacheArtifactByProvenance(file, wrong, native)).toBeNull();
    }
    expect(loadParseClipCacheArtifact(null, key, native)).toBeNull();
  });

  it("refuses to write what it cannot read back", () => {
    const bad = { ...entry(), clipped_shapes: [{ geometry: null, color: [0, 0, 0], draw_order: 0, f: () => 1 }] };
    expect(() => serializeParseClipCache(keyFor(native), bad as unknown as ParseClipCacheEntry)).toThrow(TypeError);
  });
});
