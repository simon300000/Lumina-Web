// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_zip_budget.py. Level E: results, error types and messages must match Python.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ZipBudget, checkZipArchiveSize, preflightZipDirectory } from "../src/core/zip_budget";
import { ZipReader } from "../src/lib/zip";
import { openZipFile } from "../src/lib/zip_file";

type Outcome = { result?: unknown; error?: string; message?: string; code?: string | null };
interface Case {
  name: string;
  data: string;
  preflight: Record<string, Outcome>;
  extract: (Outcome & { limits: [number, number, number]; selected: string[] | null })[];
}
const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/zip_budget.json", import.meta.url), "utf8"),
) as { archive_size: Outcome[]; cases: Case[] };

async function outcome(run: () => unknown): Promise<Outcome> {
  try {
    return { result: (await run()) ?? null };
  } catch (error) {
    const { name, message, error_type: code } = error as Error & { error_type?: string };
    return { error: name, message, code: code ?? null };
  }
}

describe("ZIP budget", () => {
  it("limits the compressed size", async () => {
    expect([await outcome(() => checkZipArchiveSize(10, 10)), await outcome(() => checkZipArchiveSize(11, 10))])
      .toEqual(reference.archive_size);
  });

  describe.each(reference.cases)("$name", ({ name, data, preflight, extract }) => {
    const bytes = new Uint8Array(Buffer.from(data, "base64"));

    it("has the same directory checks", async () => {
      for (const [limit, expected] of Object.entries(preflight)) {
        expect(await outcome(() => preflightZipDirectory(bytes, Number(limit)))).toEqual(expected);
        expect(await outcome(() => preflightZipDirectory(new Blob([bytes]), Number(limit)))).toEqual(expected);
      }
    });

    it.each(extract)("counts the real sizes in memory: $limits $selected", async ({ limits, selected, ...expected }) => {
      expect(await outcome(() => {
        const budget = new ZipBudget(...limits);
        const names = selected && new Set(selected);
        const archive = new ZipReader(bytes);
        budget.preflight(archive.entries, names);
        const sizes = archive.entries.filter((entry) => !names || names.has(entry.name))
          .map((entry) => budget.read(archive, entry).length);
        return { sizes, expanded_bytes: budget.expandedBytes };
      })).toEqual(expected);
    });

    // ZipFile does not support bzip2, and it does not accept a directory entry that ends after the directory.
    it.skipIf(name === "bzip2" || name === "long_comment_field").each(extract)(
      "counts the real sizes of a Blob: $limits $selected",
      async ({ limits, selected, ...expected }) => {
        expect(await outcome(async () => {
          const budget = new ZipBudget(...limits);
          const names = selected && new Set(selected);
          const archive = await openZipFile(new Blob([bytes]));
          budget.preflight(archive.entries, names);
          const sizes: number[] = [];
          for (const entry of archive.entries) {
            if (names && !names.has(entry.name)) continue;
            let size = 0;
            for await (const chunk of budget.chunks(archive, entry)) size += chunk.length;
            sizes.push(size);
          }
          return { sizes, expanded_bytes: budget.expandedBytes };
        })).toEqual(expected);
      },
    );
  });

  it("stops reading a member at the limit", async () => {
    const { ZipFileWriter } = await import("../src/lib/zip_file");
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const writer = new ZipFileWriter((chunk) => parts.push(chunk.slice()));
    await writer.add("zeros", [new Uint8Array(32 * 1024 * 1024)]);
    writer.finish();
    const archive = await openZipFile(new Blob(parts));
    const member = { ...archive.entries[0], size: 10 };
    let received = 0;
    await expect((async () => {
      for await (const chunk of new ZipBudget(1, 1024 ** 2, 1024 ** 3).chunks(archive, member)) received += chunk.length;
    })()).rejects.toMatchObject({ error_type: "zip_entry_too_large" });
    expect(received).toBeLessThanOrEqual(1024 ** 2);
  });
});
