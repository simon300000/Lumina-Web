// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance (set before any web result was seen): none. Results, JSON fields, error types, error texts and
// status codes must be identical to upstream ec3df716, and the index file must match byte for byte. The only
// allowed differences: `engine/errors.ts` has no IsADirectoryError, so its base class OSError is used, and
// paths in errors are relative to the library.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Dict } from "../src/core/single_stage/python_support";
import * as sync from "../src/api/services/lut_registry_sync";
import type { RelatedSnapshots, SnapshotPayload } from "../src/api/services/lut_registry_sync";
import { snapshotIsRecent } from "../src/core/registry_catalog_cache";
import { toPlainJson } from "../src/core/single_stage/python_support";
import { clearStorage, connectPorts, expected, fixture, fromBase64, libraryFiles, outcome } from "./registry_lut_support";

const NOW = new Date("2026-12-01T08:30:00.123Z");
const CONFIG = { base_url: "https://mirror.test/public/v1", channels: ["official", "community"], token: null };

beforeAll(connectPorts);
beforeEach(async () => {
  await clearStorage();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.spyOn(crypto, "randomUUID").mockReturnValue("01234567-89ab-cdef-0123-456789abcdef");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("functions without stored data", () => {
  const logical = (path: string | null) => path?.replace(/^lut-preset\//, "") ?? null;
  const abc = new TextEncoder().encode("abc");
  const functions: Record<string, (input: any) => unknown> = {
    is_safe_zip_path: sync.isSafeZipPath,
    required_parent_dirs: (path: string) => [...sync.requiredParentDirs(path)].sort(),
    canonical_cloud_local_path: sync.canonicalCloudLocalPath,
    safe_lut_path: (path) => logical(sync.safeLutPathUnderRoot(path, false)),
    safe_lut_path_cloud: (path) => logical(sync.safeLutPathUnderRoot(path, true)),
    safe_cloud_target: (path) => logical(sync.safeCloudTarget(path)),
    hex_digest: sync.hexDigest,
    required_content_hash: (value) => sync.requiredContentHash(value, "catalog entry"),
    required_package_bytes: (value) => sync.requiredPackageBytes({ package_bytes: value }),
    required_package_sha256: (value) => sync.requiredPackageSha256({ package_sha256: value }),
    required_lut_file_sha256: (value) => sync.requiredLutFileSha256({ sha256: value }),
    required_lut_file_bytes: sync.requiredLutFileBytes,
    manifest_lut_file: sync.manifestLutFile,
    file_entry_path: sync.fileEntryPath,
    display_name: sync.catalogItemDisplayName,
    record_key: sync.recordKey,
    record_key_from_item: sync.recordKeyFromItem,
    rgb_triplet: sync.isRgbTriplet,
    numeric_triplet: sync.isNumericTriplet,
    expected_bytes: (value) => sync.validateExpectedBytes(abc, value, "LUT file"),
    expected_sha256: (value) => sync.validateExpectedSha256(abc, value, "LUT file"),
  };
  const { package_url: urls, require_base_url: bases, ...cases } = fixture("pure.json") as Record<string, Dict[]>;

  test("every function has a test", () => {
    expect(Object.keys(functions).sort()).toEqual(Object.keys(cases).sort());
  });

  for (const [name, rows] of Object.entries(cases)) {
    test.each(rows.map((row) => [JSON.stringify(toPlainJson(row.input)), row]))(`${name}: %s`, async (_, row) => {
      expect(await outcome(() => functions[name](row.input))).toEqual(expected(row));
    });
  }

  test.each(urls.map((row) => [JSON.stringify(row.url), row.base, row]))("package URL %s from %s", async (_, base, row) => {
    expect(await outcome(() => sync.resolveSameOriginPackageUrl(row.url, base))).toEqual(expected(row));
  });

  test.each(bases)("base URL $base", async (row) => {
    expect(await outcome(() => sync.requireBaseUrl({ base_url: row.base }))).toEqual(expected(row));
  });
});

test.each(fixture("payloads.json") as Dict[])("LUT file: $name", async (row) => {
  const result = await outcome(() => sync.validateLutPayload(fromBase64(row.data), `tmp/case${row.extension}`));
  expect(result).toEqual(expected(row));
});

test.each(fixture("packages.json") as Dict[])("package: $name", async (row) => {
  const result = await outcome(() => sync.installLutArchiveBytes(row.entry, fromBase64(row.package), "test:source"));
  expect(result).toEqual(expected(row));
  expect(await libraryFiles()).toEqual(row.files);
});

describe("cached pages", () => {
  const data = fixture("pages.json") as Record<string, any>;
  const source = (payloads: SnapshotPayload[]): RelatedSnapshots => ({
    async *relatedPayloads({ maxAgeSeconds = null } = {}) {
      for (const payload of payloads) {
        if (maxAgeSeconds === null || snapshotIsRecent(payload as Dict, maxAgeSeconds)) yield payload;
      }
    },
  });
  const check = async (fn: () => unknown, row: Dict) => expect(await outcome(fn)).toEqual(expected(row));

  test("reads pages", async () => {
    for (const row of data.pages) await check(() => sync.catalogPage(row.input), row);
  });

  test("combines pages", async () => {
    for (const row of data.slices) {
      const result = await sync.cachedCatalogSlice(source(data.sets[row.set]), row.offset, row.limit);
      // The response headers of upstream: `cached` is always "true".
      await check(() => result && { body: result.body, cached: "true", fetched_at: result.fetchedAt }, row);
    }
  });

  test("knows whether the pages are complete", async () => {
    for (const row of data.covered) {
      await check(() => sync.catalogFullyCovered(row.spans, new Set(row.totals)), row);
    }
  });

  test("combines previews", async () => {
    expect(data.previews.length).toBeGreaterThan(100);
    for (const row of data.previews) {
      await check(() => sync.cachedPreviews(
        source(data.sets[row.set]), source(data.batches[row.batch]), new Set(row.wanted),
        { offline: row.offline, liveRows: data.live[row.live] },
      ), row);
    }
  });

  test("selects preview rows", async () => {
    for (const row of data.preview_rows) await check(() => sync.previewRows(row.body, new Set(row.wanted)), row);
  });

  test("normalizes responses", async () => {
    for (const row of data.responses) {
      const offlinePages = row.set === null ? null : source(data.sets[row.set]);
      await check(() => sync.normalizeCatalogResponse(row.payload, CONFIG, { offset: row.offset, offlinePages }), row);
    }
  });

  test("names groups", async () => {
    for (const row of data.groups) {
      await check(() => sync.snapshotGroup(row.channels, { previews: row.previews }), row);
    }
  });
});
