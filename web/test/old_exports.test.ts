// SPDX-License-Identifier: AGPL-3.0-only
// Templates and 3MF files that users have from the previous version (upstream ec3df716, Bambu Studio project
// version 02.09.01.70): the results must be those of the current upstream
// (tests/fixtures/old_exports/cases.json.gz from tools/oracle/gen_old_exports.py).
//
// Rules, committed before the first run of the Web code: exported and merged files as in
// bambu_3mf_writer.test.ts; template metadata, slots and errors: exact.
import { gunzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { MemoryTemplateStore, importTemplate, listTemplates, setTemplateStore } from "../src/core/custom_3mf_templates.ts";
import { readFileBytes } from "../src/engine/storage";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json.ts";
import { openZipFile } from "../src/lib/zip_file.ts";
import { readSourceMetadata, selectMetadataTarget } from "../src/utils/fatcat_metadata.ts";
import { MergedSlicer3MFWriter, exportSceneWithSlicerMetadata } from "../src/utils/slicer_3mf_writer.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import { toOptions, toSlot } from "./support/merged_threemf.ts";
import { fixtureBytes } from "./support/threemf.ts";
import { METADATA_DATE, buildScene, describePackage, fixedUuids, installMachineRegistry } from "./support/threemf_package.ts";

const load = (name: string): string => new TextDecoder().decode(gunzipSync(fixtureBytes(`old_exports/${name}.json.gz`)));
const documents = JSON.parse(load("documents")) as { id: string; document: string }[];
const reference = JSON.parse(load("cases")) as { saved: any[]; files: any[] };
// Results keep Python's number types.
const exact = pyJsonLoads(load("cases")) as any;
const dumps = (value: unknown): string => pyJsonDumps(value, { ensureAscii: false, sortKeys: true });

async function outcome(call: () => Promise<unknown>): Promise<string> {
  try {
    return dumps({ result: await call() });
  } catch (error: any) {
    return dumps({ error: {
      type: error.name, message: error.message, ...(error.layout === undefined ? {} : { layout: error.layout }),
    } });
  }
}

const expected = ({ result, error }: any): string => dumps(error === undefined ? { result } : { error });

beforeAll(async () => {
  installMachineRegistry();
  await loadFatcat();
});

describe("templates saved by the previous version", () => {
  const store = new MemoryTemplateStore();
  beforeAll(async () => {
    setTemplateStore(store);
    for (const { id, document } of documents) await store.write("user", id, document);
  });

  it("are listed with the current metadata", async () => {
    const listed = new Map((await listTemplates()).map((item) => [item.id, dumps(item)]));
    expect(listed.size).toBe(11);
    for (const item of exact.saved) expect(listed.get(item.id)).toBe(dumps(item.metadata));
  });

  it(`export the same files or errors (${reference.saved.length})`, async () => {
    expect(reference.saved.length).toBe(33);
    for (const [index, item] of reference.saved.entries()) {
      const { preview_colors: colors, ...options } = item.options;
      const actual = await outcome(async () => describePackage(await readFileBytes(await exportSceneWithSlicerMetadata({
        ...toOptions(options), previewColors: new Map(Object.entries(colors).map(([key, value]) => [Number(key), value])),
        scene: buildScene(item.scene), outputPath: "output.3mf", custom3mfTemplateId: item.id,
        uuid4: fixedUuids().next, metadataDate: METADATA_DATE,
      }))));
      expect({ file: item.file, count: item.scene.length, actual })
        .toEqual({ file: item.file, count: item.scene.length, actual: expected(exact.saved[index]) });
    }
  }, 300_000);
});

describe("3MF files exported by the previous version", () => {
  for (const [index, item] of reference.files.entries()) {
    it(`${item.file}`, async () => {
      const file = new Blob([fixtureBytes(`old_exports/${item.file}`)]);
      const wanted = exact.files[index];
      const target = selectMetadataTarget({
        slicer: item.device.slicer, printerId: item.device.printer_id, nozzleSize: item.device.nozzle_size,
        deviceProfileId: item.device.device_profile_id, buildPlateId: null,
      });
      expect(await outcome(() => importTemplate(file, "Old", {
        store: new MemoryTemplateStore(), idFactory: () => "63".padStart(32, "0"),
      }))).toBe(expected(wanted.import));
      const slots = async (given: typeof target | null): Promise<unknown> =>
        (await readSourceMetadata(await openZipFile(file), { target: given })).slots;
      expect(await outcome(() => slots(null))).toBe(expected(wanted.read));
      expect(await outcome(() => slots(target))).toBe(expected(wanted.read_target));
      expect(await outcome(async () => describePackage(await readFileBytes(await new MergedSlicer3MFWriter().write(
        [{ sourceFilename: item.file, source3mfPath: file, slots: item.slots.map(toSlot), txMm: 10, tyMm: 10 }],
        "output.3mf",
        {
          plateWidthMm: 200, plateDepthMm: 200, metadataTarget: target, printerId: item.device.printer_id,
          nozzleSize: item.device.nozzle_size, deviceProfileId: item.device.device_profile_id,
          uuid4: fixedUuids().next, metadataDate: METADATA_DATE,
        },
      ))))).toBe(expected(wanted.merge));
    }, 120_000);
  }
});
