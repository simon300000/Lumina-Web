// SPDX-License-Identifier: AGPL-3.0-only
// Compares the merged 3MF writer with files and errors of upstream Python
// (tests/fixtures/merged_threemf/cases.json.gz from tools/oracle/gen_merged_threemf.py).
//
// Rules, committed before the first run of the Web code (the same as in bambu_3mf_writer.test.ts):
// - entry names, order, flags, compression methods, timestamps and CRCs: exact;
// - all uncompressed content except PNG (model XML with coordinates, transforms and UUIDs, project
//   settings, metadata, relationships): identical bytes, so JSON `1` and `1.0` also differ;
// - PNG: identical decoded mode, size and pixels. Its compressed bytes, and therefore whether the ZIP
//   stores or deflates it, may differ;
// - L1 watermark payload and L2 marker, warnings and the number of UUIDs used (also before an error): exact;
// - footprints and slots of readMergeSourceInfo: exact;
// - errors: same type, text and fields. Storage paths replace the original file paths in inputs only.
import { beforeAll, describe, expect, it } from "vitest";
import { ExportStorageError } from "../src/core/errors.ts";
import { OSError, RuntimeError, ValueError } from "../src/engine/errors.ts";
import { readFile, readFileBytes } from "../src/engine/storage";
import { pyFloat } from "../src/lib/python_json.ts";
import { openZipFile } from "../src/lib/zip_file.ts";
import { readMergeSourceInfo } from "../src/utils/merged_bambu_3mf_writer.ts";
import { MergedSlicer3MFWriter, type MergedItem } from "../src/utils/slicer_3mf_writer.ts";
import { DocumentBuilder } from "../src/wasm/n3mf.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import {
  compareCases, makeTarget, reference, runCase, sourcePath, toOptions, toSlot,
} from "./support/merged_threemf.ts";
import { METADATA_DATE, installMachineRegistry } from "./support/threemf_package.ts";

async function makeItems(items: any[]): Promise<MergedItem[]> {
  return Promise.all(items.map(async (item) => ({
    sourceFilename: item.name, source3mfPath: await sourcePath(item.source),
    slots: item.slots.map(toSlot), txMm: item.tx_mm, tyMm: item.ty_mm,
  })));
}

describe("merged 3MF writer", () => {
  beforeAll(async () => {
    installMachineRegistry();
    await loadFatcat();
  });

  const groups = new Map<string, any[]>();
  for (const item of reference.cases) {
    if (item.kind === "assemble") continue;
    const group = `${item.kind}: ${item.name.split(/[ -]/)[0]}`;
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  for (const [group, items] of groups) {
    it(`${group} (${items.length})`, () => compareCases(items, (item) => runCase(item, async (uuid4) => {
      const metadataTarget = item.kind === "info" ? null : makeTarget(item.target);
      switch (item.kind) {
        case "write":
          return new MergedSlicer3MFWriter().write(await makeItems(item.items), item.output, {
            plateWidthMm: 200, plateDepthMm: 200, metadataTarget, uuid4,
            metadataDate: METADATA_DATE, ...toOptions(item.options),
          });
        case "write_puzzle":
          return new MergedSlicer3MFWriter().writePuzzle(await makeItems(item.items), item.output, {
            buildTransforms: item.transforms, metadataTarget: metadataTarget!, uuid4, metadataDate: METADATA_DATE,
            overviewPngBytes: item.overview === null ? null : new Uint8Array(Buffer.from(item.overview, "base64")),
            ...toOptions(item.options),
          });
        default: {
          const [footprint, slots] = await readMergeSourceInfo(await sourcePath(item.source), {
            metadataTarget: makeTarget(item.target), useBaseMaterialNames: item.names,
          });
          // Python returns floats. Here they are plain numbers, so `31` stands for `31.0`.
          return [footprint.map(pyFloat), slots];
        }
      }
    })), 600_000);
  }

  it("also reads sources from Blobs", async () => {
    const item = reference.cases.find((candidate) => candidate.name === "materials same");
    await compareCases([item], (current) => runCase(current, async (uuid4) => {
      const items = await makeItems(current.items);
      const blobs = await Promise.all(items.map(async (entry) => ({
        ...entry, source3mfPath: (await readFile(entry.source3mfPath as string))!,
      })));
      return new MergedSlicer3MFWriter().write(blobs, current.output, {
        plateWidthMm: 200, plateDepthMm: 200, metadataTarget: makeTarget(current.target), uuid4,
        metadataDate: METADATA_DATE,
        ...toOptions(current.options),
      });
    }));
  });

  const failures: [string, Error, (error: any) => void][] = [
    ["OSError", new OSError("No space left"), (error) => {
      // Upstream's write_3mf_document reports storage errors with this type.
      expect(error).toBeInstanceOf(ExportStorageError);
      expect(error).toMatchObject({ error_type: "export_write_failed", stage: "write" });
    }],
    ["ValueError", new ValueError("x"), (error) => expect(error).toBeInstanceOf(ValueError)],
    ["RuntimeError", new RuntimeError("x"), (error) => expect(error).toBeInstanceOf(RuntimeError)],
  ];
  for (const [name, failure, check] of failures) {
    it(`handles ${name} while writing, and releases the builder`, async () => {
      const item = reference.cases.find((candidate) => candidate.name === "materials same");
      const { write, dispose } = DocumentBuilder.prototype;
      let disposed = 0;
      DocumentBuilder.prototype.write = () => {
        throw failure;
      };
      DocumentBuilder.prototype.dispose = function (this: DocumentBuilder) {
        disposed += 1;
        dispose.call(this);
      };
      try {
        const error = await new MergedSlicer3MFWriter().write(await makeItems(item.items), "out/合并.3mf", {
          plateWidthMm: 200, plateDepthMm: 200, metadataTarget: makeTarget(item.target), ...toOptions(item.options),
        }).catch((caught: unknown) => caught);
        check(error);
        expect(disposed).toBe(1);
      } finally {
        Object.assign(DocumentBuilder.prototype, { write, dispose });
      }
    });
  }

  it("uses random UUIDs by default", async () => {
    const item = reference.cases.find((candidate) => candidate.name === "build no component uuid");
    const path = await new MergedSlicer3MFWriter().write(await makeItems(item.items), item.output, {
      plateWidthMm: 200, plateDepthMm: 200, metadataTarget: makeTarget(item.target), ...toOptions(item.options),
    });
    const source = await openZipFile(new Blob([await readFileBytes(path)]));
    const model = new TextDecoder().decode(await source.read("3D/3dmodel.model"));
    const uuids = [...model.matchAll(/UUID="([^"]+)"/g)].map((match) => match[1]!);
    expect(uuids.filter((uuid) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid)).length)
      .toBe(2);
  });
});
