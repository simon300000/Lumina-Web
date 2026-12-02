// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares the community and contribution code with the original (`tools/oracle/gen_services_community.py`).
 * The comparison rules are in that file: everything must be equal, including packages byte by byte.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { resetEnv, setEnv } from "../src/api/environ";
import { materialContentHashFromFileRecords } from "../src/api/routers/e2e_community";
import { setPrintPhotoCodec } from "../src/api/print_photo_codec";
import { captureCalibration, ownsCalibration, processOne } from "../src/api/services/contribution_queue";
import { localResourceOrigin, localResourceReferences } from "../src/api/services/resource_activity";
import { configuredContributionServer, connection } from "../src/api/services/resource_contribution";
import { ContributionQueue } from "../src/core/contribution_queue";
import { type Dict, toPlain } from "../src/core/python_dict";
import { normalizeAttribution } from "../src/core/resource_attribution";
import {
  type Bytes, PreparedContribution, type ResourceKind, contributionPackage, prepareContribution, prepareOwnedRevision,
} from "../src/core/resource_contribution";
import { type ParsedLut, setResourceContributionDeps } from "../src/core/resource_contribution_deps";
import { transaction } from "../src/engine/db";
import {
  DecompressionBombWarning, FileNotFoundError, KeyError, OSError, UnidentifiedImageError,
} from "../src/engine/errors";
import { type HttpResponse } from "../src/engine/http";
import { changeUserFiles } from "../src/engine/user_files";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";
import { MockServer, type RecordedRequest } from "./mocks/base";

process.env.TZ = "UTC"; // ZIP files contain the local time.

const FIXTURES = new URL("../../tests/fixtures/services/community/", import.meta.url);
const load = <T>(name: string) => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), "utf8")) as T;
const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, "base64")) as Bytes;
const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64");
const python = (text: string) => pyJsonLoads(text) as Dict;

interface Outcome {
  value?: unknown;
  error?: string;
  message?: string;
  status?: number;
}

interface PrepareCase extends Outcome {
  kind: ResourceKind;
  key: string;
  files: Record<string, string>;
  calls: Record<string, string>;
}

interface World {
  installed: Dict[];
  luts: Dict;
  hashes: Record<string, string>;
}

interface Described {
  kind: ResourceKind;
  key: string;
  fingerprint: string;
  display: string;
  compatibility: string;
  files: [string, string][];
  resource_id: string | null;
  bytes: number;
}

const functions = load<{
  clock: number;
  attribution: (Outcome & { input: unknown })[];
  server_urls: (Outcome & { input: string | null })[];
  packages: (Outcome & { prepared: Described; display: string; subject: string })[];
  prepare: PrepareCase[];
  activity: { world: World; calls: Record<string, Outcome> }[];
}>("functions");

type Photo = {
  data: string; format?: string; is_animated?: boolean; width?: number; height?: number;
  open_error?: [string, string]; load_error?: [string, string];
};

function expand<T>(value: T): T {
  if (typeof value === "string") {
    const repeat = /^@repeat:(.):(\d+)@$/.exec(value);
    if (repeat) return repeat[1]!.repeat(Number(repeat[2])) as T;
    const photo = /^@photo:(\w+)@$/.exec(value);
    return (photo ? photos[photo[1]!]!.data : value) as T;
  }
  if (Array.isArray(value)) return value.map(expand) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand<unknown>(item)])) as T;
}

const photos: Record<string, Photo> = {};
for (const [name, photo] of Object.entries(load<Record<string, Photo>>("photos"))) photos[name] = expand(photo);

async function outcome(run: () => unknown): Promise<Outcome> {
  try {
    return { value: await run() };
  } catch (error) {
    const { name, message, status } = error as Error & { status?: number };
    return { error: name, message, ...(status === undefined ? {} : { status }) };
  }
}

const expected = ({ value, error, message, status }: Outcome): Outcome => error === undefined
  ? { value }
  : { error, message, ...(status === undefined ? {} : { status }) };

/** Python's `None` result. */
const orNull = ({ value, ...rest }: Outcome): Outcome => "error" in rest ? rest : { value: value ?? null };

function describePrepared(prepared: PreparedContribution): Dict {
  return {
    kind: prepared.kind, key: prepared.key, fingerprint: prepared.fingerprint,
    display: toComparable(prepared.display), compatibility: toComparable(prepared.compatibility),
    files: [...prepared.files].map(([name, data]) => [name, base64(data)]),
    resource_id: prepared.resource_id, bytes: prepared.summary().bytes,
  };
}

/** JSON text with sorted keys, which keeps the difference between 1 and 1.0. */
const toComparable = (value: unknown) => pyJsonDumps(value, { sortKeys: true });

const described = (value: unknown) => {
  const item = value as Described;
  return { ...item, display: toComparable(python(item.display)), compatibility: toComparable(python(item.compatibility)) };
};

function fromDescribed(item: Described): PreparedContribution {
  return new PreparedContribution(item.kind, item.key, item.fingerprint, python(item.display), python(item.compatibility),
    new Map(item.files.map(([name, data]) => [name, bytes(data)])), item.resource_id);
}

const LUT_DIR = "lut-preset/Custom";
let world: World = { installed: [], luts: {}, hashes: {} };

/** Create the original's files, and return what the original's library functions returned. */
async function setUpLibrary(): Promise<void> {
  await changeUserFiles(async (files) => {
    for (const { kind, key, files: entries } of functions.prepare) {
      for (const [name, data] of Object.entries(entries)) {
        await files.write(`${kind === "materials" ? `materials/${key}` : LUT_DIR}/${name}`, bytes(data));
      }
    }
  });
  const lutPaths = new Map(functions.prepare.filter((item) => item.kind === "luts" && Object.keys(item.files).length > 0)
    .map((item) => [item.key, `${LUT_DIR}/${Object.keys(item.files)[0]!}`]));
  let current = "";
  const recorded = (kind: ResourceKind, key: string, name: string) =>
    python(functions.prepare.find((item) => item.kind === kind && item.key === key)!.calls[name]!);
  setResourceContributionDeps({
    resolveSavedMaterialDir(key) {
      if (!functions.prepare.some((item) => item.key === key && Object.keys(item.files).length > 0)) {
        throw new FileNotFoundError(`Saved material directory not found: ${key}`);
      }
      current = key;
      return `materials/${key}`;
    },
    resolveStageAParamsPath: (directory) => `${directory}/stage_A_parameters.json`,
    displayPayloadFromMaterialArchive: (_archive, key) => recorded("materials", key, "display_payload"),
    measuredGradientPreview: () => recorded("materials", current, "gradient_preview"),
    pickerMetadataFromArchive: (_archive, options) =>
      recorded("materials", options.relative_directory_name, "picker_metadata"),
    materialContentHashFromFileRecords,
    localMaterialContentHash(directory) {
      const hash = world.hashes[directory.replace("materials/", "")];
      if (hash === undefined) throw new KeyError(directory);
      return hash;
    },
    installedMaterials: () => world.installed,
    catalogMaterialSource: (row) => (row.test_source ?? null) as string | null,
    getLutPath: (key) => lutPaths.get(key) ?? null,
    getAllLutFiles: () => [...lutPaths],
    parseLut(name) {
      current = name;
      return { rgb: null, ...recorded("luts", name, "parsed") } as unknown as ParsedLut;
    },
    filamentDisplay: () => recorded("luts", current, "filament_display"),
    lutBoardPreview: () => recorded("luts", current, "lut_board_preview"),
    readInstalledLutIndex: () => ({ luts: world.luts }),
    safeIndexInstalledPath: (row) => row.installed_path ? `${LUT_DIR}/${String(row.installed_path)}` : null,
  });
}

function setUpCodec(): void {
  const fail = ([type, message]: [string, string]) => {
    const classes = { DecompressionBombWarning, UnidentifiedImageError, OSError };
    throw new classes[type as keyof typeof classes](message);
  };
  const byData = new Map(Object.values(photos).map((photo) => [photo.data, photo]));
  setPrintPhotoCodec({
    init: () => Promise.resolve(),
    open(data) {
      const photo = byData.get(base64(data))!;
      if (photo.open_error) fail(photo.open_error);
      return {
        format: photo.format!, isAnimated: photo.is_animated!, width: photo.width!, height: photo.height!,
        load: () => photo.load_error && fail(photo.load_error),
      };
    },
    withBombWarningAsError: (fn) => fn(),
  });
}

async function clearQueue(): Promise<void> {
  await transaction("contributions", "readwrite", async (tx) => {
    for (const key of await tx.getAllKeys("contributions")) await tx.delete("contributions", key);
  });
}

function fixClock(): { set(seconds: number): void } {
  let now = functions.clock;
  let jobs = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now * 1000);
  vi.spyOn(crypto, "randomUUID").mockImplementation(() =>
    createHash("md5").update(`job-${++jobs}`).digest("hex") as ReturnType<typeof crypto.randomUUID>);
  return { set: (seconds) => { now = seconds; } };
}

beforeAll(async () => {
  await setUpLibrary();
  setUpCodec();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetEnv();
});

afterAll(() => setPrintPhotoCodec(null));

describe("functions", () => {
  beforeEach(() => void fixClock());

  test("normalize_attribution", async () => {
    for (const item of functions.attribution) {
      expect(await outcome(() => normalizeAttribution(item.input)), JSON.stringify(item.input)).toEqual(expected(item));
    }
  });

  test("configured_contribution_server", async () => {
    for (const item of functions.server_urls) {
      setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", item.input);
      expect(await outcome(configuredContributionServer), String(item.input)).toEqual(expected(item));
    }
  });

  test.each(functions.prepare.map((item) => [`${item.kind} ${item.key}`, item] as const))("prepares %s", async (_name, item) => {
    const result = await outcome(async () => describePrepared(await prepareContribution(item.kind, item.key)));
    expect(result).toEqual(item.error ? expected(item) : { value: described(item.value) });
  });

  test("contribution_package", async () => {
    for (const [index, item] of functions.packages.entries()) {
      const result = await outcome(async () => {
        const { payload, resource_id, revision_id } =
          await contributionPackage(fromDescribed(item.prepared), python(item.display), item.subject);
        return { package: base64(payload), resource_id, revision_id };
      });
      const value = item.value as Dict | undefined;
      expect(result, `case ${index}`).toEqual(value
        ? { value: { package: value.package, resource_id: value.resource_id, revision_id: value.revision_id } }
        : expected(item));
    }
  });

  test("prepare_owned_revision", async () => {
    const cases = load<(Outcome & {
      kind: ResourceKind; resource_id: string; revision_id: string; payload: string; display: string;
    })[]>("revisions");
    for (const [index, item] of cases.entries()) {
      const result = await outcome(async () => describePrepared(await prepareOwnedRevision(
        item.kind, item.resource_id, item.revision_id, bytes(item.payload), python(item.display))));
      expect(result, `case ${index}`).toEqual(item.error ? expected(item) : { value: described(item.value) });
    }
  });

  test("local_resource_origin and local_resource_references", async () => {
    for (const [index, item] of functions.activity.entries()) {
      world = item.world;
      for (const [call, result] of Object.entries(item.calls)) {
        const [name, kind, key] = call.split(":") as [string, ResourceKind, string];
        const actual = await outcome(() =>
          name === "origin" ? localResourceOrigin(kind, key) : localResourceReferences(kind));
        expect(actual, `world ${index} ${call}`).toEqual(expected(result));
      }
    }
  });
});

describe("queue operations", () => {
  type Step = Outcome & { workspace?: string; op: string; args: unknown[] };
  const base: Described = {
    ...functions.packages[0]!.prepared, key: "Brand/红色", fingerprint: "a".repeat(64),
  };

  test.each(load<{ name: string; server: string; steps: Step[] }[]>("queue").map((item) => [item.name, item] as const))(
    "%s", async (_name, { server, steps }) => {
      const clock = fixClock();
      await clearQueue();
      const run = async ({ workspace, op, args }: Step): Promise<unknown> => {
        const queue = new ContributionQueue(workspace!);
        const [first, second, third, fourth] = args as [string, unknown, unknown, unknown];
        const prepared = (changes: unknown) => fromDescribed({ ...base, ...changes as object });
        switch (op) {
          case "grant": return queue.grant(server);
          case "items": return queue.items(server);
          case "pause": return queue.pause(server);
          case "configure": return queue.configure(server, first, second as boolean);
          case "claim": return queue.claim(server, first);
          case "action": return queue.action(server, first, second as "retry");
          case "images": return queue.printImages(server, first);
          case "owns": return queue.ownsSnapshot(server, first, prepared(second));
          case "review": return queue.review(server, first, second as string, third as Dict, fourth as unknown[] | null);
          case "finish": return queue.finish(first, second as object);
          case "add": {
            const [account, changes, display, origin, ready, reason, printImages] =
              args as [string, object, Dict, unknown, boolean, string, unknown[] | null];
            return queue.add(server, account, prepared(changes), display, origin, { ready, reason, printImages });
          }
          case "snapshot": {
            const result = await queue.snapshot(server, first);
            const { key: _key, snapshot_bytes, ...row } = result.row as typeof result.row & Dict;
            return {
              digest: row.digest, bytes: snapshot_bytes, row,
              prepared: describePrepared(result.prepared), origin: toPlain(result.origin),
            };
          }
          case "consent": return transaction("contributions", "readwrite", async (tx) => {
            const rows = await tx.getAll<{ key: string }>("contributions");
            for (const row of rows.filter((entry) => entry.key.startsWith("grant/"))) {
              await tx.put("contributions", { ...row, consent_version: first });
            }
          });
          default: throw new Error(op);
        }
      };
      for (const [index, step] of steps.entries()) {
        if (step.op === "time") {
          clock.set(step.args[0] as number);
          continue;
        }
        const result = orNull(await outcome(() => run(step)));
        const wanted = expected(step);
        if (step.op === "snapshot" && step.value) {
          const value = step.value as Dict;
          wanted.value = { ...value, prepared: described(value.prepared) };
        }
        expect(result, `step ${index}: ${JSON.stringify(step).slice(0, 200)}`).toEqual(wanted);
      }
    });

  test("does not change a queue from a newer version", async () => {
    await clearQueue();
    await transaction("contributions", "readwrite", (tx) => tx.put("contributions", { key: "version", value: 2 }));
    const queue = new ContributionQueue("workspace");
    const message = "This contribution queue needs a newer Lumina version.";
    await expect(queue.items("server")).rejects.toThrow(message);
    await expect(queue.configure("server", "maker", true)).rejects.toThrow(message);
    expect(await transaction("contributions", "readonly", (tx) => tx.getAll("contributions")))
      .toEqual([{ key: "version", value: 2 }]);
  });
});

describe("API scenarios", () => {
  type Reply = { status?: number; text?: string; base64?: string; fault?: string };
  interface Step extends Outcome {
    request?: { method: string; path: string; body: unknown; headers: Record<string, string> };
    response?: { status: number; body: unknown; cache_control: string | null };
    call?: string;
    args?: unknown[];
    server: Reply[];
    sent: Dict[];
    time: number;
  }
  const server = new MockServer();
  let replies: Reply[] = [];

  beforeAll(async () => {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      server.route(method, /^.*$/, (request, response) => {
        const reply = replies.shift();
        if (!reply) throw new Error(`no reply for ${request.method} ${request.path}`);
        if (reply.fault) {
          response.destroy();
          return;
        }
        const body = reply.base64 === undefined ? reply.text! : Buffer.from(reply.base64, "base64");
        response.writeHead(reply.status ?? 200, { "Content-Type": "application/json" }).end(body);
      });
    }
    await server.start();
  });
  afterAll(() => server.stop());

  function parseForm(type: string, body: Buffer): Dict[] {
    const text = body.toString("latin1");
    const parts = text.split(`--${type.split("boundary=")[1]!}`).slice(1, -1);
    return parts.map((part) => {
      const split = part.indexOf("\r\n\r\n");
      const headers = new Map(part.slice(2, split).split("\r\n").map((line) => {
        const colon = line.indexOf(": ");
        return [line.slice(0, colon).toLowerCase(), line.slice(colon + 2)];
      }));
      const data = Buffer.from(part.slice(split + 4, -2), "latin1");
      const contentType = headers.get("content-type") ?? null;
      return {
        disposition: headers.get("content-disposition"), type: contentType,
        ...(contentType === null ? { text: data.toString() }
          : { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") }),
      };
    });
  }

  function summarize(request: RecordedRequest): Dict {
    const url = new URL(request.path, "http://localhost");
    const type = String(request.headers["content-type"] ?? "");
    return {
      method: request.method, path: decodeURIComponent(url.pathname), query: [...url.searchParams],
      authorization: request.headers.authorization ?? null, csrf: request.headers["x-csrf-token"] ?? null,
      ...(type.startsWith("multipart/") ? { form: parseForm(type, request.body) }
        : request.body.length > 0 ? { content_type: type, json: JSON.parse(request.body.toString()) as unknown } : {}),
    };
  }

  async function callApi(request: NonNullable<Step["request"]>): Promise<HttpResponse> {
    const url = new URL(request.path, "http://localhost");
    return handleRequest({
      method: request.method, path: decodeURIComponent(url.pathname), query: url.searchParams,
      headers: new Headers({
        ...request.headers, "X-Request-ID": "test",
        ...(request.body === null ? {} : { "Content-Type": "application/json" }),
      }),
      body: request.body === null ? null : { kind: "text", text: JSON.stringify(request.body) },
      signal: new AbortController().signal,
    });
  }

  function callQueue(name: string, args: unknown[]): Promise<unknown> {
    const [kind, key, newCalibration, printImages] = args as [ResourceKind, string, boolean, unknown[] | null];
    if (name === "process_one") return processOne();
    if (name === "owns_calibration") return ownsCalibration(kind, key);
    return captureCalibration(kind, key, { newCalibration, printImages });
  }

  test.each(load<{ name: string; library: World; steps: Step[] }[]>("scenarios").map((item) => [item.name, item] as const))(
    "%s", async (_name, scenario) => {
      const clock = fixClock();
      await clearQueue();
      setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", "");
      connection.source(); // A changed server ends the previous connection.
      setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", `${server.url}/api/material-registry/v1`);
      world = scenario.library;
      const local = <T>(value: T) => JSON.parse(
        JSON.stringify(value).replaceAll("http://127.0.0.1:9", server.url)) as T;
      for (const [index, short] of scenario.steps.entries()) {
        const step = expand(short);
        const label = `step ${index}: ${JSON.stringify(short.request ?? short.call).slice(0, 300)}`;
        clock.set(step.time);
        replies = step.server.map((reply) => ({ ...reply }));
        server.requests.length = 0;
        if (step.request) {
          const response = await callApi(step.request);
          expect({
            status: response.status, body: JSON.parse(response.body as string) as unknown,
            cache_control: response.headers.get("cache-control"),
          }, label).toEqual(local(step.response));
        } else {
          const result = await outcome(() => callQueue(step.call!, step.args!));
          expect(orNull(result), label).toEqual(expected(step));
        }
        expect(server.requests.map(summarize), label).toEqual(step.sent);
        expect(replies, label).toEqual([]);
      }
    });
});
