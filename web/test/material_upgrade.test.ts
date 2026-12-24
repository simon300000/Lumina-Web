// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

// Data that the app saved with upstream ec3df716 (tests/fixtures/registry_material_old/) must still work with
// e31d78c8. These tests use the real modules, not recorded results, and check only the changes that matter to a user.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/api/app";
import { isStaticCatalog, materialRegistryUrl, resourceProvider } from "../src/core/public_resources";
import { prepareContribution } from "../src/core/resource_contribution";
import { SOURCES_KEY } from "../src/core/resource_sources";
import * as library from "../src/core/single_stage/material_library";
import * as materialSync from "../src/core/single_stage/material_sync";
import type { Dict } from "../src/core/single_stage/python_support";
import { setValue } from "../src/engine/db";
import { readFileBytes } from "../src/engine/storage";
import { writeZip } from "../src/lib/zip";
import { installFetch, readLibrary, resetData, writeLibrary } from "./registry_material_support";

type Files = Record<string, string>;
interface OldData {
  updated_twice: Files;
  saved: Files;
  exported: [name: string, mode: number, method: number, content: string][];
  archives: Record<string, string>;
}
const old = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/registry_material_old/library.json", import.meta.url), "utf8"),
) as OldData;
const INDEX = "materials/_sync/index.json";
const archive = (name: string) => new Uint8Array(Buffer.from(old.archives[name], "base64"));
const importZip = (archiveBytes: Uint8Array<ArrayBuffer>) => library.importSavedStageAMaterialArchives({ archiveBytes });
const list = () => library.listSavedStageAMaterialArchives() as Promise<Dict[]>;
const names = async () => (await list()).map((item) => item.directory_name).sort();
const installed = async () => (JSON.parse((await readLibrary())[INDEX] as string) as Dict).installed as Record<string, Dict>;

beforeAll(installFetch); // The catalog cannot be reached.
beforeEach(resetData);
afterAll(() => vi.unstubAllGlobals());

describe("a library with a synchronization index", () => {
  beforeEach(() => writeLibrary(old.updated_twice));

  it("is listed with its package identity, and reading changes nothing", async () => {
    expect(await names()).toEqual(["瑞贝思/PLA 白", "瑞贝思/PLA 白_20260102_030407"]);
    const status = await materialSync.getMaterialSyncStatus();
    expect(status.index_state).toBe("ready");
    expect(status.installed).toContainEqual(expect.objectContaining({ material_id: "mat_1", revision_id: "rev_2" }));
    expect(await readLibrary()).toEqual(old.updated_twice);
  });

  it("can go back to the earlier version and forward again", async () => {
    await materialSync.rollbackMaterialSyncRevision({ materialId: "mat_1", revisionId: "rev_1" });
    expect((await installed()).mat_1).toMatchObject({ revision_id: "rev_1", local_directory: "瑞贝思/PLA 白" });
    await materialSync.rollbackMaterialSyncRevision({ materialId: "mat_1", revisionId: "rev_2" });
    expect((await installed()).mat_1.revision_id).toBe("rev_2");
  });

  it("does not install a package again", async () => {
    const before = await readLibrary();
    expect((await importZip(archive("ok_rev2"))).imported_materials).toEqual([]);
    expect(Object.keys(await readLibrary())).toEqual(Object.keys(before));
  });

  it("can export its materials for another library", async () => {
    const result = await library.exportSavedStageAMaterialArchives({ directoryNames: ["瑞贝思/PLA 白"] });
    const bytes = await readFileBytes(result.archive_path);
    await resetData();
    expect((await importZip(bytes as Uint8Array<ArrayBuffer>)).imported_materials).toHaveLength(1);
    expect(await names()).toEqual(["瑞贝思/PLA 白"]);
  });
});

it("a saved calibration is listed, renamed and exported", async () => {
  await writeLibrary(old.saved);
  const [name] = await names() as string[];
  expect(name).toBe("新 _料_");
  await library.updateSavedStageAMaterialArchiveMetadata({ directoryName: name, materialName: "Renamed" });
  expect((await list())[0].material_name).toBe("Renamed");
  expect((await library.exportSavedStageAMaterialArchives({ directoryNames: [name] })).exported_directory_names).toEqual([name]);
});

it("an exported ZIP file can be imported", async () => {
  const zip = writeZip(old.exported.map(([name, , , content]) => ({ name, data: new TextEncoder().encode(content) })));
  expect((await importZip(zip as Uint8Array<ArrayBuffer>)).imported_materials).toHaveLength(2);
  expect(await names()).toEqual(["Other/PETG", "瑞贝思/PLA 白"]);
});

it.each(["ok", "export", "plain"])("the package %s can be imported", async (name) => {
  expect((await importZip(archive(name))).imported_materials.length).toBeGreaterThan(0);
});

it("several archives are imported together or not at all", async () => {
  const blob = (bytes: Uint8Array<ArrayBuffer>) => new Blob([bytes]);
  await expect(library.importMaterialArchives([blob(archive("ok")), blob(new Uint8Array(9))])).rejects.toThrow();
  expect(await readLibrary()).toEqual({});
  await library.importMaterialArchives([blob(archive("ok")), blob(archive("ok_rev2"))]);
  expect((await installed()).mat_1.revision_id).toBe("rev_2");
});

describe("materials with IDs that packages no longer accept", () => {
  it.each([null, ""])("material_id %j: listed, but not exported", async (id) => {
    const path = "materials/瑞贝思/PLA 白/material.json";
    const edited = JSON.stringify({ ...(JSON.parse(old.updated_twice[path]) as Dict), material_id: id });
    await writeLibrary({
      [path]: edited,
      "materials/瑞贝思/PLA 白/stage_A_parameters.json": old.updated_twice["materials/瑞贝思/PLA 白/stage_A_parameters.json"],
    });
    expect(await names()).toEqual(["瑞贝思/PLA 白"]);
    await expect(library.exportSavedStageAMaterialArchives({ directoryNames: ["瑞贝思/PLA 白"] })).rejects.toThrow("material_id");
    expect((await readLibrary())[path]).toBe(edited);
  });
});

it.each(["{", "[]", '{"installed": {}, "installed": {}}'])("the damaged index %j is never replaced", async (index) => {
  await writeLibrary({ ...old.updated_twice, [INDEX]: index });
  const before = await readLibrary();
  expect(await names()).toHaveLength(2);
  expect((await materialSync.getMaterialSyncStatus()).index_state).toBe("invalid");
  await expect(importZip(archive("ok"))).rejects.toThrow("Cannot overwrite a damaged material sync index");
  expect(await readLibrary()).toEqual(before);
});

describe("saved resource sources", () => {
  const RAW = "https://raw.githubusercontent.com/lumina-layer-studio/Lumina-materials/master/public/v1";
  const PAGES = "https://lumina-layer-studio.github.io/Lumina-materials/public/v1";

  it.each([
    [{ mode: "default", mirror_url: "" }, PAGES], [{ mode: "github", mirror_url: "" }, PAGES],
    [{ mode: "mirror", mirror_url: RAW }, RAW], [{ mode: "mirror", mirror_url: "https://m.test/v1" }, "https://m.test/v1"],
  ])("%j", async (saved, url) => {
    await setValue(SOURCES_KEY, JSON.stringify({ schema_version: 1, ...saved }));
    expect(await materialRegistryUrl()).toBe(url);
    expect(await resourceProvider("MATERIAL")).toBe("github");
    expect(await isStaticCatalog(RAW)).toBe(true);
  });
});

it("a contribution has no local paths, and only the public fields of the backings", async () => {
  const directory = "materials/瑞贝思/PLA 白";
  const backing = (side: string) => ({
    id: side, revision: "1", side, thickness_mm: 3, reflectance_ratio: [0.5], device_path: "/home/x",
    optics: { unit: "reflectance_ratio", channel_kind: "gray", geometry: "45/0", response_curve_ref: "/home/x/a.csv", x: 1 },
  });
  const saved = JSON.parse(old.updated_twice[`${directory}/material.json`]) as Dict;
  await writeLibrary({
    ...old.updated_twice,
    [`${directory}/material.json`]: JSON.stringify({
      ...saved, backing_snapshot: { white: backing("white"), black: backing("black") },
      fit_summary: { ...(saved.fit_summary as Dict), warnings: ["low contrast", "see /home/x/log"], report_path: "/home/x" },
    }),
  });
  const prepared = await prepareContribution("materials", "瑞贝思/PLA 白");
  const text = new TextDecoder().decode(prepared.files.get("material.json"));
  expect(text).not.toContain("/home/x");
  const archive = JSON.parse(text) as Dict;
  expect(archive.fit_summary).toMatchObject({ warnings: ["low contrast"] });
  expect((archive.backing_snapshot as Dict).white).toEqual({
    id: "white", revision: "1", side: "white", thickness_mm: 3, reflectance_ratio: [0.5],
    optics: { unit: "reflectance_ratio", channel_kind: "gray", geometry: "45/0" },
  });
});
