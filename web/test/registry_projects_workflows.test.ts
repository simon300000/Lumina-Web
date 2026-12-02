// SPDX-License-Identifier: AGPL-3.0-only
// api/project_workflows.py @ ec3df716 (pack_workflow_session, unpack_workflow_session) against references made by
// the original (tools/oracle/gen_registry_projects.py → tests/fixtures/registry_projects/workflows.json).
//
// Pass criteria, fixed before the Web results were seen:
// - pack: the same error class and text, or the same member names with checkpoint.json last; every member other than
//   checkpoint.json has identical bytes, and checkpoint.json holds the same JSON value. The original builds the
//   fields and files from Python sets and lists the pages with iterdir(), so their order depends on the hash seed
//   and the file system; the order of those members and keys is not compared.
// - unpack: the same error class and text, or the same session state (paths relative to the owned directory as
//   `<root>/…`, LUT metadata as its to_dict()) and the same files.
// The original also leaves an empty `pages` directory; storage has no directories, so only files are compared.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { packWorkflowSession, unpackWorkflowSession } from "../src/api/project_workflows";
import { LUTMetadata, paletteEntry } from "../src/config/lut_metadata";
import { TempDirectory } from "../src/core/projects/temp_directory";
import { projectJsonLoads } from "../src/core/projects/schema";
import { writeFile } from "../src/engine/storage";
import { pyJsonDumps } from "../src/lib/python_json";
import { ZipReader } from "../src/lib/zip";

const ROOT = new URL("../../tests/fixtures/registry_projects/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("workflows.json", ROOT), "utf8"));
const bytes = (name: string) => new Uint8Array(readFileSync(new URL(name, ROOT)));
const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64");
const ABSENT = "00000000/absent.json";

function errorOf(error: unknown, replace: (message: string) => string = (m) => m) {
  if (!(error instanceof Error)) throw error;
  return { error: error.name, message: replace(error.message) };
}

function members(data: Uint8Array) {
  const archive = new ZipReader(data);
  const out = archive.entries.map((entry) => ({ name: entry.name, data: archive.read(entry) }));
  return {
    last: out.at(-1)!.name,
    others: out.slice(0, -1).map(({ name, data: content }) => ({ name, data: b64(content) }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
    checkpoint: projectJsonLoads(new TextDecoder().decode(out.find((item) => item.name === "checkpoint.json")!.data)),
  };
}

async function session(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === "<metadata>") {
      const metadata = new LUTMetadata({ color_mode: "5-Color Extended", palette: [paletteEntry({ color: "White", material: "PETG" })] });
      metadata.extensions = new Map<string, unknown>([["source_references", ["a"]], ["kept", 1]]);
      out[key] = metadata;
    } else if (value === "<pages>") {
      const pages = TempDirectory.create("original");
      for (const name of ["temp_5c_ext_page_1.json", "temp_5c_ext_page_2.json", "ignored.json", "temp_5c_ext_page_x.json"]) {
        await pages.write(name, bytes(`workflow/${name}`));
      }
      out[key] = pages.prefix;
    } else if (key.endsWith("_path") && typeof value === "string" && !value.startsWith("/")) {
      out[key] = value === "absent.json" ? ABSENT : await writeFile(bytes(`workflow/${value}`), ".json");
    } else {
      out[key] = projectJsonLoads(JSON.stringify(value));
    }
  }
  return out;
}

describe("pack_workflow_session", () => {
  for (const item of fixture.pack) {
    test(item.name, async () => {
      let actual: unknown;
      try {
        actual = members(await packWorkflowSession(item.kind, await session(item.session)));
      } catch (error) {
        actual = errorOf(error, (message) => message.replace(ABSENT, "<work>/workflow-src/absent.json"));
      }
      if (item.error) {
        expect(actual).toEqual({ error: item.error, message: item.message });
        return;
      }
      const expected = item.members.map((m: any) => ({ name: m.name, data: m.data }));
      expect(actual).toEqual({
        last: "checkpoint.json",
        others: expected.filter((m: any) => m.name !== "checkpoint.json").sort((a: any, b: any) => (a.name < b.name ? -1 : 1)),
        checkpoint: projectJsonLoads(new TextDecoder().decode(Buffer.from(expected.at(-1).data, "base64"))),
      });
    });
  }
});

/** The state as plain JSON, with storage paths of the directory written as `<root>/…`. */
function plainState(state: Record<string, unknown>, root: TempDirectory): unknown {
  const convert = (value: unknown): unknown => {
    if (value instanceof LUTMetadata) return { lut_metadata: convert(value.toDict()) };
    if (typeof value === "string") {
      const name = root.relativeName(value);
      return name === null ? value : `<root>/${name.replace(/\/$/, "")}`;
    }
    if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, convert(v)]));
    if (Array.isArray(value)) return value.map(convert);
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, convert(v)]));
    }
    return value;
  };
  return JSON.parse(pyJsonDumps(convert(state)));
}

describe("unpack_workflow_session", () => {
  for (const item of fixture.unpack) {
    test(item.name, async () => {
      const root = TempDirectory.create("project_workflow");
      let actual: unknown;
      try {
        const state = await unpackWorkflowSession(item.kind, bytes(item.file), root);
        actual = { state: plainState(state, root), files: await root.names() };
      } catch (error) {
        actual = errorOf(error);
      }
      expect(actual).toEqual(item.error ? { error: item.error, message: item.message } : { state: item.state, files: item.files });
    });
  }
});
