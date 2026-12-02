// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares layered_coordinate_domain.ts with upstream. Everything is E (see `rules` in
 * tests/fixtures/layered_domain/cases.json). The rules, references and this file were
 * committed before the module was written.
 */
import { describe, expect, test } from "vitest";
import {
  LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY, LAYERED_COORDINATE_DOMAIN_KEY, LayeredCoordinateDomain,
  attachLayeredCoordinateDomain, certifyLayeredPatternScene, readLayeredCoordinateDomain,
} from "../../src/core/layered_coordinate_domain.ts";
import type { Bounds } from "../../src/lib/trimesh.ts";
import { readJson } from "../wasm/geos_fixtures.ts";

type Outcome<T> = { value?: T; error?: [string, string] };
type Metadata = Record<string, unknown>;

const fixture = readJson<{
  keys: string[];
  metadata: Metadata;
  cases: ({ name: string; width: string; height: string; grid: string; layers: string[] } & Outcome<Metadata>)[];
  forged: ({ name: string; updates: Metadata } & Outcome<Metadata>)[];
  missing: ({ key: string } & Outcome<null>)[];
  not_mapping: ({ value: unknown } & Outcome<null>)[];
  certified: ({
    name: string; bounds: string[] | null; metadata_keys: string[]; certified: unknown; domain_attached: boolean;
  } & Outcome<null>)[];
  attached: ({ name: string; metadata_keys: string[] | null } & Outcome<null>)[];
  reads: ({ name: string; metadata: Metadata | null; require_certified: boolean } & Outcome<boolean | null>)[];
}>("../layered_domain/cases.json");
const base = LayeredCoordinateDomain.fromCanvasAndLayers({
  widthMm: 10, heightMm: 20, xyGridMm: 0.0001, layerHeightsMm: new Array<number>(10).fill(0.1),
});

const view = new DataView(new ArrayBuffer(8));
function toF64(value: number): string {
  view.setFloat64(0, value);
  return `f64:${view.getBigUint64(0).toString(16).padStart(16, "0")}`;
}
function fromF64(text: string): number {
  view.setBigUint64(0, BigInt(`0x${text.slice(4)}`));
  return view.getFloat64(0);
}

function run<T>(action: () => T): Outcome<T> {
  try {
    return { value: action() };
  } catch (error) {
    return { error: [(error as Error).name, (error as Error).message] };
  }
}
const expected = <T>({ value, error }: Outcome<T>): Outcome<T> => (error ? { error } : { value });

const INTEGERS = new Set(["version", "canvas_min_units", "canvas_max_units"]);
function describeDomain(domain: LayeredCoordinateDomain): Metadata {
  return Object.fromEntries(Object.entries(domain.toMetadata()).map(([key, value]) => {
    if (INTEGERS.has(key)) return [key, value];
    return [key, Array.isArray(value) ? value.map(toF64) : toF64(value as number)];
  }));
}

test("keys and metadata", () => {
  expect([LAYERED_COORDINATE_DOMAIN_KEY, LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY]).toEqual(fixture.keys);
  expect(JSON.stringify(base.toMetadata())).toBe(JSON.stringify(fixture.metadata));
});

describe("from_canvas_and_layers", () => {
  test.each(fixture.cases)("$name", (c) => {
    expect(run(() => describeDomain(LayeredCoordinateDomain.fromCanvasAndLayers({
      widthMm: fromF64(c.width), heightMm: fromF64(c.height), xyGridMm: fromF64(c.grid),
      layerHeightsMm: c.layers.map(fromF64),
    })))).toEqual(expected(c));
  });
});

describe("from_metadata", () => {
  test.each(fixture.forged)("$name", (c) => {
    expect(run(() => describeDomain(LayeredCoordinateDomain.fromMetadata({ ...fixture.metadata, ...c.updates }))))
      .toEqual(expected(c));
  });
  test.each(fixture.missing)("without $key", (c) => {
    const { [c.key]: _, ...rest } = fixture.metadata;
    expect(run(() => LayeredCoordinateDomain.fromMetadata(rest))).toEqual({ error: c.error });
  });
  test.each(fixture.not_mapping)("not a mapping: $value", (c) => {
    expect(run(() => LayeredCoordinateDomain.fromMetadata(c.value))).toEqual({ error: c.error });
  });
});

describe("certify_layered_pattern_scene", () => {
  test.each(fixture.certified)("$name", (c) => {
    const metadata: Metadata = { other: 1, [LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY]: "old" };
    const bounds = c.bounds && c.bounds.map(fromF64) as unknown as Bounds;
    expect(run(() => certifyLayeredPatternScene({ bounds, metadata }, base)).error).toEqual(c.error);
    expect(Object.keys(metadata).sort()).toEqual(c.metadata_keys);
    expect(metadata[LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY]).toEqual(c.certified);
    expect(JSON.stringify(metadata[LAYERED_COORDINATE_DOMAIN_KEY]) === JSON.stringify(fixture.metadata))
      .toBe(c.domain_attached);
  });
});

describe("scene metadata", () => {
  test.each(fixture.attached)("attach: $name", (c) => {
    const metadata: unknown = c.name === "object"
      ? { other: 1, [LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY]: true }
      : c.name === "list" ? [] : null;
    expect(run(() => attachLayeredCoordinateDomain({ metadata }, base)).error).toEqual(c.error);
    if (c.metadata_keys) expect(Object.keys(metadata as Metadata).sort()).toEqual(c.metadata_keys);
  });
  test.each(fixture.reads)("read: $name, $require_certified", (c) => {
    expect(run(() => {
      const domain = readLayeredCoordinateDomain(
        { metadata: c.metadata }, { requireCertified: c.require_certified },
      );
      return domain && JSON.stringify(domain.toMetadata()) === JSON.stringify(base.toMetadata());
    })).toEqual(expected(c));
  });
});
