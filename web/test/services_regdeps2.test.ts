// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The material, LUT-sync and public-catalog functions of contributions, as `api/ports_wiring.ts` registers them
 * (registry's real modules), compared with the original (`tools/oracle/gen_services_regdeps2.py`,
 * tests/fixtures/services/regdeps/library.json). The rules are in that file and were fixed before any web result:
 * everything exact. Errors: type and message (ContributionError also its status). Prepared contributions:
 * fingerprint, files, resource ID, bytes, display/compatibility as sorted JSON text (1 vs 1.0 kept). Other values:
 * Python JSON text in the original key order (1 vs 1.0 kept). `measuredGradientPreview` is not ported: it returns
 * what the original returned for the case.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import "../src/api/app";
import { localResourceOrigin, localResourceReferences, preserveOriginLicense } from "../src/api/services/resource_activity";
import { ContributionError, connection } from "../src/api/services/resource_contribution";
import { type Dict } from "../src/core/python_dict";
import {
  type Bytes, type PreparedContribution, type ResourceKind, prepareContribution, prepareOwnedRevision,
} from "../src/core/resource_contribution";
import { contributionDeps, setResourceContributionDeps } from "../src/core/resource_contribution_deps";
import { saveSourcePreferences } from "../src/core/resource_sources";
import { changeUserFiles } from "../src/engine/user_files";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";
import { MockServer } from "./mocks/base";

interface Outcome { value?: unknown; error?: string; message?: string; status?: number }
interface Owned extends Outcome { label: string; payload: string; resource_id: string; revision_id: string }
interface PrepareCase extends Outcome {
  key: string;
  gradient_preview?: string;
  package?: { display: string; resource_id: string; revision_id: string; sha256: string };
  owned?: Owned[];
}
interface World { material_index: string | null; lut_index: string | null; calls: Record<string, unknown> }
interface Reference {
  tree: Record<string, string>;
  prepare: PrepareCase[];
  worlds: World[];
  material_keys: string[];
  lut_keys: string[];
  license_displays: Dict[];
  registry: { material_registry_url: string; lut_registry_url: string; is_static: Record<string, boolean> };
  documents: Record<string, [number, string]>;
  activity: (Outcome & { case: string; kind: ResourceKind; ids: string[] })[];
}

const reference = pyJsonLoads(readFileSync(
  new URL("../../tests/fixtures/services/regdeps/library.json", import.meta.url), "utf8")) as unknown as Reference;
const bytes = (data: string) => new Uint8Array(Buffer.from(data, "base64")) as Bytes;
const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64");
const sorted = (value: unknown) => pyJsonDumps(value, { sortKeys: true });
const text = (value: unknown) => pyJsonDumps(value);

function describePrepared(prepared: PreparedContribution): Dict {
  return {
    kind: prepared.kind, key: prepared.key, fingerprint: prepared.fingerprint,
    display: sorted(prepared.display), compatibility: sorted(prepared.compatibility),
    files: [...prepared.files].map(([name, data]) => [name, base64(data)]),
    resource_id: prepared.resource_id, bytes: prepared.summary().bytes,
  };
}

/** The reference's description, with display/compatibility as sorted text. */
function expectedDescription(value: Dict): Dict {
  return {
    ...value, display: sorted(pyJsonLoads(value.display as string)),
    compatibility: sorted(pyJsonLoads(value.compatibility as string)),
  };
}

async function outcome(fn: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { value: await fn() };
  } catch (error) {
    if (error instanceof ContributionError) return { error: "ContributionError", status: error.status, message: error.message };
    const { name, message } = error as Error;
    return { error: name, message };
  }
}

const expectedOutcome = (item: Outcome): Outcome =>
  Object.fromEntries(Object.entries(item).filter(([key]) => ["value", "error", "message", "status"].includes(key)));

let gradient: unknown = null;

beforeAll(async () => {
  await changeUserFiles(async (files) => {
    for (const [path, data] of Object.entries(reference.tree)) await files.write(path, bytes(data));
  });
  setResourceContributionDeps({ measuredGradientPreview: () => gradient as Dict });
});

describe("prepare_contribution('materials', key) and prepare_owned_revision", () => {
  test.each(reference.prepare.map((item) => [item.key, item] as const))("%j", async (key, item) => {
    gradient = item.gradient_preview === undefined ? {} : pyJsonLoads(item.gradient_preview);
    const result = await outcome(async () => describePrepared(await prepareContribution("materials", key)));
    if (item.error !== undefined) {
      expect(result).toEqual({ error: item.error, message: item.message });
      return;
    }
    expect(result).toEqual({ value: expectedDescription(item.value as Dict) });
    for (const owned of item.owned!) {
      const display = pyJsonLoads(item.package!.display);
      const got = await outcome(async () => describePrepared(await prepareOwnedRevision(
        "materials", owned.resource_id, owned.revision_id, bytes(owned.payload), display)));
      if (owned.error !== undefined) expect(got, owned.label).toEqual({ error: owned.error, message: owned.message });
      else expect(got, owned.label).toEqual({ value: expectedDescription(owned.value as Dict) });
    }
  });
});

describe("local_resource_references, local_resource_origin and preserve_origin_license", () => {
  test.each(reference.worlds.map((world, index) => [index, world] as const))("world %i", async (_index, world) => {
    await changeUserFiles(async (files) => {
      for (const [path, content] of [
        ["materials/_sync/index.json", world.material_index], ["lut-preset/_sync/luts/index.json", world.lut_index],
      ] as const) {
        if (content === null) await files.remove(path);
        else await files.write(path, new TextEncoder().encode(content));
      }
    });
    const calls: Record<string, unknown> = {};
    for (const kind of ["materials", "luts"] as const) {
      calls[`references:${kind}`] = await outcome(() => localResourceReferences(kind));
    }
    for (const [kind, keys] of [["materials", reference.material_keys], ["luts", reference.lut_keys]] as const) {
      for (const key of keys) {
        const origin = await outcome(() => localResourceOrigin(kind, key));
        calls[`origin:${kind}:${key}`] = origin;
        if ("value" in origin) {
          calls[`license:${kind}:${key}`] = reference.license_displays.map((display) =>
            preserveOriginLicense(display, origin.value as Dict | null));
        }
      }
    }
    expect(Object.keys(calls)).toEqual(Object.keys(world.calls));
    for (const [name, value] of Object.entries(world.calls)) expect(text(calls[name]), name).toBe(text(value));
  });
});

describe("registry URLs and public activity through a mirror", () => {
  const server = new MockServer();
  let closedUrl = "";
  beforeAll(async () => {
    const closed = new MockServer();
    await closed.start();
    closedUrl = closed.url;
    await closed.stop();
    for (const [path, [status, body]] of Object.entries(reference.documents)) {
      server.route("GET", path.replace(/[.]/g, "[.]"), (_request, response) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(Buffer.from(body, "base64"));
      });
    }
    await server.start();
  });
  afterAll(() => server.stop());

  test("registry URLs with the default sources", async () => {
    expect(await contributionDeps.registryUrl("materials")).toBe(reference.registry.material_registry_url);
    expect(await contributionDeps.registryUrl("luts")).toBe(reference.registry.lut_registry_url);
    for (const [url, expected] of Object.entries(reference.registry.is_static)) {
      expect(await contributionDeps.isStaticCatalog(url), url).toBe(expected);
    }
  });

  test.each(reference.activity.map((item) => [item.case, item.kind, item] as const))("%s %s", async (name, kind, item) => {
    await saveSourcePreferences("mirror", `${name === "refused" ? closedUrl : server.url}/${name}`);
    const result = await outcome(() => connection.activity(kind, item.ids));
    expect(text(result)).toBe(text(expectedOutcome(item)));
  });
});
