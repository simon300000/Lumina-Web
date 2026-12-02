// SPDX-License-Identifier: AGPL-3.0-only
// Makes tests/fixtures/registry_projects/web_saved/*.lum with the Web code, for tools/oracle/gen_registry_projects_web.py
// (the original opens them) and registry_projects_web_saved.test.ts.
//
// Each case follows the path a value takes in the product: the original saved a workflow checkpoint (its
// checkpoint.json written by json.dumps, so a float is "1.0"); the Web opened it (unpackWorkflowSession, plain
// numbers in the session) and saved again (packWorkflowSession, buildProjectBytes). The checkpoint the original
// would have written is made here from inputs.json with the same JSON text rules (pyJsonDumps keeps 1.0).
//
// `LUMINA_WRITE_WEB_SAVED=1 pnpm vitest run test/registry_projects_web_saved_gen` writes the files. Without it the
// test checks that the Web still writes the committed packages: the same members with the same bytes, except the
// ZIP timestamps (zipfile stores the current time), so the resource ZIPs are compared by their members.
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "vitest";
import { packWorkflowSession, unpackWorkflowSession } from "../src/api/project_workflows";
import { buildProjectBytes } from "../src/core/projects/container";
import { packLutSource } from "../src/core/projects/dependencies";
import { AssetBlob, ProjectSnapshot, WorkflowDocument, projectJsonLoads } from "../src/core/projects/schema";
import { TempDirectory } from "../src/core/projects/temp_directory";
import { writeFile } from "../src/engine/storage";
import { PyFloat, pyJsonDumps } from "../src/lib/python_json";
import { ZipReader, writeZip } from "../src/lib/zip";

const DIR = new URL("../../tests/fixtures/registry_projects/web_saved/", import.meta.url);
const inputs = projectJsonLoads(readFileSync(new URL("inputs.json", DIR), "utf8")) as Map<string, any>;
const sources = inputs.get("files") as Map<string, string>;
const encode = (text: string) => new TextEncoder().encode(text);

/** A JSON value as the page's JSON.stringify would hold it: plain numbers, dicts as Maps. */
function plainNumbers(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (Array.isArray(value)) return value.map(plainNumbers);
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, plainNumbers(item)]));
  return value;
}

/** The checkpoint ZIP the original wrote for these fields (pack_workflow_session). */
function originalCheckpoint(kind: string, item: Map<string, any>): Uint8Array {
  const entries: { name: string; data: Uint8Array }[] = [];
  const files = new Map<string, string>();
  for (const [key, source] of item.get("files") as Map<string, string>) {
    entries.push({ name: `${key}.json`, data: encode(sources.get(source)!) });
    files.set(key, `${key}.json`);
  }
  for (const [name, source] of item.get("pages") as [string, string][]) {
    entries.push({ name: `pages/${name}`, data: encode(sources.get(source)!) });
  }
  const header = new Map<string, unknown>([["version", 1], ["kind", kind], ["fields", item.get("fields")], ["files", files]]);
  entries.push({ name: "checkpoint.json", data: encode(pyJsonDumps(header, { allowNan: false })) });
  return writeZip(entries);
}

async function webSaved(item: Map<string, any>): Promise<Uint8Array> {
  const name = item.get("name") as string;
  const kind = item.get("kind") as string;
  const session = await unpackWorkflowSession(kind, originalCheckpoint(kind, item), TempDirectory.create("web_saved"));
  const assets: AssetBlob[] = [new AssetBlob({
    asset_id: `${kind}.0`, data: await packWorkflowSession(kind, session), media_type: "application/zip",
    filename: "checkpoint.zip", role: "resource",
  })];
  for (const source of (item.get("luts") as Map<string, string>).values()) {
    const path = await writeFile(encode(sources.get(source)!), ".json");
    assets.push(new AssetBlob({
      asset_id: `${kind}.${assets.length}`, data: await packLutSource(path), media_type: "application/zip",
      filename: "source.lut.zip", role: "resource",
    }));
  }
  const document = new WorkflowDocument({
    document_id: `${kind}.main`, kind, schema_version: 2, payload: plainNumbers(item.get("document")),
    resource_refs: assets.map((asset) => asset.asset_id), required_capabilities: [`workflow.${kind}-v2`],
  });
  const snapshot = new ProjectSnapshot({
    project_id: `web-saved-${name}`, revision_id: `web-saved-${name}-r2`, name: `Web saved ${name}`,
    workflow_kinds: [kind], entry_document_id: document.document_id, documents: [document],
    assets: new Map(assets.map((asset) => [asset.asset_id, asset])),
    created_at: "2026-12-02T00:00:00+00:00", modified_at: "2026-12-02T00:00:01+00:00",
  });
  return buildProjectBytes(snapshot);
}

const MACHINE_PATHS = ["/Users/", "/private/", "/var/folders/"];
const latin1 = (data: Uint8Array) => Buffer.from(data).toString("latin1");

/**
 * Members by name. The resources are ZIPs (checkpoint and LUT source) that store the time they were written, so
 * their members are listed instead (by asset id), and their SHA-256 and member path are masked in the manifest.
 */
function contents(data: Uint8Array): Record<string, string> {
  const archive = new ZipReader(data);
  const manifest = JSON.parse(new TextDecoder().decode(archive.read("manifest.json")));
  const out: Record<string, string> = {};
  for (const descriptor of manifest.resources as { assetId: string; path: string; sha256: string }[]) {
    const inner = new ZipReader(archive.read(descriptor.path));
    for (const member of inner.entries) {
      out[`${descriptor.assetId}/${member.name}`] = Buffer.from(inner.read(member)).toString("base64");
    }
    descriptor.sha256 = descriptor.path = "<zip>";
  }
  const zips = new Set(JSON.parse(new TextDecoder().decode(archive.read("manifest.json"))).resources
    .map((descriptor: { path: string }) => descriptor.path));
  for (const entry of archive.entries) {
    if (zips.has(entry.name)) continue;
    out[entry.name] = entry.name === "manifest.json" ? JSON.stringify(manifest) : Buffer.from(archive.read(entry)).toString("base64");
  }
  return out;
}

for (const item of inputs.get("cases") as Map<string, any>[]) {
  const name = item.get("name") as string;
  test(`web_saved/${name}.lum`, async () => {
    const data = await webSaved(item);
    const made = contents(data);
    // Checked on the uncompressed members, inner ZIPs included.
    const text = Object.values(made).map((value) => latin1(Buffer.from(value, "base64")) + value).join("\n");
    for (const marker of MACHINE_PATHS) expect(text).not.toContain(marker);
    const target = new URL(`${name}.lum`, DIR);
    if (process.env.LUMINA_WRITE_WEB_SAVED === "1") writeFileSync(target, data);
    expect(made).toEqual(contents(new Uint8Array(readFileSync(target))));
  });
}
