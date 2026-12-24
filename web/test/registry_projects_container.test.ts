// SPDX-License-Identifier: AGPL-3.0-only
// core/projects/{container,schema,migrations}.py @ ec3df716 against references made by the original
// (tools/oracle/gen_registry_projects.py → tests/fixtures/registry_projects).
//
// Pass criteria, fixed before the Web results were seen:
// - read_project(): the same outcome for every package. Accepted packages: the canonical manifest, project and
//   document JSON texts are identical byte for byte, the assets (id, SHA-256, media type, filename, role) and the
//   thumbnail SHA-256 are identical, and build_project_bytes() of the result writes the same members in the same
//   order with the same method, identical JSON texts and identical data (SHA-256). Rejected packages: the same error
//   class (Python name), the same text and the same class of the chained cause (`raise … from exc`).
// - build_project_bytes()/validate() and AssetBlob: the same members or the same error class and text.
// - canonical_json_bytes(): identical bytes, or the same error class, text and cause class.
// - migrate_legacy_recipe(): identical canonical manifest (without the random identities and times), project,
//   documents and assets, or the same error class, text and cause class.
// ZIP bytes are not compared (zipfile stores the current time); limits are never relaxed.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { PyFloat, pyJsonLoads } from "../src/lib/python_json";
import { ZipReader, writeZip } from "../src/lib/zip";
import { Sha256 } from "../src/api/feedback_sha256";
import {
  ProjectLimits, buildProjectBytes, canonicalJsonBytes, readProject,
} from "../src/core/projects/container";
import { unpackLutSource } from "../src/core/projects/dependencies";
import { TempDirectory } from "../src/core/projects/temp_directory";
import { migrateLegacyRecipe } from "../src/core/projects/migrations";
import { AssetBlob, ProjectSnapshot, WorkflowDocument, projectJsonLoads } from "../src/core/projects/schema";

const ROOT = new URL("../../tests/fixtures/registry_projects/", import.meta.url);
/** Fixtures are read with Python's json semantics, so 1.0 stays a float (PyFloat). */
const fixture = (name: string): any => pyJsonLoads(readFileSync(new URL(name, ROOT), "utf8"));
/** A fixture value with dicts as Maps, as json.loads gives them to the original. */
const pythonValue = (value: unknown): any => {
  if (Array.isArray(value)) return value.map(pythonValue);
  if (value !== null && typeof value === "object" && !(value instanceof PyFloat)) {
    return new Map(Object.entries(value).map(([key, item]) => [key, pythonValue(item)]));
  }
  return value;
};
const bytes = (name: string) => new Uint8Array(readFileSync(new URL(name, ROOT)));
const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const sha256 = (data: Uint8Array) => new Sha256().update(data).hexdigest();

function errorOf(error: unknown) {
  if (!(error instanceof Error)) throw error;
  const cause = (error as Error & { cause?: unknown }).cause;
  return { error: error.name, message: error.message, cause: cause instanceof Error ? cause.name : null };
}

function members(data: Uint8Array) {
  const archive = new ZipReader(data);
  return archive.entries.map((entry) => {
    const content = archive.read(entry);
    return entry.name.endsWith(".json")
      ? { name: entry.name, compress_type: entry.method, text: text(content) }
      : { name: entry.name, compress_type: entry.method, sha256: sha256(content), size: content.length };
  });
}

function summary(snapshot: ProjectSnapshot) {
  return {
    manifest: text(canonicalJsonBytes(snapshot.manifestDict())),
    project: text(canonicalJsonBytes(snapshot.projectDict())),
    documents: snapshot.documents.map((document) => text(canonicalJsonBytes(document.toDict()))),
    assets: [...snapshot.assets.values()].map((asset) => ({
      asset_id: asset.asset_id, sha256: asset.sha256, media_type: asset.media_type, filename: asset.filename,
      role: asset.role,
    })),
    thumbnail: snapshot.thumbnail === null ? null : snapshot.thumbnail.sha256,
    rebuilt: { members: members(buildProjectBytes(snapshot)) },
  };
}

describe("read_project", () => {
  for (const item of fixture("container.json")) {
    test(item.name, async () => {
      const limits = item.limits ? new ProjectLimits(item.limits) : null;
      let actual: unknown;
      try {
        actual = { ok: summary(await readProject(bytes(item.file), { limits })) };
      } catch (error) {
        actual = errorOf(error);
      }
      const expected = item.ok ? { ok: item.ok } : { error: item.error, message: item.message, cause: item.cause };
      expect(actual).toEqual(expected);
    });
  }
});

function blob(spec: any): AssetBlob {
  return new AssetBlob({
    asset_id: spec.asset_id, data: fromBase64(spec.data), media_type: spec.media_type,
    filename: spec.filename ?? null, role: spec.role ?? "asset",
  });
}

function snapshotFromSpec(spec: any): ProjectSnapshot {
  const documents = spec.documents.map((d: any) => new WorkflowDocument({
    document_id: d.document_id, kind: d.kind, schema_version: d.schema_version, payload: pythonValue(d.payload),
    input_revision_ids: d.input_revision_ids ?? [], resource_refs: d.resource_refs ?? [],
    required_capabilities: d.required_capabilities ?? [],
  }));
  const assets = new Map<string, AssetBlob>();
  for (const item of spec.assets ?? []) assets.set(item.key ?? item.asset_id, blob(item));
  return new ProjectSnapshot({
    project_id: spec.project_id ?? "p1", revision_id: spec.revision_id ?? "r1", name: spec.name ?? "N",
    workflow_kinds: spec.workflow_kinds ?? ["converter"],
    entry_document_id: spec.entry_document_id ?? (spec.documents.length ? spec.documents[0].document_id : ""),
    documents, assets, thumbnail: spec.thumbnail ? blob(spec.thumbnail) : null, created_at: "c", modified_at: "m",
    source_project_id: spec.source_project_id ?? null, source_revision_id: spec.source_revision_id ?? null,
    required_capabilities: spec.required_capabilities ?? [], degraded_fields: spec.degraded_fields ?? [],
    warnings: spec.warnings ?? [],
  });
}

describe("build_project_bytes", () => {
  const { snapshots, blobs } = fixture("build.json");
  for (const item of snapshots) {
    test(item.name, () => {
      let actual: unknown;
      try {
        actual = { members: members(buildProjectBytes(snapshotFromSpec(item.spec))) };
      } catch (error) {
        actual = errorOf(error);
      }
      expect(actual).toEqual(item.members ? { members: item.members } : { error: item.error, message: item.message, cause: item.cause });
    });
  }
  for (const item of blobs) {
    test(`AssetBlob ${item.name}`, () => {
      let actual: unknown;
      try {
        actual = { sha256: blob(item.spec).sha256 };
      } catch (error) {
        actual = errorOf(error);
      }
      expect(actual).toEqual(item.sha256 ? { sha256: item.sha256 } : { error: item.error, message: item.message, cause: item.cause });
    });
  }
});

describe("canonical_json_bytes", () => {
  for (const item of fixture("canonical.json")) {
    test(item.input, () => {
      let actual: unknown;
      try {
        actual = { output: Buffer.from(canonicalJsonBytes(projectJsonLoads(item.input))).toString("base64") };
      } catch (error) {
        actual = errorOf(error);
      }
      expect(actual).toEqual(item.output ? { output: item.output } : { error: item.error, message: item.message, cause: item.cause });
    });
  }
});

describe("migrate_legacy_recipe", () => {
  for (const [index, item] of fixture("migrations.json").entries()) {
    test(`case ${index}`, () => {
      let actual: unknown;
      try {
        const snapshot = migrateLegacyRecipe(pythonValue(item.input));
        snapshot.validate();
        const manifest = snapshot.manifestDict();
        for (const key of ["projectId", "revisionId", "createdAt", "modifiedAt"]) manifest.delete(key);
        const project = snapshot.projectDict();
        project.delete("projectId");
        project.delete("revisionId");
        actual = {
          manifest: text(canonicalJsonBytes(manifest)),
          project: text(canonicalJsonBytes(project)),
          documents: snapshot.documents.map((d) => text(canonicalJsonBytes(d.toDict()))),
          assets: [...snapshot.assets.values()].map((a) => ({
            asset_id: a.asset_id, data: Buffer.from(a.data).toString("base64"), media_type: a.media_type,
            filename: a.filename, role: a.role,
          })),
        };
      } catch (error) {
        actual = errorOf(error);
      }
      const { input: _input, ...expected } = item;
      expect(actual).toEqual(item.error ? { error: item.error, message: item.message, cause: item.cause } : expected);
    });
  }

  test("new identities and times", () => {
    const snapshot = migrateLegacyRecipe(pythonValue({ format: "lumina-recipe" }));
    expect(snapshot.project_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(snapshot.revision_id).not.toBe(snapshot.project_id);
    expect(snapshot.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });
});

test("a package that declares few entries but contains many is refused before they are read", async () => {
  const data = writeZip(Array.from({ length: 5000 }, (_, i) => ({ name: `a${i}`, data: new Uint8Array(0) })));
  const end = new DataView(data.buffer, data.byteOffset + data.length - 22);
  end.setUint16(8, 1, true);
  end.setUint16(10, 1, true);
  await expect(readProject(data)).rejects.toThrow("project ZIP has too many entries");
  await expect(unpackLutSource(data, TempDirectory.create("many_entries"))).rejects.toThrow("Invalid LUT resource entries");
});
