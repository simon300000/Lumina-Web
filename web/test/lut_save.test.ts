// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_save.py (the original LUTManager.save_keyed_json(), save_npz_with_metadata(),
// save_uploaded_lut() and delete_lut()), in tests/fixtures/lut/save/.
//
// Pass criteria, fixed before the implementation was written (level E, no tolerances):
// - save_keyed_json(): the written file has the same text, byte for byte (key order, indent, 1 / 1.0, Lab values from
//   OpenCV uint8 Lab, names, recipes, sources). The same text for a library path and for a temporary file. Errors: the
//   same registered error class and no file; for cv2.error only the class, because OpenCV messages hold the build
//   path and version.
// - save_npz_with_metadata(): the written file name (".npz" added as np.savez does), the member order, rgb and stacks
//   with the same dtype, shape and values, and metadata_json as a 0-d '<U<n>' array with the same text.
// - save_uploaded_lut() / delete_lut(): the same (success, message, choices) for every action, each starting with an
//   empty LUT list cache as in the generator, and the same library files afterwards (SHA-256 of every file, and the
//   text of JSON files). One exception: for the corrupt .npy upload, the text after "Failed to convert .npy to JSON: "
//   comes from the .npy reader and may differ (rare damaged file); success flag, prefix and choices are still E.
//
// Paths: Python wrote into a work folder; here, keyed and npz files go to the library ("lut-preset/...") and to temporary
// files. Upload sources are temporary files whose name is the uploaded file's name.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { LUTMetadata } from "../src/config/lut_metadata";
import { lutJsonLoads } from "../src/core/lut_payload";
import { serializeError } from "../src/engine/errors";
import { readFileBytes, writeFile } from "../src/engine/storage";
import { changeUserFiles, listUserFiles, readUserFileBytes } from "../src/engine/user_files";
import { type NpyArray, NpzFile, npLoad, readNpyArrayHeader, readNpyMagic } from "../src/lib/npy";
import { LUTManager } from "../src/utils/lut_manager";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/lut/save/", import.meta.url));

interface Spec {
  dtype: string;
  shape: number[];
  data: (number | string)[];
}
type KeyedCase = {
  file: string; rgb: Spec; stacks: Spec | null; metadata: string; lab?: Spec; sources?: string[];
  preserve_extensions?: boolean; legacy_save?: boolean;
};
type KeyedResult = { text: string } | { error: [string, string]; exists: boolean };
type NpzCase = { file: string; rgb: Spec; stacks: Spec; metadata: string };
type NpzResult = {
  file: string; keys: string[]; rgb: Spec; stacks: Spec;
  metadata_json: { dtype: string; shape: number[]; value: string };
};
type Action = [kind: "upload" | "delete", name: string | null, custom: string | null];
type ActionResult = [success: boolean, message: string, choices: string[]];

const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as {
  metadata: Record<string, string>;
  keyed: [KeyedCase, KeyedResult][];
  npz: [NpzCase, NpzResult][];
  actions: [Action, ActionResult][];
  library_after: Record<string, { sha256: string; text?: string }>;
};

const TYPED: Record<string, (values: (number | string)[]) => NpyArray["data"]> = {
  uint8: (v) => Uint8Array.from(v as number[]),
  uint16: (v) => Uint16Array.from(v as number[]),
  int16: (v) => Int16Array.from(v as number[]),
  int32: (v) => Int32Array.from(v as number[]),
  int64: (v) => BigInt64Array.from(v as number[], (x) => BigInt(x)),
  float64: (v) => Float64Array.from(v as number[]),
};

function fromSpec(spec: Spec): NpyArray;
function fromSpec(spec: Spec | null | undefined): NpyArray | null;
function fromSpec(spec: Spec | null | undefined): NpyArray | null {
  if (!spec) return null;
  return { dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype]!(spec.data) } as NpyArray;
}

function toSpec(array: NpyArray): Spec {
  const values = Array.from(array.data as ArrayLike<number | bigint>, (value) => Number(value));
  return { dtype: array.dtype, shape: array.shape, data: values };
}

const metadata = (name: string) => LUTMetadata.fromDict(lutJsonLoads(expected.metadata[name]!));

function errorOf(error: unknown): [string, string] {
  const { registered, message } = serializeError(error);
  return [registered ?? `JavaScript ${(error as Error).name}`, message];
}

function listFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

async function saveKeyed(path: string, testCase: KeyedCase): Promise<string> {
  return LUTManager.saveKeyedJson(path, fromSpec(testCase.rgb), fromSpec(testCase.stacks), metadata(testCase.metadata), {
    lab: fromSpec(testCase.lab),
    sources: testCase.sources ?? null,
    preserveExtensions: testCase.preserve_extensions ?? true,
    legacySave: testCase.legacy_save ?? false,
  });
}

describe("save_keyed_json", () => {
  it("has every reference case", () => {
    expect(expected.keyed.length).toBe(14);
  });

  it.each(expected.keyed.map(([testCase, result]) => [testCase.file, testCase, result] as const))(
    "%s",
    async (_file, testCase, wanted) => {
      for (const target of [`lut-preset/Custom/keyed/${testCase.file}`, testCase.file]) {
        let written: string | null = null;
        let outcome: KeyedResult;
        try {
          written = await saveKeyed(target, testCase);
          const bytes = target.startsWith("lut-preset/") ? await readUserFileBytes(written) : await readFileBytes(written);
          outcome = { text: new TextDecoder().decode(bytes) };
        } catch (error) {
          const files = await listUserFiles("lut-preset/Custom/keyed");
          outcome = { error: errorOf(error), exists: files.some((file) => file.path === target) };
        }
        if (target.startsWith("lut-preset/")) expect(written === null || written === target).toBe(true);
        else if (written !== null) expect(written.endsWith(".json")).toBe(true);
        if ("error" in wanted && wanted.error[0] === "cv2.error" && "error" in outcome) {
          expect([outcome.error[0], outcome.exists]).toEqual([wanted.error[0], wanted.exists]);
        } else {
          expect(outcome).toEqual(wanted);
        }
      }
    },
  );
});

/** The descr of an .npy member, such as "<U12". */
function memberDescr(file: NpzFile, key: string): string {
  const bytes = file.zip.read(`${key}.npy`);
  const [major] = readNpyMagic(bytes);
  return readNpyArrayHeader(bytes, major as 1 | 2 | 3).dtype.descr!;
}

describe("save_npz_with_metadata", () => {
  it("has every reference case", () => {
    expect(expected.npz.length).toBe(4);
  });

  it.each(expected.npz.map(([testCase, result]) => [testCase.file, testCase, result] as const))(
    "%s",
    async (_file, testCase, wanted) => {
      for (const target of [`lut-preset/Custom/npz/${testCase.file}`, testCase.file]) {
        const written = await LUTManager.saveNpzWithMetadata(
          target, fromSpec(testCase.rgb), fromSpec(testCase.stacks), metadata(testCase.metadata),
        );
        const library = target.startsWith("lut-preset/");
        if (library) expect(written).toBe(`lut-preset/Custom/npz/${wanted.file}`);
        else expect(written.endsWith(".npz")).toBe(true);
        const loaded = npLoad(library ? await readUserFileBytes(written) : await readFileBytes(written)) as NpzFile;
        const text = loaded.get("metadata_json");
        expect({
          file: library ? written.slice(written.lastIndexOf("/") + 1) : wanted.file,
          keys: loaded.files,
          rgb: toSpec(loaded.get("rgb")),
          stacks: toSpec(loaded.get("stacks")),
          metadata_json: { dtype: memberDescr(loaded, "metadata_json"), shape: text.shape, value: (text.data as string[])[0] },
        }).toEqual(wanted);
      }
    },
  );
});

describe("save_uploaded_lut and delete_lut", () => {
  const uploads = new Map<string, string>();

  beforeAll(async () => {
    const root = join(fixtures, "library");
    await changeUserFiles(async (changes) => {
      await changes.removeDirectory("lut-preset");
      for (const file of listFiles(join(root, "lut-preset"))) {
        await changes.write(relative(root, file).split("\\").join("/"), new Uint8Array(readFileSync(file)));
      }
    });
    for (const name of readdirSync(join(fixtures, "uploads"))) {
      const dot = name.lastIndexOf(".");
      uploads.set(name, await writeFile(new Uint8Array(readFileSync(join(fixtures, "uploads", name))), dot > 0 ? name.slice(dot) : ""));
    }
  });

  it("has every reference case", () => {
    expect(expected.actions.length).toBe(23);
  });

  // The actions build on each other, so they run in order in one test.
  it("gives the same results and files", async () => {
    const results: ActionResult[] = [];
    for (const [[kind, name, custom]] of expected.actions) {
      LUTManager.invalidatePresetCache();
      if (kind === "upload") {
        const file = name === null ? null : { name, path: uploads.get(name)! };
        results.push(await LUTManager.saveUploadedLut(file, custom));
      } else {
        results.push(await LUTManager.deleteLut(name!));
      }
    }
    const wanted = expected.actions.map(([, result]) => result);
    const prefix = "[ERROR] Failed to convert .npy to JSON: ";
    const corrupt = expected.actions.findIndex(([[, name]]) => name === "corrupt.npy");
    expect(results[corrupt]![1].startsWith(prefix)).toBe(true);
    expect(wanted[corrupt]![1].startsWith(prefix)).toBe(true);
    results[corrupt]![1] = prefix;
    wanted[corrupt]![1] = prefix;
    expect(results).toEqual(wanted);

    const after: Record<string, { sha256: string; text?: string }> = {};
    for (const file of await listUserFiles("lut-preset")) {
      const bytes = new Uint8Array(await file.blob.arrayBuffer());
      const entry: { sha256: string; text?: string } = { sha256: createHash("sha256").update(bytes).digest("hex") };
      if (file.path.endsWith(".json")) entry.text = new TextDecoder().decode(bytes);
      after[file.path] = entry;
    }
    expect(Object.fromEntries(Object.entries(after).sort(([a], [b]) => (a < b ? -1 : 1)))).toEqual(expected.library_after);
  });
});
