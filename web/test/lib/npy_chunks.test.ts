// SPDX-License-Identifier: AGPL-3.0-only
// saveNpyParts() and loadNpyChunks() (written for large material caches) against saveNpy() and loadNpy(): the same
// bytes and the same arrays, through ZipFileWriter parts and ZipFile.stream with small and large members.
import { describe, expect, it } from "vitest";
import { type NpyArray, loadNpy, loadNpyChunks, saveNpy, saveNpyParts } from "../../src/lib/npy";
import { ZipFileWriter, openZipFile } from "../../src/lib/zip_file";

async function roundTrip(members: Record<string, Uint8Array[] | Blob>, method: "store" | "deflate") {
  const chunks: Uint8Array[] = [];
  const zip = new ZipFileWriter((chunk) => chunks.push(chunk.slice()));
  for (const [name, data] of Object.entries(members)) await zip.add(name, data, method);
  zip.finish();
  return openZipFile(new Blob(chunks as Uint8Array<ArrayBuffer>[]));
}

function loadMember(zip: Awaited<ReturnType<typeof openZipFile>>, name: string) {
  const size = zip.entries.find((entry) => entry.name === name)!.size;
  return loadNpyChunks(zip.stream(name), size);
}

/** A hand-made .npy with any header (for the cases that fall back to loadNpy). */
function npyWithHeader(header: string, body: Uint8Array): Uint8Array {
  const text = header + " ".repeat(63 - ((10 + header.length) % 64)) + "\n";
  const out = new Uint8Array(10 + text.length + body.length);
  out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
  new DataView(out.buffer).setUint16(8, text.length, true);
  for (let i = 0; i < text.length; i++) out[10 + i] = text.charCodeAt(i);
  out.set(body, 10 + text.length);
  return out;
}

describe("npy in parts", () => {
  // 1.2 MB: more than one 1 MiB chunk of ZipFileWriter, kept small because deep equality of large arrays is slow.
  const big = new Float32Array(300_000).map((_, i) => Math.sin(i));
  const arrays: Record<string, NpyArray> = {
    big: { dtype: "float32", shape: [big.length / 2, 2], data: big },
    recipes: { dtype: "uint8", shape: [5, 3], data: Uint8Array.from({ length: 15 }, (_, i) => i * 7) },
    keys: { dtype: "int64", shape: [3], data: BigInt64Array.from([-1n, 2n, 3n ** 40n]) },
    empty: { dtype: "int32", shape: [0, 4], data: new Int32Array(0) },
    scalar: { dtype: "float64", shape: [], data: Float64Array.from([2.5]) },
    flags: { dtype: "bool", shape: [4], data: Uint8Array.from([0, 1, 1, 0]) },
    names: { dtype: "str", shape: [2], data: ["a", "βγ"] },
  };

  it("saveNpyParts joins to saveNpy", () => {
    for (const array of Object.values(arrays)) {
      const [header, body] = saveNpyParts(array);
      const joined = new Uint8Array(header.length + body.length);
      joined.set(header);
      joined.set(body, header.length);
      expect(joined).toEqual(saveNpy(array));
    }
  });

  for (const method of ["store", "deflate"] as const) {
    it(`loadNpyChunks equals loadNpy (${method})`, async () => {
      const members = Object.fromEntries(Object.entries(arrays).map(([name, array]) => [name, saveNpyParts(array)]));
      const zip = await roundTrip(members, method);
      for (const [name, array] of Object.entries(arrays)) {
        expect(await zip.read(name)).toEqual(saveNpy(array));
        expect(await loadMember(zip, name)).toEqual(loadNpy(saveNpy(array)));
      }
    }, 30_000);
  }

  it("falls back to loadNpy for other layouts and for errors", async () => {
    const body = Uint8Array.from({ length: 24 }, (_, i) => i);
    const members = {
      fortran: [npyWithHeader("{'descr': '<i4', 'fortran_order': True, 'shape': (2, 3), }", body)],
      bigEndian: [npyWithHeader("{'descr': '>i4', 'fortran_order': False, 'shape': (6,), }", body)],
      half: [npyWithHeader("{'descr': '<f2', 'fortran_order': False, 'shape': (12,), }", body)],
      boolBytes: [npyWithHeader("{'descr': '|b1', 'fortran_order': False, 'shape': (24,), }", body)],
      short: [npyWithHeader("{'descr': '<i4', 'fortran_order': False, 'shape': (7,), }", body)],
      badShape: [npyWithHeader("{'descr': '<i4', 'fortran_order': False, 'shape': (2,3.), }", body)],
      notNpy: [body],
    };
    const zip = await roundTrip(members, "deflate");
    for (const [name, parts] of Object.entries(members)) {
      let expected: unknown;
      try {
        expected = loadNpy(parts[0]!);
      } catch (error) {
        expected = error;
      }
      if (expected instanceof Error) await expect(loadMember(zip, name)).rejects.toThrow(expected.message);
      else expect(await loadMember(zip, name)).toEqual(expected);
    }
  });
});
