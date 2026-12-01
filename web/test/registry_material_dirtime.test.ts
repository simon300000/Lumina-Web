// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Directory times of the material library. Upstream lists saved materials by the `st_mtime_ns` of their
 * directory, newest first. The browser has no directories, so each time is a record in `kv`.
 *
 * These tests were written before the implementation. Until `engine/user_files.ts` has `readDirectoryTime`,
 * every test fails in `beforeEach` with "Missing interface".
 *
 * Pass criteria, decided before any Web result. None of them has a tolerance:
 *
 * 1. Reference: `tests/fixtures/registry_mtime/mtime.json` (the original on macOS arm64, APFS). Whether each
 *    directory is created, removed, changed or the same, and each order of the list, must be identical.
 *    The only exceptions are listed here:
 *    - "." (`materials`) and `_sync` / `_solver_cache` directly below it have no record. Their times are never
 *      used for the order: if `materials/material.json` exists, it is the only item of the list.
 *    - A directory exists only while it contains a file. `mkdir` is compared together with the first file
 *      after it, and the removal of the last file together with the `rmdir` after it. The steps in
 *      `EMPTY_DIRECTORIES` need a directory that stays empty and cannot be repeated. A directory without
 *      `material.json` is not in the list, so its time cannot change the order.
 *    - `NOT_PORTED` and `NOT_REPEATED` give the reason for every other step that is not repeated.
 *    Every step and order of the reference is either compared or in one of these lists.
 * 2. A recorded time is `max(now, last recorded time + a small step)` in seconds, for all directories and
 *    tabs together. Directories that are changed one after another, also within one millisecond or after
 *    the clock was set back, have strictly increasing times in the order of the changes.
 *    If the clock is ahead of all records, the time is exactly `Date.now() / 1000`.
 *    Equal times are never recorded, so the order of `os.walk` is not needed (it depends on the file system).
 * 3. Files and times are in one transaction. After an error, a cancellation or an aborted transaction, both
 *    `user_files` and `kv` are exactly as before.
 * 4. Only changes below `materials/` outside the internal directories use `kv`. Other changes finish while
 *    another transaction holds `kv`.
 * 5. Records of version 1 did not exist. The upgrade gives every existing directory an approximate time: the
 *    newest `mtime` of its own files, or of its subdirectories if it has no files. This is not what upstream
 *    would show. After the upgrade, the rules above apply. Version 1 tabs block the upgrade.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Dict } from "../src/core/single_stage/python_support";
import * as db from "../src/engine/db";
import { OSError } from "../src/engine/errors";
import * as userFiles from "../src/engine/user_files";
import { pyJsonLoads } from "../src/lib/python_json";
import { writeZip } from "../src/lib/zip";

// --- The new interface ---

interface Files {
  /**
   * A new path updates its directory, and also the parent of every directory that becomes new. Writing an
   * existing path changes no time (`write_text`). With `replace: true`, it does, like a temporary file that
   * replaces the path.
   */
  write(path: string, data: userFiles.UserFileData, options?: { replace?: boolean }): Promise<void>;
  remove(path: string): Promise<void>;
  removeDirectory(directory: string): Promise<void>;
  moveDirectory(source: string, target: string): Promise<void>;
}

interface Api {
  changeUserFiles<T>(
    fn: (files: Files, tx: db.Transaction) => T | Promise<T>,
    otherStores?: db.StoreName | db.StoreName[],
  ): Promise<T>;
  /** Seconds since the epoch. Undefined if the directory does not exist or has no record by design. */
  readDirectoryTime(path: string): Promise<number | undefined>;
}

const api = userFiles as unknown as Api;

/** Callers know whether they change materials, so they add `kv` themselves. */
const changeMaterials = <T>(fn: (files: Files, tx: db.Transaction) => T | Promise<T>): Promise<T> =>
  api.changeUserFiles(fn, "kv");

// --- Reference ---

type DirectoryState = "absent" | "changed" | "created" | "removed" | "same";
interface Step {
  name: string;
  error: string | null;
  directories: Record<string, DirectoryState>;
  moved_directory_keeps_its_mtime?: boolean;
}
interface Reference {
  orders: Record<string, string[]>;
  plain: Step[];
  moves: Step[];
  deletes: Step[];
  writers: Step[];
  import_orders: Record<string, string[] | boolean>;
  restore_orders: Record<string, string[]>;
}
const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/registry_mtime/mtime.json", import.meta.url), "utf8"),
) as Reference;

const EMPTY_DIRECTORIES = [
  "new empty directory",
  "move a directory over an empty directory",
  "delete: an empty sibling stops the cleanup",
  "_prune_empty_parents itself",
];
/** `api/routers/single_stage.py` is not ported. Its module must add these tests. */
const NOT_PORTED = [
  "the route's backup and restore after a failed save",
  "the route's rollback of a new material",
];
/** They only use files in `_sync` or temporary files, or the file lock, which is a Web Lock here. */
const NOT_REPEATED = [
  "validate a bundle",
  "sync index: first write",
  "sync index: second write",
  "sync lock: first use",
  "sync lock: second use",
  "seed state: first write",
  "registry package download file",
];
const SKIPPED = [...EMPTY_DIRECTORIES, ...NOT_PORTED, ...NOT_REPEATED];

const hasRecord = (directory: string): boolean => directory !== "." && !/^_(sync|solver_cache)(\/|$)/.test(directory);

/** The result of several steps together. */
function combine(steps: DirectoryState[]): DirectoryState {
  const before = steps[0] !== "absent" && steps[0] !== "created";
  const last = steps[steps.length - 1];
  const after = last !== "absent" && last !== "removed";
  if (before !== after) return before ? "removed" : "created";
  if (!before) return "absent";
  return steps.every((step) => step === "same") ? "same" : "changed";
}

/** The times before and after, as in the reference. */
async function observe(directories: string[], action: () => Promise<unknown>): Promise<[Record<string, DirectoryState>, unknown]> {
  const read = async () => Promise.all(directories.map((name) => api.readDirectoryTime(`materials/${name}`)));
  const before = await read();
  const error: unknown = await action().then(() => null, (reason: unknown) => reason);
  const after = await read();
  return [Object.fromEntries(directories.map((name, index): [string, DirectoryState] => {
    const [old, now] = [before[index], after[index]];
    if (old === undefined) return [name, now === undefined ? "absent" : "created"];
    return [name, now === undefined ? "removed" : old === now ? "same" : "changed"];
  })), error];
}

/** Run one Web action for one or more steps of the reference, and compare the states and the error. */
async function compareSteps(group: Step[], names: string[], action: () => Promise<unknown>): Promise<void> {
  const steps = names.map((name) => {
    const step = group.find((item) => item.name === name);
    if (step === undefined) throw new Error(`The reference has no step "${name}"`);
    return step;
  });
  const directories = Object.keys(steps[0].directories).filter(hasRecord);
  const expected = Object.fromEntries(
    directories.map((name) => [name, combine(steps.map((step) => step.directories[name]))]),
  );
  const [states, error] = await observe(directories, action);
  const label = names.join(" + ");
  expect({ label, states, error: error === null ? null : (error as Error).name })
    .toEqual({ label, states: expected, error: steps[steps.length - 1].error });
}

function expectComplete(group: Step[], compared: string[]): void {
  expect([...compared, ...SKIPPED.filter((name) => group.some((step) => step.name === name))].sort())
    .toEqual(group.map((step) => step.name).sort());
}

// --- Saved data ---

interface Snapshot {
  files: { path: string; text: string; mtime: number }[];
  kv: unknown[];
}

async function snapshot(): Promise<Snapshot> {
  const files = await userFiles.listUserFiles("");
  return {
    files: await Promise.all(files.map(async ({ path, blob, mtime }) => ({ path, mtime, text: await blob.text() }))),
    kv: await db.transaction("kv", "readonly", (tx) => tx.getAll("kv")),
  };
}

const recordedDirectories = async (): Promise<string[]> =>
  (await db.transaction("kv", "readonly", (tx) => tx.getAllKeys("kv", db.prefixRange("dirmtime:"))))
    .map((key) => (key as string).slice("dirmtime:".length)).sort();

const NOW = 1_700_000_000_123;

async function times(...directories: string[]): Promise<number[]> {
  return Promise.all(directories.map(async (directory) => {
    const time = await api.readDirectoryTime(`materials/${directory}`);
    expect(time, directory).toEqual(expect.any(Number));
    return time!;
  }));
}

/** Every time is later than the one before. */
function expectIncreasing(values: number[]): void {
  for (let index = 1; index < values.length; index++) expect(values[index]).toBeGreaterThan(values[index - 1]);
}

beforeEach(async () => {
  if (typeof (api as Partial<Api>).readDirectoryTime !== "function") {
    throw new Error("Missing interface: engine/user_files.ts does not export readDirectoryTime()");
  }
  // The clock stops, so all changes of a test are in the same millisecond unless the test moves the clock.
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.stubGlobal("fetch", () => Promise.reject(new Error("These tests do not use the network")));
  await db.transaction(["user_files", "kv", "catalog_cache"], "readwrite", async (tx) => {
    for (const store of ["user_files", "kv", "catalog_cache"] as const) {
      for (const key of await tx.getAllKeys(store)) await tx.delete(store, key);
    }
  });
});

/** Connections of other copies of `engine/db.ts`. */
let connections: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const close of connections) await close();
  connections = [];
});

// --- The material library ---
// The calculations of modules that other parts own do not write files, so simple values are enough here.

async function loadLibrary() {
  const [ports, files, library, sync, storage, database] = await Promise.all([
    import("../src/core/single_stage/material_ports"),
    import("../src/core/single_stage/material_files"),
    import("../src/core/single_stage/material_library"),
    import("../src/core/single_stage/material_sync"),
    import("../src/engine/storage"),
    import("../src/engine/db"),
  ]);
  // After "two tabs" has reset the modules, these are other copies, like a third tab.
  connections.push(database.closeDatabase);
  ports.setMaterialLutSynthesis({
    loadMaterialParams: () => Promise.resolve({}),
    validateStageASolverParameters: () => ({}),
  });
  ports.setMaterialRuns({
    loadExistingVerificationRuns: () => Promise.resolve([]),
    summarizeVerificationRuns: () => [],
    measuredGradientPreview: () => ({}),
    coerceImageSource: () => null,
    collectRunImageSources: () => new Set(),
    buildVerificationRun: () => ({}),
    computeSessionWhiteC0Reference: () => Promise.resolve(null),
    aggregateStageARuns: (input) => [input.paramsPayload, input.fitSummary, input.materialSummary],
    updateStageAPayloadMaterialName: (payload) => payload,
  });
  const readText = (path: string) => userFiles.readUserFileText(path);
  return {
    sync,
    prepare: library.prepareMaterialArchive,
    save: (name: string, options: { brand?: string; existingDirectoryName?: string; saveMode?: string } = {}) =>
      library.saveStageAMaterialArchive({
        materialName: name,
        paramsPayload: pyJsonLoads(JSON.stringify({ meta: { material_name: name } })) as Dict,
        fitSummary: {}, sourceSummary: {}, materialSummary: {}, ...options,
      }),
    update: (directoryName: string) =>
      library.updateSavedStageAMaterialArchiveMetadata({ directoryName, materialName: directoryName, brand: "b" }),
    use: (...names: string[]) => files.recordMaterialUsage(names, "4-Color"),
    remove: (directoryName: string) => library.deleteSavedStageAMaterialArchive({ directoryName }),
    importZip: (archiveBytes: Uint8Array<ArrayBuffer>) =>
      library.importSavedStageAMaterialArchives({ archiveBytes }),
    bundle: async (...directoryNames: string[]) =>
      storage.readFileBytes((await library.exportSavedStageAMaterialArchives({ directoryNames })).archive_path),
    order: async () =>
      (await library.listSavedStageAMaterialArchives()).map((item) => item.directory_name as string),
    /** The two files of a saved material, to put them into archives without a manifest. */
    sample: async (directory: string) => ({
      "material.json": await readText(`materials/${directory}/material.json`),
      "stage_A_parameters.json": await readText(`materials/${directory}/stage_A_parameters.json`),
    }),
  };
}

type Sample = Record<"material.json" | "stage_A_parameters.json", string>;

function plainZip(sample: Sample, entries: [directory: string, files: string[]][]): Uint8Array<ArrayBuffer> {
  return writeZip(entries.flatMap(([directory, names]) => names.map((name) => ({
    name: `materials/${directory}/${name}`,
    data: new TextEncoder().encode(name in sample ? sample[name as keyof Sample] : "1"),
  })))) as Uint8Array<ArrayBuffer>;
}
const BOTH = ["material.json", "stage_A_parameters.json"];

/** A material whose content does not matter. */
const writeMaterial = (directory: string, options?: { replace?: boolean }): Promise<void> =>
  changeMaterials((files) => files.write(`materials/${directory}/material.json`, "{}", options));

describe("changes to files and directories, compared with the original", () => {
  test("plain operations", async () => {
    const [brand, material, sub] = ["materials/品牌", "materials/品牌/甲", "materials/品牌/甲/子"];
    const actions: [string[], (files: Files) => Promise<void>][] = [
      [["mkdir -p of two new levels", "mkdir -p of existing directories", "new file"],
        (files) => files.write(`${material}/material.json`, "{}")],
      [["new file in a new subdirectory"], (files) => files.write(`${sub}/x`, "1")],
      [["second new file in the subdirectory"], (files) => files.write(`${sub}/y`, "1")],
      [["overwrite in the subdirectory"], (files) => files.write(`${sub}/y`, "2")],
      [["replace in the subdirectory"], (files) => files.write(`${sub}/y`, "3", { replace: true })],
      [["overwrite with open('w')"], (files) => files.write(`${material}/material.json`, "", { replace: false })],
      [["copy2 over an existing file"], (files) => files.write(`${sub}/y`, "1")],
      [["copy2 to a new file"], (files) => files.write(`${material}/copy`, "1")],
      [["move a file to another directory"], async (files) => {
        await files.remove(`${material}/copy`);
        await files.write(`${brand}/copy`, "1");
      }],
      [["remove a file in the subdirectory"], (files) => files.remove(`${sub}/y`)],
      [["remove the last file of the subdirectory", "remove the empty subdirectory"],
        (files) => files.remove(`${sub}/x`)],
      [["new internal directory in a material"], (files) => files.write(`${material}/_sync/x`, "1")],
      [["new file in that internal directory"], (files) => files.write(`${material}/_sync/y`, "1")],
      [["new internal directory in the library"], (files) => files.write("materials/_sync/x", "1")],
      [["rmtree of the material"], (files) => files.removeDirectory(material)],
    ];
    for (const [names, action] of actions) await compareSteps(reference.plain, names, () => changeMaterials(action));
    expectComplete(reference.plain, actions.flatMap(([names]) => names));
    expect(await recordedDirectories()).toEqual(["materials/品牌"]);
  });

  test("every new directory updates its parent, also in one change", async () => {
    await writeMaterial("甲");
    const [before] = await times("甲");
    await changeMaterials((files) => files.write("materials/甲/一/二/x", "1"));
    const [changed, ...created] = await times("甲", "甲/一", "甲/一/二");
    expect(changed).toBeGreaterThan(before);
    for (const time of created) expect(time).toBeGreaterThan(before);
    expect(await recordedDirectories()).toEqual(["甲", "甲/一", "甲/一/二"].map((name) => `materials/${name}`));
    // Nothing is new now, so only the last directory changes.
    await changeMaterials((files) => files.write("materials/甲/一/二/y", "1"));
    const after = await times("甲", "甲/一", "甲/一/二");
    expect(after.slice(0, 2)).toEqual([changed, created[0]]);
    expect(after[2]).toBeGreaterThan(created[1]);
  });

  test("a moved directory and its subdirectories keep their times, and both parents change", async () => {
    // The old parent has one more file than in the reference, because it cannot be empty here.
    await changeMaterials(async (files) => {
      await files.write("materials/旧/保留", "1");
      await files.write("materials/旧/料/material.json", "{}");
      await files.write("materials/旧/料/子/x", "1");
    });
    const before = await times("旧/料", "旧/料/子");
    const name = "move to a parent that does not exist";
    await compareSteps(reference.moves, [name], () =>
      changeMaterials((files) => files.moveDirectory("materials/旧/料", "materials/新/二/料")));
    expect(reference.moves[0].moved_directory_keeps_its_mtime).toBe(true);
    expect(await times("新/二/料", "新/二/料/子")).toEqual(before);
    expect(await recordedDirectories())
      .toEqual(["旧", "新", "新/二", "新/二/料", "新/二/料/子"].map((path) => `materials/${path}`).sort());
    expectComplete(reference.moves, [name]);
  });

  test("operations without an effect change no time", async () => {
    await writeMaterial("甲");
    const before = await snapshot();
    await changeMaterials(async (files) => {
      await files.remove("materials/甲/missing");
      await files.removeDirectory("materials/missing");
    });
    expect(await snapshot()).toEqual(before);
    expect(await api.readDirectoryTime("materials/missing")).toBeUndefined();
  });
});

describe("the material library, compared with the original", () => {
  test("delete and the cleanup of empty directories", async () => {
    const { remove } = await loadLibrary();
    const write = (...paths: string[]) => changeMaterials(async (files) => {
      for (const path of paths) await files.write(`materials/${path}`, "{}");
    });
    await write("品牌/甲/material.json", "品牌/乙/material.json", "根/material.json");
    const compared: string[] = [];
    const compare = async (name: string, directory: string) => {
      compared.push(name);
      await compareSteps(reference.deletes, [name], () => remove(directory));
    };
    await compare("delete one of two materials of a brand", "品牌/甲");
    await compare("delete the last material of a brand", "品牌/乙");
    await compare("delete a material without a brand", "根");
    // In the reference, 集团 exists because of an empty directory. A file keeps it here.
    await write("集团/说明.txt");
    await compare("delete of a missing material", "集团/品牌/甲");
    await changeMaterials((files) => files.remove("materials/集团/说明.txt"));
    await write("集团/品牌/甲/material.json");
    await compare("delete: several empty levels are removed", "集团/品牌/甲");
    await write("品牌/甲/material.json", "品牌/说明.txt");
    await compare("delete: a remaining file keeps the brand", "品牌/甲");
    expectComplete(reference.deletes, compared);
    expect(await recordedDirectories()).toEqual(["materials/品牌"]);
  });

  test("every function that writes", async () => {
    const { save, update, use, bundle, remove, importZip, sample, sync } = await loadLibrary();
    const compared: string[] = [];
    const compare = async (name: string, action: () => Promise<unknown>) => {
      compared.push(name);
      await compareSteps(reference.writers, [name], action);
    };
    await compare("save: new", () => save("甲"));
    await compare("save: new, with a new brand", () => save("乙", { brand: "品牌" }));
    await compare("save: merge", () => save("甲", { existingDirectoryName: "甲" }));
    await compare("save: override", () => save("甲", { existingDirectoryName: "甲", saveMode: "override" }));
    await compare("update metadata", () => update("甲"));
    await compare("usage: first", () => use("甲", "品牌/乙"));
    await compare("usage: second", () => use("甲", "品牌/乙"));
    let archive = new Uint8Array();
    await compare("export", async () => {
      archive = await bundle("甲", "品牌/乙");
    });
    const files = await sample("甲");
    await remove("甲");
    await remove("品牌/乙");
    await compare("import: new materials, one with a new brand", () => importZip(archive));
    await compare("import: the same revisions are skipped", () => importZip(archive));
    const index = JSON.parse(await userFiles.readUserFileText("materials/_sync/index.json")) as {
      installed: Record<string, { revision_id: string }>;
    };
    const [materialId, entry] = Object.entries(index.installed)[0];
    await compare("rollback to an installed revision", () =>
      sync.rollbackMaterialSyncRevision({ materialId, revisionId: entry.revision_id }));
    const plain = plainZip(files, [["丙", [...BOTH, "附件/x"]]]);
    await compare("import without a manifest", () => importZip(plain));
    await compare("import of an existing name", () => importZip(plain));
    await compare("import: the second material is invalid", () =>
      importZip(plainZip(files, [["新品牌/a", BOTH], ["新品牌/b", ["material.json"]]])));
    expectComplete(reference.writers, compared);
  });

  test("the order of the list", async () => {
    const { save, update, use, remove, order } = await loadLibrary();
    const orders: Record<string, string[]> = {};
    for (const name of ["甲", "乙", "丙"]) await save(name);
    orders["after three saves"] = await order();
    await use("甲");
    orders["after the first usage record of the oldest"] = await order();
    await update("乙");
    orders["after an in-place metadata update of the middle one"] = await order();
    await use("甲");
    orders["after the second usage record of the oldest"] = await order();
    await remove("丙");
    orders["after deleting the newest"] = await order();
    expect(orders).toEqual(reference.orders);
  });

  test("the order after imports", async () => {
    const { save, use, remove, order, bundle, importZip, prepare, sample, sync } = await loadLibrary();
    const orders: Record<string, string[] | boolean> = {};
    const reset = async (...names: string[]) => {
      const paths = (await userFiles.listUserFiles("materials")).map((file) => file.path);
      await changeMaterials(async (files) => {
        for (const path of paths) await files.remove(path);
      });
      expect(await recordedDirectories()).toEqual([]);
      for (const name of names) await save(name);
    };

    await reset("甲", "乙", "丙");
    const files = await sample("甲");
    const single = [await bundle("甲"), await bundle("乙")];
    await remove("甲");
    await remove("乙");
    for (const archive of single) await importZip(archive);
    orders["import 甲, then 乙"] = await order();
    await use("甲");
    orders["then the first usage of 甲"] = await order();
    await use("丙");
    await use("甲");
    orders["then the first usage of 丙 and the second usage of 甲"] = await order();

    for (const names of [["甲", "乙"], ["乙", "甲"]]) {
      await reset("甲", "乙", "丙");
      const archive = await bundle(...names);
      await remove("甲");
      await remove("乙");
      await importZip(archive);
      orders[`one bundle with ${names.join(", ")}`] = await order();
    }

    const [first, second] = BOTH;
    const archives: Record<string, [string, string[]][]> = {
      "甲 and then 乙": [["甲", BOTH], ["乙", BOTH]],
      "乙 and then 甲": [["乙", BOTH], ["甲", BOTH]],
      "甲, 乙, and the last file of 甲": [["甲", [first]], ["乙", BOTH], ["甲", [second]]],
      "甲, 乙, and a new subdirectory of 甲": [["甲", BOTH], ["乙", BOTH], ["甲", ["附件/x"]]],
      "甲 with a subdirectory, 乙, and another file in that subdirectory": [
        ["甲", [...BOTH, "附件/x"]], ["乙", BOTH], ["甲", ["附件/y"]],
      ],
    };
    for (const [name, entries] of Object.entries(archives)) {
      await reset();
      await importZip(plainZip(files, entries));
      orders[`no manifest, entries of ${name}`] = await order();
    }

    for (const kind of ["bundle", "no manifest"]) {
      await reset("甲", "乙", "丙");
      const zips = kind === "bundle"
        ? [await bundle("甲"), await bundle("乙")]
        : ["甲", "乙"].map((name) => plainZip(files, [[name, BOTH]]));
      await remove("甲");
      await remove("乙");
      const [preparedFirst, preparedSecond] = [await prepare(zips[0]), await prepare(zips[1])];
      vi.setSystemTime(Date.now() + 50);
      await use("丙");
      vi.setSystemTime(Date.now() + 50);
      const installStarted = Date.now() / 1000;
      for (const prepared of [preparedSecond, preparedFirst]) {
        await sync.changeMaterialLibrary("materials", (tree) => prepared.install(tree, "materials"));
      }
      orders[`${kind}: prepare 甲, prepare 乙, use 丙, install 乙, install 甲`] = await order();
      orders[`${kind}: both directories are older than the first installation`] =
        (await times("甲", "乙")).every((time) => time < installStarted);
    }
    expect(orders).toEqual(reference.import_orders);
  });
});

describe("time values", () => {
  test("changes in the same millisecond keep their order", async () => {
    for (const name of ["乙", "甲"]) await writeMaterial(name);
    await changeMaterials(async (files) => {
      for (const name of ["丁", "丙"]) await files.write(`materials/${name}/material.json`, "{}");
    });
    const values = await times("乙", "甲", "丁", "丙");
    expect(values[0]).toBe(NOW / 1000);
    expectIncreasing(values);
    // A change of the oldest directory makes it the newest one.
    await writeMaterial("乙", { replace: true });
    expectIncreasing(await times("甲", "丁", "丙", "乙"));
  });

  test("1,000 changes in one millisecond stay different and close to the clock", async () => {
    const names = Array.from({ length: 1000 }, (_, index) => `m${index}`);
    await changeMaterials(async (files) => {
      for (const name of names) await files.write(`materials/${name}/material.json`, "{}");
    });
    const values = await times(...names);
    expectIncreasing(values);
    expect(values[999] - values[0]).toBeLessThan(0.01);
  });

  test("a clock that is set back does not move the times back, and a later clock is used as it is", async () => {
    await writeMaterial("甲");
    vi.setSystemTime(NOW - 3_600_000);
    await writeMaterial("乙");
    await writeMaterial("丙");
    expectIncreasing(await times("甲", "乙", "丙"));
    vi.setSystemTime(NOW + 1000);
    await writeMaterial("丁");
    expect(await times("丁")).toEqual([(NOW + 1000) / 1000]);
  });

  test("a deleted directory is not forgotten by the clock", async () => {
    await writeMaterial("甲");
    await writeMaterial("乙");
    const [newest] = await times("乙");
    await changeMaterials((files) => files.removeDirectory("materials/乙"));
    vi.setSystemTime(NOW - 1000);
    await writeMaterial("丙");
    expect((await times("丙"))[0]).toBeGreaterThan(newest);
  });
});

describe("two tabs", () => {
  async function openTab() {
    vi.resetModules();
    const tabDb = await import("../src/engine/db");
    connections.push(tabDb.closeDatabase);
    return {
      db: tabDb,
      files: (await import("../src/engine/user_files")) as unknown as Api,
      material: await import("../src/core/single_stage/material_tree"),
    };
  }
  const openTabs = async () => {
    const tabs = [await openTab(), await openTab()];
    expect(tabs[0].files.changeUserFiles).not.toBe(tabs[1].files.changeUserFiles);
    return tabs;
  };

  test.each([true, false])("change different materials at the same time (library lock: %s)", async (locked) => {
    const tabs = await openTabs();
    const order: string[] = [];
    await Promise.all(tabs.flatMap((tab, number) => Array.from({ length: 20 }, (_, index) => {
      const name = `tab${number}-${index}`;
      const change = () => tab.files.changeUserFiles(async (files) => {
        await files.write(`materials/${name}/material.json`, "{}");
        // Transactions that change the same stores run one after another, so this is their order.
        order.push(name);
      }, "kv");
      return locked ? tab.db.withLock("materials", change) : change();
    })));
    expect([...order].sort()).toEqual(tabs.flatMap((_, number) =>
      Array.from({ length: 20 }, (_, index) => `tab${number}-${index}`)).sort());
    expectIncreasing(await times(...order));
    // Both tabs read the same times.
    for (const tab of tabs) {
      expect(await Promise.all(order.map((name) => tab.files.readDirectoryTime(`materials/${name}`))))
        .toEqual(await times(...order));
    }
  });

  test("a tab with a slower clock continues after the times of the other tab", async () => {
    const tabs = await openTabs();
    for (const [index, name] of ["甲", "乙", "丙", "丁"].entries()) {
      vi.setSystemTime(index % 2 === 0 ? NOW : NOW - 60_000);
      await tabs[index % 2].files.changeUserFiles((files) => files.write(`materials/${name}/material.json`, "{}"), "kv");
    }
    expectIncreasing(await times("甲", "乙", "丙", "丁"));
  });

  test("each tab's trees save their own directories and keep the times of the others", async () => {
    await writeMaterial("甲");
    await writeMaterial("乙");
    const before = await times("甲", "乙");
    const tabs = await openTabs();
    const order: string[] = [];
    await Promise.all(tabs.map((tab, number) => tab.db.withLock("materials", async () => {
      const tree = await tab.material.MaterialTree.load("materials");
      tree.write(`materials/${["甲", "乙"][number]}/usage_stats.json`, "{}");
      await tree.commit();
      order.push(["甲", "乙"][number]);
    })));
    const after = await times(...order);
    expectIncreasing([Math.max(...before), ...after]);
  });
});

describe("files and times are saved or kept together", () => {
  const changes: Record<string, (files: Files) => Promise<void>> = {
    "write a new path": (files) => files.write("materials/新/二/x", "1"),
    "overwrite and replace": async (files) => {
      await files.write("materials/品牌/甲/material.json", "2");
      await files.write("materials/品牌/甲/material.json", "3", { replace: true });
    },
    "remove a file": (files) => files.remove("materials/品牌/甲/子/x"),
    "remove a directory": (files) => files.removeDirectory("materials/品牌"),
    "move a directory": (files) => files.moveDirectory("materials/品牌/甲", "materials/新/甲"),
  };
  const prepare = () => changeMaterials(async (files) => {
    for (const path of ["品牌/甲/material.json", "品牌/甲/子/x", "乙/material.json"]) {
      await files.write(`materials/${path}`, "1");
    }
  });

  test.each(Object.entries(changes))("an error after: %s", async (_name, change) => {
    await prepare();
    const before = await snapshot();
    await expect(changeMaterials(async (files) => {
      await change(files);
      throw new OSError("stopped");
    })).rejects.toThrow("stopped");
    expect(await snapshot()).toEqual(before);
    // The same change without the error saves both.
    await changeMaterials(change);
    const after = await snapshot();
    expect(after.files).not.toEqual(before.files);
    expect(after.kv).not.toEqual(before.kv);
  });

  test("all changes of one call are in one transaction with both stores", async () => {
    const open = vi.spyOn(IDBDatabase.prototype, "transaction");
    await changeMaterials(async (files) => {
      for (const change of Object.values(changes).slice(0, 2)) await change(files);
    });
    const writes = open.mock.calls.filter(([, mode]) => mode === "readwrite");
    expect(writes.map(([stores]) => [...[stores].flat()].sort())).toEqual([["kv", "user_files"]]);
  });

  /** The browser ends the transaction after the `count`-th change of `user_files`, as when the tab is closed. */
  function interruptAfter(count: number): () => number {
    const prototype = IDBObjectStore.prototype as unknown as Record<string, (...args: unknown[]) => IDBRequest>;
    let seen = 0;
    for (const method of ["put", "delete"] as const) {
      const original = prototype[method];
      vi.spyOn(prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        const request = original.apply(this, args);
        if (this.name === "user_files" && ++seen === count) {
          request.addEventListener("success", () => this.transaction.abort());
        }
        return request;
      });
    }
    return () => seen;
  }

  test("save, edit, usage, delete and import are interrupted", async () => {
    const { save, update, use, remove, bundle, importZip, order } = await loadLibrary();
    for (const name of ["甲", "乙", "丙"]) await save(name);
    const archive = await bundle("乙");
    await remove("乙");
    const actions: Record<string, () => Promise<unknown>> = {
      save: () => save("新", { brand: "品牌" }),
      edit: () => update("甲"),
      // A failed usage record is in the result and is not thrown, as in the original.
      usage: async () => {
        const { 甲: result } = await use("甲") as Record<string, Dict>;
        if ("error" in result) throw new OSError(result.error as string);
      },
      import: () => importZip(archive),
      delete: () => remove("丙"),
    };
    for (const [name, action] of Object.entries(actions)) {
      const [before, orderBefore] = [await snapshot(), await order()];
      const changed = interruptAfter(1);
      await expect(action(), name).rejects.toThrow();
      expect(changed(), name).toBeGreaterThan(0);
      vi.restoreAllMocks();
      expect(await snapshot(), name).toEqual(before);
      expect(await order(), name).toEqual(orderBefore);
      // It works when it is tried again, and the files and the times are saved together.
      await action();
      const after = await snapshot();
      expect(after.files, name).not.toEqual(before.files);
      if (name === "edit") expect(after.kv, name).toEqual(before.kv);
      else expect(after.kv, name).not.toEqual(before.kv);
    }
    expect(await order()).toEqual(["乙", "甲", "品牌/新"]);
  });

  test("a cancelled import saves nothing", async () => {
    const { save, remove, bundle, prepare: prepareArchive, order, sync } = await loadLibrary();
    await save("甲");
    const archive = await bundle("甲");
    await remove("甲");
    await save("乙");
    const prepared = await prepareArchive(archive);
    const [before, orderBefore] = [await snapshot(), await order()];
    await expect(sync.changeMaterialLibrary("materials", async (tree) => {
      await prepared.install(tree, "materials");
      throw new DOMException("cancelled", "AbortError");
    })).rejects.toThrow("cancelled");
    expect(await snapshot()).toEqual(before);
    expect(await order()).toEqual(orderBefore);
  });
});

describe("the kv records", () => {
  test("one value for each directory, removed together with the directory", async () => {
    await changeMaterials(async (files) => {
      await files.write("materials/品牌/甲/material.json", "{}");
      await files.write("materials/_sync/index.json", "{}");
      await files.write("lut-preset/Custom/x.npy", "1");
    });
    expect(await recordedDirectories()).toEqual(["materials/品牌", "materials/品牌/甲"]);
    for (const directory of ["materials/品牌", "materials/品牌/甲"]) {
      expect(await db.getValue(`dirmtime:${directory}`)).toBe(await api.readDirectoryTime(directory));
    }
    for (const directory of ["materials", "materials/_sync", "lut-preset", "lut-preset/Custom"]) {
      expect(await api.readDirectoryTime(directory)).toBeUndefined();
    }
    await changeMaterials((files) => files.removeDirectory("materials/品牌/甲"));
    expect(await recordedDirectories()).toEqual([]);
    expect(await api.readDirectoryTime("materials/品牌")).toBeUndefined();
  });

  test("a directory name that starts with another one is a different directory", async () => {
    for (const name of ["甲", "甲2", "甲/子"]) await writeMaterial(name);
    const [other] = await times("甲2");
    await changeMaterials((files) => files.moveDirectory("materials/甲", "materials/乙"));
    expect(await recordedDirectories()).toEqual(["materials/乙", "materials/乙/子", "materials/甲2"].sort());
    await changeMaterials((files) => files.removeDirectory("materials/乙"));
    expect(await recordedDirectories()).toEqual(["materials/甲2"]);
    expect(await times("甲2")).toEqual([other]);
  });

  // `INTERNAL_MATERIAL_ROOT_NAMES`, compared after `casefold()`.
  const OTHER_PATHS = [
    "lut-preset/Custom/x.npy", "materials_backup/x", "materials/_sync/index.json", "materials/_SYNC/x",
    "materials/_solver_cache/x.npz", "materials/_Solver_Cache/甲/material.json",
  ];

  test("other paths do not need or wait for kv", async () => {
    const open = vi.spyOn(IDBDatabase.prototype, "transaction");
    let release = false;
    let held = () => {};
    const holding = new Promise<void>((resolve) => (held = resolve));
    const holder = db.transaction("kv", "readwrite", async (tx) => {
      while (!release) {
        await tx.get("kv", "x");
        held();
      }
    });
    await holding;
    open.mockClear();
    for (const path of OTHER_PATHS) await api.changeUserFiles((files) => files.write(path, "1"));
    await api.changeUserFiles(async (files) => {
      await files.moveDirectory("lut-preset/Custom", "lut-preset/Moved");
      await files.remove("materials/_sync/index.json");
      await files.removeDirectory("materials/_solver_cache");
    });
    expect(open.mock.calls.map(([stores]) => [stores].flat())).toEqual(
      Array.from({ length: OTHER_PATHS.length + 1 }, () => ["user_files"]),
    );
    // A material does wait for it.
    let saved = false;
    const saving = writeMaterial("甲").then(() => (saved = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saved).toBe(false);
    release = true;
    await Promise.all([holder, saving]);
    expect(await recordedDirectories()).toEqual(["materials/甲"]);
  });

  test("a material change without kv is a programming error and saves nothing", async () => {
    await changeMaterials(async (files) => {
      await files.write("materials/甲/material.json", "1");
      await files.write("lut-preset/甲/x", "1");
    });
    const before = await snapshot();
    const actions: ((files: Files) => Promise<void>)[] = [
      (files) => files.write("materials/乙/material.json", "{}"),
      (files) => files.write("materials/甲/material.json", "2", { replace: true }),
      (files) => files.remove("materials/甲/material.json"),
      (files) => files.removeDirectory("materials/甲"),
      (files) => files.moveDirectory("materials/甲", "lut-preset/乙"),
      (files) => files.moveDirectory("lut-preset/甲", "materials/乙"),
    ];
    for (const action of actions) {
      const error: unknown = await api.changeUserFiles(action).then(() => null, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("kv");
      // Code that handles failed disk writes must not hide it.
      expect(error).not.toBeInstanceOf(OSError);
      expect(await snapshot()).toEqual(before);
    }
  });
});

describe("libraries saved before the records existed", () => {
  const FILES = [
    { path: "lut-preset/Custom/x.npy", mtime: 900 },
    { path: "materials/_sync/index.json", mtime: 800 },
    { path: "materials/品牌/甲/material.json", mtime: 100 },
    { path: "materials/品牌/甲/stage_A_parameters.json", mtime: 300 },
    { path: "materials/品牌/甲/子/x", mtime: 700 },
    { path: "materials/乙/material.json", mtime: 200 },
  ];
  // Own files first: the newer file in 甲/子 does not count for 甲.
  const APPROXIMATE = {
    "materials/品牌": 300, "materials/品牌/甲": 300, "materials/品牌/甲/子": 700, "materials/乙": 200,
  };

  const deleteDatabase = () => new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(db.DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error as Error);
  });

  /** A version 1 connection, like a tab with the old app. */
  async function openVersion1(): Promise<IDBDatabase> {
    await db.closeDatabase();
    await deleteDatabase();
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(db.DB_NAME, 1);
      request.onupgradeneeded = () => db.upgradeSchema(request.result, request.transaction!, 0, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error as Error);
    });
    await db.runTransaction(database, ["user_files", "kv", "contributions"], "readwrite", async (tx) => {
      for (const file of FILES) await tx.put("user_files", { ...file, blob: new Blob(["1"]), size: 1 });
      await tx.put("kv", { key: "settings", value: { theme: "dark" } });
      await tx.put("contributions", { key: "c", draft: 1 });
    });
    return database;
  }

  afterEach(async () => {
    await db.closeDatabase();
    await deleteDatabase();
  });

  test("the upgrade records approximate times once and changes nothing else", async () => {
    expect(db.DB_VERSION).toBeGreaterThan(1);
    (await openVersion1()).close();
    expect(Object.fromEntries(await Promise.all(Object.keys(APPROXIMATE)
      .map(async (directory) => [directory, await api.readDirectoryTime(directory)])))).toEqual(APPROXIMATE);
    expect(await recordedDirectories()).toEqual(Object.keys(APPROXIMATE).sort());
    expect((await userFiles.listUserFiles("")).map(({ path, mtime }) => ({ path, mtime })))
      .toEqual([...FILES].sort((a, b) => (a.path < b.path ? -1 : 1)));
    expect(await db.getValue("settings")).toEqual({ theme: "dark" });
    expect(await db.transaction("contributions", "readonly", (tx) => tx.getAll("contributions")))
      .toEqual([{ key: "c", draft: 1 }]);
    // Now the normal rules apply: an overwritten file changes its own mtime, but not its directory.
    await changeMaterials((files) => files.write("materials/乙/material.json", "2"));
    expect(await times("乙")).toEqual([200]);
    await changeMaterials((files) => files.write("materials/乙/usage_stats.json", "{}"));
    expect(await times("乙")).toEqual([NOW / 1000]);
  });

  test("an old tab stops the upgrade and cannot open the new database", async () => {
    expect(db.DB_VERSION).toBeGreaterThan(1);
    const old = await openVersion1();
    await expect(api.readDirectoryTime("materials/乙")).rejects.toBeInstanceOf(db.DatabaseBlockedError);
    // The old tab can still save its data. The upgrade includes it.
    await db.runTransaction(old, "user_files", "readwrite", (tx) =>
      tx.put("user_files", { path: "materials/丙/material.json", blob: new Blob(["1"]), size: 1, mtime: 400 }));
    expect(old.version).toBe(1);
    old.close();
    expect(await api.readDirectoryTime("materials/丙")).toBe(400);
    const error = await new Promise<unknown>((resolve) => {
      const request = indexedDB.open(db.DB_NAME, 1);
      request.onsuccess = () => {
        request.result.close();
        resolve(null);
      };
      request.onerror = () => resolve(request.error);
    });
    expect(error).toMatchObject({ name: "VersionError" });
  });
});

test("every order of the reference is covered", () => {
  // "the order of the list" and "the order after imports" compare all orders of these two groups. The third
  // group is made by the backup and restore of `api/routers/single_stage.py`, see NOT_PORTED.
  expect(Object.keys(reference).filter((key) => key.endsWith("orders")).sort())
    .toEqual(["import_orders", "orders", "restore_orders"]);
  expect(reference.restore_orders).toEqual({
    "first usage of 甲": ["甲", "乙"], "after the backup is restored": ["乙", "甲"],
  });
});
