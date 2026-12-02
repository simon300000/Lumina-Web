// SPDX-License-Identifier: AGPL-3.0-only
// The original opening `.lum` packages saved by the Web, where a float such as 1.0 restored from a checkpoint is
// written again as 1 (session values are plain numbers). References: tools/oracle/gen_registry_projects_web.py →
// tests/fixtures/registry_projects/web_saved/oracle.json; packages: registry_projects_web_saved_gen.test.ts.
//
// Pass criteria, fixed before the Web results below were seen:
// - read_project() of the Web packages succeeds in the original, and readProject() in the Web gives the same
//   identities, documents (payload values) and assets (SHA-256, sizes, types, roles); every resource's SHA-256
//   is that of its member (the only hashes a package is checked against), documents and manifest are canonical.
// - The checkpoint the Web wrote, restored by the original, equals the one the original would have written
//   (inputs packed, restored, packed again, restored) under Python ==, with the same files; the only differences
//   are int instead of float, at exactly the inputs' integral floats (1.0, 0.0, 90.0). Extractor LUT metadata keeps
//   its floats (LUTMetadata holds PyFloat), so it has no difference at all.
// - Everything that uses the restored values gives the same result (listed in USES below): the material the
//   save-material route writes (values ==, every differing type only in copied summaries) and the material the
//   converter loads from it (E, k, C0, sRGB: same dtype and values); install-lut's bytes (they name the installed
//   file and de-duplicate it); the LUT source.
// - The Web reading the same packages restores the same values (paths below the restore root) and file bytes,
//   with LUT metadata of the same Python types.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Sha256 } from "../src/api/feedback_sha256";
import { unpackWorkflowSession } from "../src/api/project_workflows";
import { LUTMetadata } from "../src/config/lut_metadata";
import { canonicalJsonBytes, readProject } from "../src/core/projects/container";
import { unpackLutSource } from "../src/core/projects/dependencies";
import { projectJsonLoads } from "../src/core/projects/schema";
import { TempDirectory } from "../src/core/projects/temp_directory";
import { readFileBytes } from "../src/engine/storage";
import type { NpyArray } from "../src/lib/npy";
import { PyFloat } from "../src/lib/python_json";
import { ZipReader } from "../src/lib/zip";
import { LUTManager } from "../src/utils/lut_manager";

const DIR = new URL("../../tests/fixtures/registry_projects/web_saved/", import.meta.url);
const oracle = JSON.parse(readFileSync(new URL("oracle.json", DIR), "utf8"));
const inputs = projectJsonLoads(readFileSync(new URL("inputs.json", DIR), "utf8")) as Map<string, any>;
const inputCases = new Map((inputs.get("cases") as Map<string, any>[]).map((item) => [item.get("name") as string, item]));
const sha = (data: Uint8Array) => new Sha256().update(data).hexdigest();

/**
 * Every session field of a checkpoint whose numbers can be int instead of float after a Web save, and what uses
 * it once the original (or the Web) restores the checkpoint. Read in upstream ec3df716 and checked by oracle.json.
 */
const USES: Record<string, string> = {
  "/gradient_card_stage_a_params":
    "POST save-gradient-card-material: E, k and the white/black C0 are read with float() and rounded " +
    "(_extract_stage_a_vectors, _build_verification_run, _aggregate_stage_a_runs); the rest (meta, " +
    "layer_height_mm) is copied (_json_clone) into stage_A_parameters.json.",
  "/gradient_card_fit_summary":
    "save-gradient-card-material: mean/max ΔE, rmse and channel_rmse are read with float() for the aggregate; " +
    "the summary is copied into material.json (fit_summary, verification_runs[].fit_summary).",
  "/gradient_card_material_summary":
    "save-gradient-card-material: fit_samples are read with float() (_normalize_fit_samples_payload) and refitted; " +
    "estimated_rgb with int(); the summary is copied into verification_runs[].material_summary.",
  "/gradient_card_source_summary":
    "save-gradient-card-material: image_source is read as text; the summary is copied into material.json " +
    "(source, verification_runs[].source).",
  "/stage_a_fit_summary": "Not read after a restore (only stored, and saved again with the project).",
  "/single_stage_dataset_summary": "Not read after a restore (only stored, and saved again with the project).",
};
/** Where the original's material files hold copies of those summaries (the only places their types show). */
const MATERIAL_COPIES = [
  /^\/fit_summary\/orientation_ranking\//, /^\/source\//,
  /^\/verification_runs\/\d+\/(fit_summary|material_summary|source)\//,
];
const STAGE_A_COPIES = [/^\/meta\//];

/** A JSON value as plain JS (Maps as objects, PyFloat as numbers), as JSON.parse reads the reference. */
function toJson(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, toJson(item)]));
  if (Array.isArray(value)) return value.map(toJson);
  return value;
}

/** Python type of every number, by path, as types_of() in the generator (bools left out). */
function typesOf(value: unknown, path = "", out: Record<string, string> = {}): Record<string, string> {
  if (value instanceof PyFloat) out[path] = "float";
  else if (typeof value === "number") out[path] = Number.isInteger(value) ? "int" : "float";
  else if (typeof value === "bigint") out[path] = "int";
  else if (value instanceof Map) for (const [key, item] of value) typesOf(item, `${path}/${key}`, out);
  else if (Array.isArray(value)) value.forEach((item, index) => typesOf(item, `${path}/${index}`, out));
  return out;
}

/** Paths of the integral floats (PyFloat) in an input value: the places a Web save writes an int. */
function integralFloats(value: unknown, path = ""): string[] {
  if (value instanceof PyFloat) return [path];
  if (value instanceof Map) return [...value].flatMap(([key, item]) => integralFloats(item, `${path}/${key}`));
  if (Array.isArray(value)) return value.flatMap((item, index) => integralFloats(item, `${path}/${index}`));
  return [];
}

interface Diff { path: string; original: string; web: string; value: unknown }
const sorted = (paths: string[]) => [...paths].sort();

function expectOnlyIntForFloat(compare: { types: Diff[]; values: unknown[] }) {
  expect(compare.values).toEqual([]);
  for (const diff of compare.types) expect([diff.path, diff.original, diff.web]).toEqual([diff.path, "float", "int"]);
}

function flat(value: unknown): number[] {
  return Array.isArray(value) ? value.flatMap(flat) : [value as number];
}

function arrayRecord(array: NpyArray) {
  return { dtype: array.dtype, values: Array.from(array.data as ArrayLike<number | bigint>, Number) };
}

for (const reference of oracle.cases) {
  const name = reference.name as string;
  const kind = reference.kind as string;
  const item = inputCases.get(name)!;
  const data = new Uint8Array(readFileSync(new URL(`${name}.lum`, DIR)));

  describe(`web_saved/${name}.lum`, () => {
    test("is the package the original read", () => {
      expect(sha(data)).toBe(reference.lum_sha256);
    });

    test("the original reads it; the Web reads the same project", async () => {
      const read = reference.read;
      expect(read.manifest_canonical).toBe(true);
      const snapshot = await readProject(data);
      expect({
        project_id: snapshot.project_id, revision_id: snapshot.revision_id, name: snapshot.name,
        workflow_kinds: snapshot.workflow_kinds, entry_document_id: snapshot.entry_document_id,
        created_at: snapshot.created_at, modified_at: snapshot.modified_at,
        required_capabilities: snapshot.required_capabilities,
      }).toEqual({
        project_id: read.project_id, revision_id: read.revision_id, name: read.name,
        workflow_kinds: read.workflow_kinds, entry_document_id: read.entry_document_id,
        created_at: read.created_at, modified_at: read.modified_at, required_capabilities: read.required_capabilities,
      });
      const archive = new ZipReader(data);
      expect(snapshot.documents.length).toBe(read.documents.length);
      snapshot.documents.forEach((document, index) => {
        const expected = read.documents[index];
        expect(expected.canonical_same_as_member).toBe(true);
        expect({
          document_id: document.document_id, kind: document.kind, schema_version: document.schema_version,
          payload: toJson(document.payload), payload_types: typesOf(document.payload),
          resource_refs: document.resource_refs, required_capabilities: document.required_capabilities,
        }).toEqual({
          document_id: expected.document_id, kind: expected.kind, schema_version: expected.schema_version,
          payload: expected.payload, payload_types: expected.payload_types,
          resource_refs: expected.resource_refs, required_capabilities: expected.required_capabilities,
        });
        const member = archive.read(`documents/${document.document_id}.json`);
        expect(sha(member)).toBe(expected.member_sha256);
        expect(canonicalJsonBytes(document.toDict())).toEqual(member);
        // The page writes documents with JSON.stringify (1.0 is 1) in the original as well; read_project checks
        // no document hash. A payload kept with floats would be another text, at the inputs' integral floats only.
        expectOnlyIntForFloat(expected.float_payload_compare);
        expect(sorted(expected.float_payload_compare.types.map((diff: Diff) => diff.path)))
          .toEqual(sorted(integralFloats(item.get("document"))));
        expect(expected.float_payload_sha256).not.toBe(expected.member_sha256);
      });
      expect([...snapshot.assets.values()].map((asset) => ({
        asset_id: asset.asset_id, sha256: asset.sha256, byte_size: asset.data.length, media_type: asset.media_type,
        filename: asset.filename, role: asset.role, member_sha256: sha(asset.data),
      }))).toEqual(read.assets);
      for (const asset of read.assets) expect(asset.member_sha256).toBe(asset.sha256);
    });

    test("the checkpoint differs from the original's only by int for float, where the inputs have 1.0", () => {
      const checkpoint = reference.checkpoint;
      expect(checkpoint.same_members).toBe(true);
      expect(checkpoint.same_file_bytes).toBe(true);
      const expected = integralFloats(item.get("fields"), "/fields").filter((path) => !path.startsWith("/fields/lut_metadata/"));
      expectOnlyIntForFloat(checkpoint.compare);
      expect(sorted(checkpoint.compare.types.map((diff: Diff) => diff.path))).toEqual(sorted(expected));
      const session = reference.session;
      expectOnlyIntForFloat(session.compare);
      expect(session.same_files).toBe(true);
      expect(sorted(session.compare.types.map((diff: Diff) => diff.path)))
        .toEqual(sorted(expected.map((path) => path.slice("/fields".length))));
      if (kind === "extractor") expect(session.compare.types).toEqual([]);
      for (const diff of session.compare.types as Diff[]) {
        expect(Object.keys(USES).some((field) => diff.path.startsWith(`${field}/`)), diff.path).toBe(true);
      }
    });

    if (kind === "single-stage") {
      test("save-gradient-card-material and the converter's material load give the same result", () => {
        const saved = reference.downstream.save_material;
        for (const [compare, copies] of [
          [saved.first_material_json_compare, MATERIAL_COPIES], [saved.material_json_compare, MATERIAL_COPIES],
          [saved.stage_a_parameters_compare, STAGE_A_COPIES],
        ] as const) {
          expectOnlyIntForFloat(compare);
          expect(compare.types.length).toBeGreaterThan(0);
          for (const diff of compare.types as Diff[]) {
            expect(copies.some((pattern) => pattern.test(diff.path)), diff.path).toBe(true);
          }
        }
        // The files' text differs (it already differs between any two saves: times and a random profile id).
        expect(saved.material_json_same_text).toBe(false);
        expect(saved.stage_a_parameters_json_same_text).toBe(false);
        expect(saved.response_compare).toEqual({ types: [], values: [] });
        expect(saved.loaded_same).toBe(true);
        for (const loaded of saved.web.loaded) {
          expect([loaded.E.dtype, loaded.k.dtype, loaded.C0_white.dtype, loaded.estimated_rgb.dtype])
            .toEqual(["float64", "float64", "float64", "uint8"]);
        }
      });
    }

    if (kind === "extractor") {
      test("install-lut writes the same bytes; LUT metadata and the LUT source are unchanged", () => {
        const downstream = reference.downstream;
        expect(downstream.install_lut.same_bytes).toBe(true);
        expect(downstream.lut_metadata_compare).toEqual({ types: [], values: [] });
        for (const lut of downstream.lut_sources) {
          expect(lut.same).toBe(true);
          expect(lut.compare).toEqual({ types: [], values: [] });
        }
      });
    }

    test("the Web restores the same values and files", async () => {
      const snapshot = await readProject(data);
      const root = TempDirectory.create("web_saved_test");
      const state = await unpackWorkflowSession(kind, snapshot.assets.get(`${kind}.0`)!.data, root);
      const relative = (value: unknown) => {
        const name = typeof value === "string" ? root.relativeName(value) : null;
        return name === null ? toJson(value) : `<root>/${name.replace(/\/$/, "")}`;
      };
      const plainState: Record<string, unknown> = {};
      const metadataTypes: Record<string, string> = {};
      for (const [key, value] of Object.entries(state)) {
        if (value instanceof LUTMetadata) {
          plainState[key] = { lut_metadata: toJson(value.toDict()) };
          Object.assign(metadataTypes, typesOf(value.toDict(), `/${key}/lut_metadata`));
        } else {
          plainState[key] = relative(value);
        }
      }
      expect(plainState).toEqual(reference.session.web);
      const webTypes = Object.fromEntries(Object.entries(reference.session.web_types as Record<string, string>)
        .filter(([path]) => path.startsWith("/lut_metadata/")));
      expect(metadataTypes).toEqual(webTypes);
      const files: Record<string, string> = {};
      for (const key of Object.keys(reference.session.web_files)) {
        const path = key.startsWith("pages/")
          ? root.subdirectory("pages").path(key.slice("pages/".length))
          : state[key] as string;
        files[key] = sha(await readFileBytes(path));
      }
      expect(files).toEqual(reference.session.web_files);

      for (const lut of reference.downstream.lut_sources ?? []) {
        const path = await unpackLutSource(snapshot.assets.get(lut.asset_id)!.data, TempDirectory.create("web_saved_lut"));
        const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(path);
        expect(arrayRecord(rgb)).toEqual({ dtype: lut.web.rgb.dtype, values: flat(lut.web.rgb.values) });
        expect(stacks === null ? null : arrayRecord(stacks))
          .toEqual(lut.web.stacks === null ? null : { dtype: lut.web.stacks.dtype, values: flat(lut.web.stacks.values) });
        expect(toJson(metadata.toDict())).toEqual(lut.web.metadata);
        expect(typesOf(metadata.toDict())).toEqual(lut.metadata_types);
      }
    });
  });
}
