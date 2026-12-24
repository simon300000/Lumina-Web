// SPDX-License-Identifier: AGPL-3.0-only
// Compares core/projects/export.ts with Python (tests/fixtures/project_embed/cases.json.gz from
// tools/oracle/gen_project_embed.py).
//
// Rules, committed before the first Web run:
// - XML of the content types and relationships: identical bytes;
// - ZIPs, also nested ones: entry order, local and central names, every field of both headers (versions,
//   systems, flags, methods, times, CRCs, sizes, attributes, disks), extra fields, all comments, the ZIP64
//   records and the uncompressed content are exact. Only the bytes that deflate produces, and therefore
//   the compressed sizes and offsets, may differ. This also means that a nested 3MF's own CRC and size
//   may differ, but every field and content in it is compared. Node's zlib, not the ported
//   code, must be able to read all the data;
// - whether neroued's L2 marker and L1 payload are still there: exact;
// - errors, including zlib's: same type and text. Only the directory in a file-not-found message may differ;
// - after an error, the input is unchanged and no other file exists; after success, only the result is new;
// - files are read in parts of at most 1 MiB, also for large members.
//
// Known difference, decided before the first run: fflate does not check the lengths of stored blocks, so
// the cases in UNCHECKED_BY_FFLATE cannot give zlib's error. They must still be rejected.
import { gunzipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  embedProjectBytesIn3mf, embedProjectFileIn3mf, embedProjectInGeneratedFile, ensureContentType,
  ensureRelationships, extractEmbeddedProjectFrom3mf,
} from "../src/core/projects/export.ts";
import { ProjectError, ProjectValidationError } from "../src/core/projects/errors.ts";
import { BadZipFile, ZlibError, deserializeError, serializeError } from "../src/engine/errors.ts";
import { readFile, readFileBytes, writeFile } from "../src/engine/storage.ts";
import { detectWatermark } from "../src/wasm/n3mf.ts";
import { TrackedBlob, describeZip, emptyEntriesZip, hasL2Signature } from "./support/project_embed.ts";
import { fixtureBytes } from "./support/threemf.ts";
import { createHash } from "node:crypto";

const UNCHECKED_BY_FFLATE = new Set(["member 0: bad stored block", "member 1: bad stored block"]);

const opened = vi.hoisted(() => [] as string[]);
vi.mock("../src/engine/storage.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/engine/storage.ts")>();
  return {
    ...original,
    openFileWriter: async (path?: string) => {
      const writer = await original.openFileWriter(path);
      opened.push(writer.path);
      return writer;
    },
  };
});

const reference = JSON.parse(
  new TextDecoder().decode(gunzipSync(fixtureBytes("project_embed/cases.json.gz"))),
) as any;
const decode = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(text, "base64"));
const encode = (data: Uint8Array): string => Buffer.from(data).toString("base64");

async function outcome(call: () => unknown): Promise<any> {
  try {
    return { output: await call() };
  } catch (error: any) {
    return { error: { type: error.name, message: error.message } };
  }
}

const expected = ({ output, error }: any): any => (error ? { error } : { output });

/** The files that were written during the test and still exist. */
async function remaining(): Promise<string[]> {
  const result: string[] = [];
  for (const path of new Set(opened)) if ((await readFile(path)) !== null) result.push(path);
  return result;
}

beforeEach(() => {
  opened.length = 0;
  const [year, month, day, hour, minute, second] = reference.now as number[];
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(year!, month! - 1, day, hour, minute, second) });
  return () => vi.useRealTimers();
});

describe("OPC XML", () => {
  for (const [kind, call] of [["content_types", ensureContentType], ["relationships", ensureRelationships]] as const) {
    it(`${kind} (${reference[kind].length})`, async () => {
      expect(reference[kind].length).toBeGreaterThan(20);
      const different: any[] = [];
      for (const item of reference[kind]) {
        const actual = await outcome(() => encode(call(decode(item.input))));
        if (JSON.stringify(actual) !== JSON.stringify(expected(item))) {
          const text = (value: string): string => Buffer.from(value, "base64").toString();
          const show = (value: any): any => (value.output ? text(value.output) : value.error);
          different.push({ input: text(item.input), actual: show(actual), expected: show(item) });
        }
      }
      expect(different).toEqual([]);
    });
  }
});

describe("embedding in one 3MF", () => {
  it(`matches Python (${reference.embed.length})`, async () => {
    expect(reference.embed.length).toBeGreaterThan(130);
    for (const item of reference.embed) {
      const input = decode(item.input);
      const source = input.slice();
      let output: Uint8Array<ArrayBuffer> | null = null;
      const actual = await outcome(async () => {
        output = await embedProjectBytesIn3mf(source, decode(item.project));
        return describeZip(output);
      });
      expect(source, item.name).toEqual(input);
      if (UNCHECKED_BY_FFLATE.has(item.name)) {
        expect(item.error.type).toBe("error");
        const error = await embedProjectBytesIn3mf(source, decode(item.project)).catch((value: unknown) => value);
        expect(error instanceof ZlibError || error instanceof BadZipFile, item.name).toBe(true);
        continue;
      }
      expect({ name: item.name, ...actual }).toEqual({ name: item.name, ...expected(item) });
      if (output) {
        // These small ZIPs are not 3MFs, so only look for the marker, like n3mf.has_l2_signature.
        expect([hasL2Signature(source), hasL2Signature(output)], item.name).toEqual(item.l2);
        expect(encode((await extractEmbeddedProjectFrom3mf(output))!), item.name).toBe(item.project);
      }
    }
    expect(await remaining()).toEqual([]);
  }, 60_000);

  for (const item of reference.files) {
    it(`${item.file} loses the L2 marker, as in Python`, async () => {
      const source = new Uint8Array(fixtureBytes(`threemf/templates/${item.file}`));
      const path = await writeFile(source, ".3mf");
      const result = await embedProjectFileIn3mf(path, decode(item.project));
      expect(result).not.toBe(path);
      expect(await readFileBytes(path)).toEqual(source);
      const output = await readFileBytes(result);
      expect(describeZip(output)).toEqual(item.output);
      const marks = [await detectWatermark(source), await detectWatermark(output)];
      expect(marks.map((mark) => mark.hasL2)).toEqual(item.l2);
      expect(marks.map((mark) => encode(mark.payload))).toEqual(item.l1);
      expect(item.l2).toEqual([true, false]);
      expect(await remaining()).toEqual([result]);
    });
  }

  it("accepts Blobs", async () => {
    const item = reference.embed[0];
    const output = await embedProjectBytesIn3mf(new Blob([decode(item.input)]), new Blob([decode(item.project)]));
    expect(describeZip(output)).toEqual(item.output);
    expect(encode((await extractEmbeddedProjectFrom3mf(new Blob([output])))!)).toBe(item.project);
  });

  it("checks the project size before the 3MF", async () => {
    const part = new Uint8Array(1024 * 1024);
    const project = new Blob([...new Array<Uint8Array<ArrayBuffer>>(512).fill(part), new Uint8Array(1)]);
    expect(project.size).toBe(reference.max_project_bytes + 1);
    expect(await outcome(() => embedProjectBytesIn3mf(new Uint8Array(8), project))).toEqual(reference.too_large);
  });

  it("writes ZIP64 records for many entries", async () => {
    const source = emptyEntriesZip(65534);
    const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
    expect(sha256(source)).toBe(reference.many.input_sha256);
    const { entries, ...end } = describeZip(await embedProjectBytesIn3mf(source, new TextEncoder().encode("many")));
    expect({
      input_sha256: sha256(source), end, count: entries.length, last: entries.slice(-4), first: entries[0],
      entries_sha256: sha256(JSON.stringify(entries.slice(0, 65533))),
    }).toEqual(reference.many);
  }, 120_000);

  it("reads large members in parts", async () => {
    // Incompressible data, so both the compressed and the uncompressed size are large.
    const large = new Uint8Array(9 * 1024 * 1024);
    for (let at = 0, value = 1; at < large.length; at += 1) large[at] = (value = (value * 48271) % 2147483647) >> 8;
    const first = await embedProjectBytesIn3mf(emptyEntriesZip(1), large);
    for (const source of [new TrackedBlob([first]), new TrackedBlob([emptyEntriesZip(1)])]) {
      const project = new TrackedBlob([large]);
      const output = await embedProjectBytesIn3mf(source, project);
      expect(Buffer.compare((await extractEmbeddedProjectFrom3mf(output))!, large)).toBe(0);
      expect(source.largest).toBeLessThanOrEqual(1024 * 1024);
      expect(project.largest).toBeLessThanOrEqual(1024 * 1024);
    }
    // The large member is copied, not replaced.
    const renamed = Buffer.from(first).toString("latin1").replaceAll("project.lum", "another.lum");
    const source = new TrackedBlob([new Uint8Array(Buffer.from(renamed, "latin1"))]);
    const output = describeZip(await embedProjectBytesIn3mf(source, new Uint8Array(1)));
    expect(output.entries[1].sha256).toBe(createHash("sha256").update(large).digest("hex"));
    expect(source.largest).toBeLessThanOrEqual(1024 * 1024);
    // Large members use temporary files, which are deleted.
    expect(opened.length).toBeGreaterThan(0);
    expect(await remaining()).toEqual([]);
  }, 120_000);
});

describe("embedding in generated files", () => {
  for (const item of reference.generated) {
    it(item.name, async () => {
      const input = item.input === null ? null : decode(item.input);
      const path = input === null ? `missing/file${item.suffix}` : await writeFile(input, item.suffix);
      let result: string | null = null;
      const actual = await outcome(async () => {
        result = await embedProjectInGeneratedFile(path, decode(item.project));
        return describeZip(await readFileBytes(result));
      });
      if (actual.error) actual.error.message = actual.error.message.replace(path, "<path>");
      expect(actual).toEqual(expected(item));
      if (input !== null) expect(await readFileBytes(path)).toEqual(input);
      expect(await remaining()).toEqual(result === null ? [] : [result]);
      if (result !== null) {
        expect(result).not.toBe(path);
        expect((result as string).endsWith(item.suffix)).toBe(true);
      }
    });
  }

  it("deletes the temporary files of large tiles, also after an error", async () => {
    const large = new Uint8Array(3 * 1024 * 1024);
    for (let at = 0, value = 1; at < large.length; at += 1) large[at] = (value = (value * 48271) % 2147483647) >> 8;
    const tile = await embedProjectBytesIn3mf(emptyEntriesZip(1), large);
    const tiles = Buffer.from(await embedProjectBytesIn3mf(emptyEntriesZip(1), tile));
    // Rename the member in both of its headers. Its content can contain the same name.
    const central = tiles.lastIndexOf("Metadata/Lumina/project.lum");
    const local = tiles.readUInt32LE(central - 46 + 42) + 30;
    for (const at of [central, local]) expect(tiles.write("Metadata/Lumina/project.3mf", at, "latin1")).toBe(27);
    const source = new Uint8Array(tiles);
    const path = await writeFile(source, ".zip");
    const project = large.slice(1);
    const result = await embedProjectInGeneratedFile(path, project);
    expect(opened.length).toBeGreaterThan(3);
    expect(await remaining()).toEqual([result]);
    const output = describeZip(await readFileBytes(result)).entries.find((entry: any) => entry.package);
    expect(output.package.entries.at(-1).sha256)
      .toBe(createHash("sha256").update(project).digest("hex"));

    // This byte is inside the large nested archive, so its CRC is wrong.
    opened.length = 0;
    const broken = await writeFile(source.map((value, at) => (at === 3 * 1024 * 1024 ? value ^ 1 : value)), ".zip");
    await expect(embedProjectInGeneratedFile(broken, new Uint8Array(1))).rejects.toBeInstanceOf(BadZipFile);
    expect(opened.length).toBeGreaterThan(1);
    expect(await remaining()).toEqual([]);
  }, 60_000);

  it("keeps the first generated file when another revision is embedded", async () => {
    const item = reference.generated[0];
    const path = await writeFile(decode(item.input), ".3mf");
    const first = await embedProjectInGeneratedFile(path, new Uint8Array([1]));
    const second = await embedProjectInGeneratedFile(first, new Uint8Array([2]));
    expect(await extractEmbeddedProjectFrom3mf((await readFile(first))!)).toEqual(new Uint8Array([1]));
    expect(await extractEmbeddedProjectFrom3mf((await readFile(second))!)).toEqual(new Uint8Array([2]));
  });
});

it(`extracts the project (${reference.extract.length})`, async () => {
  for (const item of reference.extract) {
    const actual = await outcome(async () => {
      const value = await extractEmbeddedProjectFrom3mf(decode(item.input));
      return value === null ? null : encode(value);
    });
    expect({ name: item.name, ...actual }).toEqual({ name: item.name, ...expected(item) });
  }
});

it("keeps the error class and code in a Worker", () => {
  const error = deserializeError(serializeError(new ProjectValidationError("text")));
  expect(error).toBeInstanceOf(ProjectValidationError);
  expect(error).toBeInstanceOf(ProjectError);
  expect(error).toMatchObject({ name: "ProjectValidationError", message: "text", code: "project_validation_error" });
});
