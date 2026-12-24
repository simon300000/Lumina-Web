// SPDX-License-Identifier: AGPL-3.0-only
// The editor checkpoint of a .lum project. tests/fixtures/editor_project_old contains files of older releases (upstream
// and Web); users have such projects, so all of them must open. tests/fixtures/editor_project contains the results
// of upstream e31d78c8 for the same sessions. See tools/oracle/gen_editor_project.py.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildEditorProject, decodeEditorProject, editorProjectPreviewParams, writeEditorProject,
} from "../src/api/editor_project";
import { readSnapshot, writeSnapshot } from "../src/api/editor_snapshot_archive";
import type { NdArray } from "../src/core/ndarray";
import { MemoryError, ValueError } from "../src/engine/errors";
import { writeFile } from "../src/engine/storage";
import { ZipReader, type ZipInput, writeZip } from "../src/lib/zip";
import { type Json, fixture, readJson, sessionOf, toSpec, withoutTuples } from "./support/editor_project";

const OLD = "editor_project_old/";
const NEW = "editor_project/";
const WRITE = process.env.LUMINA_WRITE_EDITOR_PROJECT === "1";
const text = new TextDecoder();

const reference: Json[] = readJson(`${NEW}reference.json`);
const oldCases = new Map<string, Json>(readJson(`${OLD}cases.json`).map((item: Json) => [item.name, item]));
const caseOf = (name: string): Json => oldCases.get(name) ?? reference.find((item) => item.name === name);

async function restore(payload: Uint8Array | Blob, spec: Json): Promise<Json> {
  try {
    const result = await decodeEditorProject(payload, await sessionOf(spec), { allowResize: true });
    return { session_fields: toSpec(result.session_fields), preview_cache_arrays: toSpec(result.preview_cache_arrays) };
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    return { error: error.message };
  }
}

function members(payload: Uint8Array): Map<string, Uint8Array> {
  const reader = new ZipReader(payload);
  return new Map(reader.entries.map((entry) => [entry.name, reader.read(entry.name)]));
}
const pack = (entries: Iterable<[string, Uint8Array]>) =>
  writeZip([...entries].map(([name, data]) => ({ name, data }) as ZipInput));

describe("restored checkpoints", () => {
  for (const { name, expected, same } of reference) {
    const files: [string, () => Promise<Uint8Array>][] = [
      ["version 2 of upstream", async () => fixture(`${NEW}upstream/${name}.zip`)],
      ["version 2 of the Web", async () => buildEditorProject(await sessionOf(caseOf(name).saved))],
    ];
    if (oldCases.has(name)) {
      files.push(["version 1 of upstream", async () => fixture(`${OLD}upstream/${name}.gz`)],
        ["version 1 of the Web", async () => fixture(`${OLD}web/${name}.gz`)]);
    }
    for (const [label, load] of files) {
      it(`${name}: ${label}`, async () => {
        const payload = await load();
        expect(await restore(payload, caseOf(name).fresh)).toEqual(withoutTuples(expected));
        expect(await restore(new Blob([payload as BlobPart]), caseOf(name).fresh)).toEqual(withoutTuples(expected));
      });
    }
    it(`${name}: upstream reads the files of the Web`, () => {
      expect(same).toEqual({ ...(oldCases.has(name) && { upstream_v1: true, web_v1: true }), web_v2: true });
    });
  }
});

it("writes the same metadata as upstream", async () => {
  if (WRITE) mkdirSync(new URL(`../../tests/fixtures/${NEW}web/`, import.meta.url), { recursive: true });
  for (const { name } of reference) {
    const payload = await buildEditorProject(await sessionOf(caseOf(name).saved));
    const path = new URL(`../../tests/fixtures/${NEW}web/${name}.zip`, import.meta.url);
    if (WRITE) writeFileSync(path, payload);
    expect(existsSync(path)).toBe(true);
    const manifests = [payload, fixture(`${NEW}upstream/${name}.zip`), new Uint8Array(readFileSync(path))]
      .map((data) => JSON.parse(text.decode(members(data).get("manifest.json"))));
    // The order of the arrays can differ, so compare the kinds of arrays only.
    const summary = manifests.map(({ checkpoint, arrays, ...rest }) =>
      ({ ...rest, arrays: Object.values(arrays).map((item) => JSON.stringify(item)).sort() }));
    expect(summary[0]).toEqual(summary[1]);
    expect(summary[2]).toEqual(summary[1]);
  }
});

it("opens the version 1 file of upstream's own tests", async () => {
  const root = new URL("../../upstream/tests/fixtures/editor_snapshot_v1/", import.meta.url);
  const session = await sessionOf(caseOf("raster").fresh);
  session.preview_cache.lut_metadata.palette.length = 1;
  session.preview_cache.mask_solid.data.fill(1);
  session.image_path = await writeFile(new Uint8Array(readFileSync(new URL("source.png", root))), ".png");
  const payload = new Uint8Array(readFileSync(new URL("editor.json.gz", root)));
  const { preview_cache_arrays: arrays, session_fields: fields } = await decodeEditorProject(payload, session);
  expect([arrays.material_matrix.dtype, [...arrays.material_matrix.data.slice(0, 3)]]).toEqual(["int16", [-1, 127, 300]]);
  expect(Array.from(fields.editor_selection_mask.data as Uint8Array).flatMap((value, i) => (value ? [i] : []))).toEqual([7, 16]);
});

describe("arrays", () => {
  const roundTrip = async (value: unknown) => {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    await writeSnapshot((chunk) => { chunks.push(chunk); }, {}, value);
    const blob = new Blob(chunks);
    const manifest = JSON.parse(text.decode(members(new Uint8Array(await blob.arrayBuffer())).get("manifest.json")));
    return { restored: (await readSnapshot(blob)).checkpoint as Json, stored: Object.values(manifest.arrays).map((a: any) => a.storage_dtype) };
  };
  const array = (dtype: string, data: ArrayBufferView & { length: number }) => ({ dtype, shape: [data.length], data }) as unknown as NdArray;

  it.each<[string, ArrayBufferView & { length: number }, string]>([
    ["int32", Int32Array.of(-1, 0, 127), "|i1"], ["int32", Int32Array.of(-129, 300), "<i2"],
    ["int32", Int32Array.of(-32769, 70000), "<i4"], ["uint8", Uint8Array.of(0, 5), "|u1"],
    ["uint16", Uint16Array.of(65535), "<u2"], ["uint16", Uint16Array.of(127), "|i1"],
    ["uint32", Uint32Array.of(0xffffffff), "<u4"], ["uint32", Uint32Array.of(40000), "<u4"],
    ["int64", BigInt64Array.of(-5n, 7n), "|i1"], ["int64", BigInt64Array.of(2n ** 40n), "<i8"],
    ["uint64", BigUint64Array.of(0n, 2n ** 63n, 2n ** 64n - 1n), "<u8"], ["uint64", BigUint64Array.of(1n << 31n), "<u8"],
    ["float32", Float32Array.of(0.5, NaN), "<f4"], ["float64", Float64Array.of(-0, Infinity), "<f8"],
    ["int16", new Int16Array(0), "<i2"], ["bool", Uint8Array.of(1, 0), "|b1"],
    // Larger than one chunk, with an element across the parts that the decompressor returns.
    ["int32", Int32Array.from({ length: 700_001 }, (_, i) => (i * 7919) % 30_000), "<i2"],
  ])("%s %#", { timeout: 30_000 }, async (dtype, data, storage) => {
    const { restored, stored } = await roundTrip({ value: array(dtype, data) });
    expect(stored).toEqual([storage]);
    expect(restored.value.dtype).toBe(dtype);
    expect(Buffer.compare(Buffer.from(restored.value.data.buffer), Buffer.from(data.buffer))).toBe(0);
  });

  it("keeps fields with the same array independent", async () => {
    const shared = array("int32", Int32Array.of(1, 2));
    const { restored } = await roundTrip({ current: shared, original: shared });
    restored.current.data[0] = 9;
    expect([...restored.original.data]).toEqual([1, 2]);
  });

  it("refuses values that are not data", async () => {
    await expect(roundTrip({ value: new Date(0) })).rejects.toThrow("executable objects");
    let nested: unknown = 1;
    for (let i = 0; i < 70; i++) nested = [nested];
    await expect(roundTrip(nested)).rejects.toThrow("too deeply nested");
  });

  it("writes a large project in small parts", async () => {
    const [height, width] = [1300, 900];
    const session = await sessionOf(caseOf("raster").fresh);
    const matrix = { dtype: "int32", shape: [height, width, 30], data: new Int32Array(height * width * 30).fill(3) };
    const rgb = { dtype: "uint8", shape: [height, width, 3], data: new Uint8Array(height * width * 3).fill(9) };
    session.preview_cache = {
      material_matrix: matrix, original_material_matrix: matrix, matched_rgb: rgb,
      mask_solid: { dtype: "bool", shape: [height, width], data: new Uint8Array(height * width).fill(1) },
      target_h: height, target_w: width, target_width_mm: 90, pixel_scale: 0.1, modeling_mode: "high-fidelity",
    };
    let size = 0;
    let largest = 0;
    await writeEditorProject(session, (chunk) => { size += chunk.length; largest = Math.max(largest, chunk.length); });
    expect(size).toBeLessThan(1024 ** 2);
    expect(largest).toBeLessThanOrEqual(1024 ** 2);
  }, 60_000);
});

describe("projects without an own backing slot", () => {
  const red = { material: "Brand/Red" };
  const blue = { material: "Blue" };
  const document = () => JSON.parse(text.decode(gunzipSync(fixture(`${OLD}upstream/backing_plain.gz`))));
  const open = (value: Json) => restore(gzipSync(JSON.stringify(value)), caseOf("backing_plain").fresh);

  it("opens without a change", async () => {
    expect((await open(document())).preview_cache_arrays.slot_names).toEqual(["Red", "Blue", "White"]);
  });

  it.each<[Json]>([
    [{ source_sha256: "different" }], [{ selected_materials: ["Blue", "Brand/Red"] }],
    [{ palette: { Red: blue, Blue: red } }], [{ palette: { Blue: blue, Red: red } }], [{ palette: {} }],
    [{ target_width_mm: 1.2 }], [{ width: 12 }], [{ base_channel_idx: false }], [{ base_channel_idx: 1 }],
    [{ base_channel_idx: "0" }], [{ pixel_scale: 0.2 }],
    [{ palette: { Red: red, Blue: blue, Black: { material: "Backing/White" } }, base_channel_idx: 2 }],
  ])("refuses %j", async (change) => {
    const value = document();
    Object.assign(value.binding, change);
    expect(Object.keys(await open(value))).toEqual(["error"]);
  });
});

describe("untrusted files", () => {
  const good = fixture(`${NEW}upstream/raster.zip`);
  const open = (payload: Uint8Array) => restore(payload, caseOf("raster").fresh);
  const DAMAGED = "Project edit asset is damaged or unsupported";
  const changed = (change: (document: Json) => void): Uint8Array => {
    const files = members(good);
    const document = JSON.parse(text.decode(files.get("manifest.json")));
    change(document);
    return pack(files.set("manifest.json", new TextEncoder().encode(JSON.stringify(document))));
  };
  const first = (document: Json): Json => document.arrays["arrays/0.bin"];

  it.each<[string, () => Uint8Array, string]>([
    ["parent path", () => pack([...members(good), ["../escape", new Uint8Array(1)]]), "unexpected members"],
    ["absolute path", () => pack([...members(good), ["/absolute", new Uint8Array(1)]]), "unexpected members"],
    ["extra member", () => pack([...members(good), ["unreferenced.bin", new Uint8Array(1)]]), "unexpected members"],
    ["same member twice", () => pack([...members(good), ["arrays/0.bin", new Uint8Array(1)]]), "duplicate or excessive"],
    ["too many members", () => pack([...members(good), ...Array.from({ length: 16400 }, (_, i): [string, Uint8Array] => [`${i}`, new Uint8Array(0)])]),
      "duplicate or excessive"],
    ["unsafe declared path", () => {
      const files = members(good);
      const document = JSON.parse(text.decode(files.get("manifest.json")));
      document.arrays["arrays/../x.bin"] = document.arrays["arrays/0.bin"];
      return pack([...files.set("manifest.json", new TextEncoder().encode(JSON.stringify(document))), ["arrays/../x.bin", files.get("arrays/0.bin")!]]);
    }, "member path is invalid"],
    ["no manifest", () => pack([...members(good)].filter(([name]) => name !== "manifest.json")), DAMAGED],
    ["no array member", () => pack([...members(good)].filter(([name]) => name !== "arrays/0.bin")), "unexpected members"],
    ["truncated", () => good.slice(0, -40), DAMAGED],
    ["damaged data", () => { const data = good.slice(); data.fill(0xff, 60, 90); return data; }, DAMAGED],
    ["version 3", () => changed((document) => { document.version = 3; }), "Unsupported project edit asset"],
    ["other format", () => changed((document) => { document.format = "other"; }), "Unsupported project edit asset"],
    ["object dtype", () => changed((document) => { first(document).dtype = "O"; }), "numeric arrays"],
    ["float storage", () => changed((document) => { first(document).storage_dtype = "<f4"; }), "storage type is invalid"],
    ["huge shape", () => changed((document) => { first(document).shape = [2 ** 60, 100]; }), "shape is invalid"],
    ["negative shape", () => changed((document) => { first(document).shape = [-1]; }), "shape is invalid"],
    ["wrong size", () => changed((document) => { first(document).shape = [1]; }), "byte count does not match"],
    ["pickle", () => changed((document) => { document.checkpoint = { __lumina_session_type__: "pickle", data: "AA==" }; }), "unsupported codec"],
    ["unused arrays", () => changed((document) => { document.checkpoint = null; }), "unreferenced arrays"],
    ["array used twice", () => changed((document) => {
      const use = { __lumina_session_type__: "array", member: "arrays/0.bin" };
      document.checkpoint = [use, use];
    }), "independent members"],
    ["no binding", () => changed((document) => { delete document.binding; }), DAMAGED],
    ["float width", () => {
      const files = members(good);
      const manifest = text.decode(files.get("manifest.json")).replace('"width":6', '"width":6.0');
      return pack(files.set("manifest.json", new TextEncoder().encode(manifest)));
    }, "grid dimensions are invalid"],
    ["not a file", () => new TextEncoder().encode("broken"), DAMAGED],
    ["empty", () => new Uint8Array(0), ""],
  ])("%s", async (_name, make, message) => {
    expect((await open(make())).error).toContain(message);
  });

  it("checks the size of the arrays before it allocates them", async () => {
    // 5 GiB as int64 from an array that is stored as int8. The member is only declared, so it has no data.
    const count = 5 * 1024 ** 3 / 8;
    const manifest = { format: "lumina-editor-checkpoint", version: 2, binding: {}, arrays: {
      "arrays/0.bin": { dtype: "<i8", storage_dtype: "|i1", shape: [count] },
    }, checkpoint: { __lumina_session_type__: "array", member: "arrays/0.bin" } };
    const payload = pack([["arrays/0.bin", new Uint8Array(0)], ["manifest.json", new TextEncoder().encode(JSON.stringify(manifest))]]);
    const view = new DataView(payload.buffer, payload.byteOffset);
    const directory = view.getUint32(payload.length - 6, true);
    view.setUint32(directory + 24, count, true);
    expect((await readSnapshot(payload, { loadArrays: false })).checkpoint).toBe(null);
    await expect(readSnapshot(payload)).rejects.toThrow(MemoryError);
  });
});

describe("preview parameters", () => {
  const params = async (payload: Uint8Array, type: string, modelingMode: string, raster?: boolean) => {
    const imagePath = await writeFile(fixture(`${OLD}source.${type}`), `.${type}`);
    return editorProjectPreviewParams(payload, { imagePath, modelingMode, ...(raster !== undefined && { requiresRasterCompositing: () => raster }) });
  };
  const MISMATCH = "Project edit source or mode does not match the current preview";

  it.each(["gz", "zip"])("%s", async (type) => {
    const load = (name: string) => fixture(type === "gz" ? `${OLD}upstream/${name}.gz` : `${NEW}upstream/${name}.zip`);
    expect(await params(load("raster"), "png", "high-fidelity")).toEqual({ target_width_mm: 0.6 });
    expect(await params(load("svg_density"), "svg", "high-fidelity")).toEqual({ target_width_mm: 0.6, svg_pixels_per_mm: 18.1 });
    expect(await params(load("vector"), "svg", "vector")).toEqual({ target_width_mm: 0.6 });
    await expect(params(load("raster"), "svg", "high-fidelity")).rejects.toThrow(MISMATCH);
    await expect(params(load("raster"), "png", "pixel")).rejects.toThrow(MISMATCH);
    // An SVG with gradients is rendered as an image, also when the recipe asks for the vector mode.
    expect(await params(load("svg_density"), "svg", "vector", true)).toEqual({ target_width_mm: 0.6, svg_pixels_per_mm: 18.1 });
    await expect(params(load("svg_density"), "svg", "vector", false)).rejects.toThrow(MISMATCH);
    await expect(params(load("vector"), "svg", "vector", true)).rejects.toThrow(MISMATCH);
  });
});
