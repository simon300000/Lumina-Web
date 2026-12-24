// SPDX-License-Identifier: AGPL-3.0-only
// The materials in a .lum project. Results of upstream e31d78c8 for the archives of today, of older projects
// (tests/fixtures/project_materials_old and editor_project_old/web/material_project.lum) and for damaged files. See
// tools/oracle/gen_project_materials.py. Cases of upstream tests/test_project_materials_unit.py are included.
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { handleRequest } from "../src/api/app";
import { decodeEditorProject } from "../src/api/editor_project";
import { discardProjectResources, stageProjectResources } from "../src/api/project_resources";
import { packMaterialSource, unpackMaterialSource } from "../src/core/projects/materials";
import { readProject } from "../src/core/projects/container";
import { HTTPException, type HttpResponse } from "../src/engine/http";
import { changeUserFiles, listUserFiles, readUserFileText } from "../src/engine/user_files";
import { ZipReader } from "../src/lib/zip";
import { type Json, fixture, readJson, sessionOf, toSpec, withoutTuples } from "./support/editor_project";

const reference: Json = readJson("project_materials/reference.json");
const text = new TextDecoder();
const LIBRARY = "materials";

beforeAll(async () => {
  await changeUserFiles(async (files) => {
    for (const [path, content] of Object.entries(reference.library as Record<string, string>)) {
      await files.write(`${LIBRARY}/${path}`, content);
      await files.write(`${LIBRARY}/${path.slice(0, path.lastIndexOf("/"))}/photo.png`, "private");
    }
  });
});
afterEach(async () => expect(await listUserFiles("project_resources")).toEqual([]));

const members = (data: Uint8Array): [string, string][] => {
  const reader = new ZipReader(data);
  return reader.entries.map((entry) => [entry.name, text.decode(reader.read(entry))]);
};

describe("saving", () => {
  for (const { name, directory_names: names, members: expected } of reference.packed) {
    it(`${name}: the same bytes as upstream in every file`, async () => {
      expect(members(await packMaterialSource(names))).toEqual(expected);
    });
  }

  it("contains only the inputs of the solver", async () => {
    const data = members(await packMaterialSource(["Brand/Red"])).map(([, content]) => content).join("");
    expect(data).not.toMatch(/\/private|path_|source_path|meta/);
  });
});

/** Python writes 1.0 where JavaScript writes 1. Both are the same number. */
const values = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([path, content]) => [path, JSON.parse(content)]));

async function open(archive: Uint8Array, names: string[]): Promise<Json> {
  let resources;
  try {
    resources = await stageProjectResources(null, new File([archive.slice()], "materials.zip"), names);
  } catch (error) {
    if (!(error instanceof HTTPException)) throw error;
    return { status: error.status_code, detail: error.detail };
  }
  const root = resources!.materials_dir!;
  const files: Record<string, string> = {};
  for (const { path } of await listUserFiles(root)) files[path.slice(root.length + 1)] = await readUserFileText(path);
  await discardProjectResources(resources);
  return { files };
}
const archiveOf = (item: Json) =>
  item.file ? fixture(`project_materials_old/${item.file}`) : new Uint8Array(Buffer.from(item.archive, "base64"));

describe("opening", () => {
  for (const item of reference.opened) {
    it(item.name, async () => {
      const actual = await open(archiveOf(item), item.directory_names);
      if (item.files) expect(values(actual.files)).toEqual(values(item.files));
      else expect(actual).toEqual({ status: item.status, detail: item.detail });
    });
  }

  it("writes nothing when the archive is damaged", async () => {
    await expect(unpackMaterialSource(new TextEncoder().encode("broken"), "project_resources/e/1/materials", ["x"]))
      .rejects.toMatchObject({ code: "corrupt_archive" });
  });
});

it("a material project of the older Web opens with its materials and edits", async () => {
  const project = await readProject(fixture("editor_project_old/web/material_project.lum"));
  const names = ["Brand/Red", "Blue"];
  const { files } = await open(new Uint8Array(await new Blob([project.assets.get("materials")!.data as BlobPart]).arrayBuffer()), names);
  expect(JSON.parse(files["project_materials_index.json"]!))
    .toEqual({ "Brand/Red": "0", Blue: "1" });
  expect(JSON.parse(files["0/stage_a.json"]).parameters.channels[0].E).toEqual([0.1, 0.2, 0.3]);
  // Its editor checkpoint is from before materials had their own backing slot.
  const item = readJson("editor_project_old/cases.json").find(({ name }: Json) => name === "backing_recipe");
  const restored = await decodeEditorProject(new Uint8Array(await new Blob([project.assets.get("editor")!.data as BlobPart]).arrayBuffer()), await sessionOf(item.fresh));
  const { expected } = readJson("editor_project/reference.json").find(({ name }: Json) => name === "backing_recipe");
  expect(toSpec(restored.preview_cache_arrays)).toEqual(withoutTuples(expected.preview_cache_arrays));
});

describe("routes", () => {
  const request = (path: string, body: Json): Promise<HttpResponse> => handleRequest({
    method: "POST", path: `/api/projects/${path}`, query: new URLSearchParams(), signal: new AbortController().signal,
    headers: new Headers(body.kind === "text" ? { "content-type": "application/json" } : {}), body,
  });
  const capture = (names: unknown) =>
    request("material-source", { kind: "text", text: JSON.stringify({ directory_names: names }) });
  const validate = (data: Uint8Array, names: string[]) => request("material-source/validate", {
    kind: "form", entries: [["project_materials", new File([data.slice()], "materials.zip")], ...names.map((name) => ["directory_names", name])],
  });
  const detail = (response: HttpResponse) => [response.status, JSON.parse(response.body as string).detail];

  it("saves and checks materials", async () => {
    const saved = await capture(["Brand/Red", "Blue"]);
    expect([saved.status, saved.headers.get("content-type")]).toEqual([200, "application/zip"]);
    const checked = await validate(saved.body as Uint8Array, ["Brand/Red", "Blue"]);
    expect([checked.status, checked.body]).toEqual([204, null]);
    expect(detail(await validate(saved.body as Uint8Array, ["Brand/Red", "Other"])))
      .toEqual([422, { stage: "project_material", code: "material_not_in_project" }]);
    expect(detail(await validate(new TextEncoder().encode("broken"), ["Blue"])))
      .toEqual([422, { stage: "project_material", code: "corrupt_archive" }]);
  });

  it.each([
    [["Missing"], "missing_material_file"], [["_sync/Red"], "missing_material_file"], [["../Red"], "corrupt_archive"], [[], "corrupt_archive"],
  ])("cannot save %j", async (names, code) => {
    expect(detail(await capture(names))).toEqual([422, { stage: "project_material", code }]);
  });

  it("does not save internal copies", async () => {
    const [material, stage] = ["material.json", "stage_A_parameters.json"].map((name) => reference.library[`Brand/Red/${name}`]);
    await changeUserFiles(async (files) => {
      await files.write(`${LIBRARY}/_sync/x/material.json`, material);
      await files.write(`${LIBRARY}/_sync/x/stage_A_parameters.json`, stage);
    });
    expect(detail(await capture(["_sync/x"]))).toEqual([422, { stage: "project_material", code: "corrupt_archive" }]);
  });
});
