// SPDX-License-Identifier: AGPL-3.0-only
// The routes of api/routers/projects.py @ ec3df716, as upstream tests/test_project_resource_api_unit.py,
// test_project_workflows_unit.py and test_project_dependencies_unit.py use them: import and export round trips,
// private lifetimes, and the status codes and texts of the original for invalid input.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import { projectDependencies } from "../src/api/lut_ports";
import { revisionBytes } from "../src/api/project_export";
import { cleanupProjectMaterials, stageProjectResources } from "../src/api/project_resources";
import { resolveProjectLut } from "../src/api/project_workflows";
import { loadMaterials } from "../src/core/material_lut_provider";
import { exportSavedStageAMaterialArchives } from "../src/core/single_stage/material_library";
import { changeUserFiles, listUserFiles } from "../src/engine/user_files";
import { SUPPORTED_SLICERS } from "../src/config/printers";
import { buildProjectBytes, readProject } from "../src/core/projects/container";
import { packLutSource } from "../src/core/projects/dependencies";
import { ProjectSnapshot, WorkflowDocument } from "../src/core/projects/schema";
import type { FormEntry, HttpResponse } from "../src/engine/http";
import { fileExists, readFileBytes, writeFile } from "../src/engine/storage";
import { ZipReader, writeZip } from "../src/lib/zip";
import { LUTManager } from "../src/utils/lut_manager";

const ROOT = new URL("../../tests/fixtures/registry_projects/", import.meta.url);
const bytes = (name: string) => new Uint8Array(readFileSync(new URL(name, ROOT)));
const PNG = new Uint8Array(Buffer.from(
  JSON.parse(readFileSync(new URL("build.json", ROOT), "utf8")).snapshots[0].spec.thumbnail.data, "base64",
));

async function call(method: string, path: string, entries: FormEntry[] | null = null): Promise<HttpResponse> {
  return handleRequest({
    method, path, query: new URLSearchParams(), signal: new AbortController().signal, headers: new Headers(),
    body: entries === null ? null : { kind: "form", entries },
  });
}
const json = (response: HttpResponse) => JSON.parse(response.body as string);
const file = (data: Uint8Array, name: string) => new File([data.slice()], name);
async function body(response: HttpResponse): Promise<Uint8Array> {
  const value = response.body as unknown;
  if (value instanceof Uint8Array) return value;
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  return new TextEncoder().encode(String(value));
}

describe("revisions", () => {
  test("a frozen revision is private and readable after the editor closed", async () => {
    const snapshot = ProjectSnapshot.new({
      name: "Frozen", workflow_kinds: ["converter"],
      documents: [new WorkflowDocument({ document_id: "converter.main", kind: "converter", schema_version: 2, payload: new Map() })],
    });
    const data = buildProjectBytes(snapshot);
    const response = await call("POST", "/api/projects/revisions", [["project", file(data, "a.lum")]]);
    expect(response.status).toBe(200);
    const result = json(response);
    expect(result).toEqual({ file_id: expect.any(String), project_id: snapshot.project_id, revision_id: snapshot.revision_id });
    const saved = await revisionBytes(result.file_id, fileRegistry);
    expect(new Uint8Array(await saved!.arrayBuffer())).toEqual(data);
    expect((await fileRegistry.getEntry(result.file_id))!.is_public).toBe(false);
    const project = await readProject(new Uint8Array(await saved!.arrayBuffer()));
    expect(project.name).toBe("Frozen");
  });

  for (const [name, data] of [
    ["not a project", new TextEncoder().encode("not a project")],
    ["truncated", new TextEncoder().encode("PK\x03\x04truncated")],
    ["unsafe path", writeZip([{ name: "../outside", data: new TextEncoder().encode("invalid") }])],
  ] as const) {
    test(`invalid revision: ${name}`, async () => {
      const response = await call("POST", "/api/projects/revisions", [["project", file(data, "a.lum")]]);
      expect([response.status, json(response)]).toEqual([422, { detail: "Invalid project revision" }]);
    });
  }
});

describe("templates", () => {
  test("a project template lives with its session and loads like a saved template", async () => {
    const settings = { _lumina_template_slicer: SUPPORTED_SLICERS[0]!.id, layer_height: "0.12" };
    const restored = await call("POST", "/api/projects/templates", [
      ["template", file(new TextEncoder().encode(JSON.stringify(settings)), "t.json")],
    ]);
    expect(restored.status).toBe(200);
    const { template_id: templateId, session_id: sessionId } = json(restored);
    expect(templateId).toMatch(/^project:[0-9a-f]{32}$/);
    // The engine receives the decoded path.
    const captured = await call("GET", `/api/projects/templates/${templateId}`);
    expect([captured.status, json(captured)]).toEqual([200, settings]);
    await sessionStore.close(sessionId);
    const gone = await call("GET", `/api/projects/templates/${templateId}`);
    expect([gone.status, json(gone)]).toEqual([404, { detail: "The project's custom 3MF template is unavailable" }]);
  });

  for (const [name, text] of [
    ["unknown slicer", '{"_lumina_template_slicer": "nope"}'],
    ["not an object", "[1]"],
    ["unhashable slicer", '{"_lumina_template_slicer": []}'],
    ["NaN", `{"_lumina_template_slicer": "${SUPPORTED_SLICERS[0]!.id}", "x": NaN}`],
    ["not JSON", "{"],
  ]) {
    test(`invalid template: ${name}`, async () => {
      const response = await call("POST", "/api/projects/templates", [["template", file(new TextEncoder().encode(text!), "t.json")]]);
      expect([response.status, json(response)]).toEqual([422, { detail: "Invalid project 3MF template" }]);
    });
  }
});

describe("lut-context", () => {
  test("project LUTs are restored into a private session and resolved by name", async () => {
    const source = await writeFile(bytes("lut/classic_32.npy"), ".npy");
    const packed = await packLutSource(source);
    // The LUT router reaches the same function through its port.
    expect(new ZipReader(await projectDependencies().packLutSource(source)).names).toEqual(new ZipReader(packed).names);
    const response = await call("POST", "/api/projects/lut-context", [
      ["names", JSON.stringify(["Project LUT"])], ["files", file(packed, "source.lut.zip")],
    ]);
    expect(response.status).toBe(200);
    const { session_id: sessionId } = json(response);
    const path = await resolveProjectLut("Project LUT", sessionId);
    const expected = await LUTManager.loadLutWithMetadata(source);
    const actual = await LUTManager.loadLutWithMetadata(path!);
    expect(actual.rgb).toEqual(expected.rgb);
    expect(actual.stacks).not.toBeNull();
    await sessionStore.close(sessionId);
    expect(await fileExists(path!)).toBe(false);
  });

  for (const [name, names, count] of [
    ["count mismatch", '["a", "b"]', 1],
    ["duplicate", '["a", "a"]', 2],
    ["empty name", '[""]', 1],
    ["not a list", '{"a": 1}', 1],
    ["not JSON", "[", 1],
  ] as const) {
    test(`invalid names: ${name}`, async () => {
      const entries: FormEntry[] = [["names", names]];
      for (let index = 0; index < count; index++) entries.push(["files", file(bytes("lut/unpack_ok_merged.zip"), "x.zip")]);
      const response = await call("POST", "/api/projects/lut-context", entries);
      expect([response.status, json(response)]).toEqual([422, { detail: "Invalid project LUT resources" }]);
    });
  }

  test("an unsafe LUT source is rejected", async () => {
    const response = await call("POST", "/api/projects/lut-context", [
      ["names", '["a"]'], ["files", file(bytes("lut/unpack_path_dd_escape.zip"), "x.zip")],
    ]);
    expect([response.status, json(response)]).toEqual([422, { detail: "Invalid project LUT resources" }]);
  });
});

describe("workflows", () => {
  test("a checkpoint round trip keeps its files, and downloads outlive the session", async () => {
    const opened = await call("POST", "/api/projects/workflows/single-stage", [
      ["checkpoint", file(bytes("workflow/packed_single_stage.zip"), "checkpoint.zip")],
    ]);
    expect(opened.status).toBe(200);
    const { session_id: sessionId, urls } = json(opened);
    expect(Object.keys(urls).sort()).toEqual(["single_stage_stage_json_path", "stage_a_params_path"]);
    const state = sessionStore.get(sessionId)!;
    const stage = await readFileBytes(state.single_stage_stage_json_path);
    const saved = await call("GET", `/api/projects/workflows/single-stage/${sessionId}`);
    expect(saved.status).toBe(200);
    expect(saved.headers.get("content-type")).toContain("application/zip");
    const archive = new ZipReader(await body(saved));
    expect(archive.read("single_stage_stage_json_path.json")).toEqual(stage);
    const fileId = urls.stage_a_params_path.slice("/api/files/".length);
    await sessionStore.close(sessionId);
    expect(await fileExists(state.single_stage_stage_json_path)).toBe(false);
    const download = await fileRegistry.resolve(fileId);
    expect(download?.filename).toBe("stage_a_params_path.json");
    expect(await readFileBytes(download!.path)).toEqual(new ZipReader(bytes("workflow/packed_single_stage.zip")).read("stage_a_params_path.json"));
  });

  test("expired and invalid checkpoints", async () => {
    const expired = await call("GET", "/api/projects/workflows/extractor/missing");
    expect([expired.status, json(expired)]).toEqual([404, { detail: "Workflow session has expired" }]);
    const sessionId = sessionStore.create();
    const unsupported = await call("GET", `/api/projects/workflows/calibration/${sessionId}`);
    expect([unsupported.status, json(unsupported)]).toEqual([422, { detail: "Could not capture this workflow checkpoint" }]);
    await sessionStore.close(sessionId);
    for (const name of ["unexpected_member", "bad_filename", "not_zip", "file_missing"]) {
      const response = await call("POST", "/api/projects/workflows/extractor", [
        ["checkpoint", file(bytes(`workflow/unpack_${name}.zip`), "c.zip")],
      ]);
      expect([name, response.status, json(response)]).toEqual([name, 422, { detail: "Invalid workflow checkpoint" }]);
    }
  });
});

describe("project materials", () => {
  for (const directoryName of ["Brand/cyan", "_sync/curation-backups/source-materials/cyan", "Brand/_sync/source-materials/cyan"]) {
    test(`materials use a session directory and go with the session: ${directoryName}`, async () => {
      const library = "source-library";
      await changeUserFiles(async (files) => {
        await files.write(`${library}/${directoryName}/material.json`, JSON.stringify({
          brand: "Brand", material_name: "Cyan", material_summary: { estimated_rgb: [20, 120, 220] },
          stage_a_params_file: "stage_A_parameters.json",
        }));
        await files.write(`${library}/${directoryName}/stage_A_parameters.json`, JSON.stringify({ parameters: {
          channels: [{ color_name: "Cyan", E: [0.1, 0.2, 0.3], k: [1.0, 1.1, 1.2] }],
          substrates: [{ substrate_id: "white", C0: [1.0, 1.0, 1.0] }],
        } }));
      });
      const exported = await exportSavedStageAMaterialArchives({ directoryNames: [directoryName], materialsDir: library });
      const data = await readFileBytes(exported.archive_path);
      await changeUserFiles((files) => files.removeDirectory(library));
      const resources = await stageProjectResources(null, file(data, "materials.zip"), [directoryName]);
      expect(resources).not.toBeNull();
      const actual = await loadMaterials([directoryName], { materialsDir: resources!.materials_dir });
      expect(actual[0]!.name).toBe("Cyan");
      expect(Array.from(actual[0]!.E)).toEqual([0.1, 0.2, 0.3]);
      const sessionId = sessionStore.create();
      for (const path of resources!.root) sessionStore.registerTempFile(sessionId, path);
      await sessionStore.close(sessionId);
      for (const path of resources!.root) expect(await fileExists(path)).toBe(false);
      expect(await cleanupProjectMaterials()).toBe(1);
      expect(await listUserFiles("project_resources")).toEqual([]);
      expect(await listUserFiles(library)).toEqual([]);
    });
  }

  test("an invalid material archive is a client error and leaves nothing behind", async () => {
    await expect(stageProjectResources(null, file(new TextEncoder().encode("not a zip"), "m.zip"), ["x"]))
      .rejects.toMatchObject({ status_code: 422 });
    expect(await listUserFiles("project_resources")).toEqual([]);
  });
});

describe("colorchecker", () => {
  test("a calibrated PNG is stored privately and read back", async () => {
    const stored = await call("POST", "/api/projects/colorchecker", [["image", file(PNG, "calibrated.png")]]);
    expect(stored.status).toBe(200);
    const { file_id: fileId } = json(stored);
    expect((await fileRegistry.getEntry(fileId))).toMatchObject({ is_public: false, purpose: "colorchecker_full" });
    const read = await call("GET", `/api/projects/colorchecker/${fileId}`);
    expect(read.status).toBe(200);
    expect(await body(read)).toEqual(PNG);
  });

  test("other images and unknown ids", async () => {
    const other = await call("POST", "/api/projects/colorchecker", [["image", file(new TextEncoder().encode("GIF89a not really"), "x.png")]]);
    expect([other.status, json(other)]).toEqual([422, { detail: "Invalid calibrated image" }]);
    // A bad chunk checksum: Pillow's verify() raises SyntaxError, which the original does not catch (500).
    const corrupt = PNG.slice();
    corrupt[corrupt.length - 5] ^= 0xff;
    const broken = await call("POST", "/api/projects/colorchecker", [["image", file(corrupt, "x.png")]]);
    expect(broken.status).toBe(500);
    const missing = await call("GET", "/api/projects/colorchecker/unknown");
    expect([missing.status, json(missing)]).toEqual([404, { detail: "ColorChecker calibrated image not found or expired" }]);
  });
});
