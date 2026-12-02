// SPDX-License-Identifier: AGPL-3.0-only
// Merges two sources with about 500,000 triangles each and 36 MB of model XML per source. The sources and
// the original's result are local data from tools/oracle/bench_merged_threemf.py; without them this is skipped.
//
// Rules, committed before the first run of this test:
// - the merged file and the footprint match the original as in merged_bambu_3mf_writer.test.ts;
// - budgets of tests/fixtures/tolerances.json: at most 3 times the original's time, fastest of 3 runs, and
//   at most 512 MiB (the floor) or 1.5 times the original's increase of resident memory;
// - the XML parser never holds more than 2 MiB of text, so the 36 MB of XML are not in memory at once.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readFileBytes, writeFile } from "../src/engine/storage";
import { pyFloat, pyJsonDumps, pyJsonLoads } from "../src/lib/python_json.ts";
import { XmlStreamParser } from "../src/lib/xml_stream.ts";
import { readMergeSourceInfo } from "../src/utils/merged_bambu_3mf_writer.ts";
import { MergedSlicer3MFWriter } from "../src/utils/slicer_3mf_writer.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import { n3mfMemoryBytes } from "../src/wasm/n3mf.ts";
import { makeTarget, toSlot } from "./support/merged_threemf.ts";
import { describePackage, fixedUuids, installMachineRegistry } from "./support/threemf_package.ts";

const folder = new URL("../../tests/local-data/merged_threemf/large/", import.meta.url);
const MIB = 1024 * 1024;

describe.skipIf(!existsSync(new URL("reference.json", folder)))("large merged 3MF", () => {
  it("matches the original within its time and memory budgets", async () => {
    const text = readFileSync(new URL("reference.json", folder), "utf8");
    const reference = JSON.parse(text);
    const exact = pyJsonLoads(text) as any;
    installMachineRegistry();
    await loadFatcat();
    const metadataTarget = makeTarget(reference.target)!;
    const paths = await Promise.all([1, 2].map((number) =>
      writeFile(new Uint8Array(readFileSync(new URL(`source-${number}.3mf`, folder))), ".3mf")));

    let retained = 0;
    let xmlBytes = 0;
    let memory = 0;
    const { feed } = XmlStreamParser.prototype;
    const usedMemory = (): number => {
      const { heapUsed, external } = process.memoryUsage();
      return heapUsed + external;
    };
    const before = usedMemory() + await n3mfMemoryBytes();
    XmlStreamParser.prototype.feed = function (this: XmlStreamParser, bytes: Uint8Array): void {
      feed.call(this, bytes);
      xmlBytes += bytes.length;
      retained = Math.max(retained, bytes.length + (this as unknown as { main: string }).main.length);
      memory = Math.max(memory, usedMemory());
    };
    const infoTimes: number[] = [];
    const writeTimes: number[] = [];
    try {
      for (let run = 0; run < 3; run += 1) {
        let started = performance.now();
        const [footprint, slots] = await readMergeSourceInfo(paths[0]!, { metadataTarget });
        infoTimes.push((performance.now() - started) / 1000);
        expect(pyJsonDumps([footprint.map(pyFloat), slots], { sortKeys: true }))
          .toBe(pyJsonDumps(exact.info, { sortKeys: true }));

        started = performance.now();
        const path = await new MergedSlicer3MFWriter().write(paths.map((source, index) => ({
          sourceFilename: `大图 ${index}.png`, source3mfPath: source,
          slots: reference.slots[index].map(toSlot), txMm: 60 * index, tyMm: 5,
        })), "large-merged.3mf", {
          plateWidthMm: 256, plateDepthMm: 256, metadataTarget, uuid4: fixedUuids().next,
          printerId: reference.target.printer_id, nozzleSize: reference.target.nozzle_size,
        });
        writeTimes.push((performance.now() - started) / 1000);
        memory = Math.max(memory, usedMemory());
        if (run === 0) expect(await describePackage(await readFileBytes(path))).toEqual(reference.expected);
      }
    } finally {
      XmlStreamParser.prototype.feed = feed;
    }
    const wasm = await n3mfMemoryBytes();
    const result = {
      info_s: Math.min(...infoTimes), write_s: Math.min(...writeTimes), original_info_s: reference.info_s,
      original_write_s: reference.write_s, xml_mib: xmlBytes / MIB, retained_xml_mib: retained / MIB,
      js_and_wasm_increase_mib: (memory + wasm - before) / MIB, wasm_mib: wasm / MIB,
      original_rss_increase_mib: reference.rss_increase_mib,
    };
    console.log(result);
    expect(result.retained_xml_mib).toBeLessThan(2);
    expect(result.info_s).toBeLessThan(Math.max(0.5, 3 * reference.info_s));
    expect(result.write_s).toBeLessThan(Math.max(0.5, 3 * reference.write_s));
    expect(result.js_and_wasm_increase_mib).toBeLessThan(Math.max(512, 1.5 * reference.rss_increase_mib));
  }, 300_000);
});
