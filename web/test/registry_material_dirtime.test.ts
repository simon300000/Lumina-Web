// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Directory times of the material library. Upstream lists saved materials by the `st_mtime_ns` of their
 * directory, newest first. The browser has no directories, so each time is a record in `material_dir_times`.
 *
 * The rules and the reference were committed before any implementation. Then a temporary implementation in
 * memory (kv records and a saved counter) was used to check the tests, and its results were seen. Later the
 * interface became simpler, and these tests were changed before they ran with the final implementation.
 * So it is not true that all rules were written before any result was seen. Removed, because the final
 * interface does not have them: `replace`, the saved counter, the kv records and the database upgrade.
 *
 * Pass criteria. None of them has a tolerance:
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
 *    - `REPLACE` is a temporary file that replaces another one. Upstream never does this in a material.
 *    - `ROUTE` is code of `api/routers/single_stage.py`, which is not ported. Its steps and orders are
 *      compared with the same changes to a `MaterialTree`. The route needs its own tests.
 *    - `NOT_REPEATED` gives the reason for every other step that is not repeated.
 *    Every step and order of the reference is either compared or in one of these lists.
 * 2. A new time is the system clock (`Date.now()`) in seconds, like the `mtime` of a file (changed from `performance.now()` by the coordinator after the first tests were written). If this is not later than the last time
 *    of the same thread, it is the last time + 1e-6. So directories that are changed one after another in one
 *    thread, also within one moment, have strictly increasing times, in the order of the changes.
 *    Threads (tabs) do not share the last time. If their clocks agree and continue, the order is that of the
 *    changes. If not, the times are those of their clocks. This is a known limit.
 * 3. Files and times are in one transaction. After an error, a cancellation, or a transaction that is aborted
 *    at any of its writes, every record of `user_files`, `material_dir_times` and `kv` is exactly as before.
 * 4. Callers do not name the store of the times, and no change waits for another transaction that holds `kv`.
 * 5. After each test, exactly the directories with files that keep a time have a record.
 * 6. If a record is missing, the time is the newest `mtime` of all files below the directory. This is only for
 *    recovery and is not upstream's time. The database stays at version 1.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Dict } from "../src/core/single_stage/python_support";
import { MaterialTree, copyTree } from "../src/core/single_stage/material_tree";
import * as db from "../src/engine/db";
import { FileNotFoundError, OSError } from "../src/engine/errors";
import * as userFiles from "../src/engine/user_files";
import { pyJsonLoads } from "../src/lib/python_json";
import { writeZip } from "../src/lib/zip";

type Files = userFiles.UserFileChanges;

const changeMaterials = (fn: (files: Files) => Promise<void>): Promise<void> => userFiles.changeUserFiles(fn);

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
const REPLACE = ["replace in the subdirectory"];
/** See the file comment. "a restored backup" and "a new material that is removed again" compare these steps. */
const ROUTE = [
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
const SKIPPED = [...EMPTY_DIRECTORIES, ...REPLACE, ...ROUTE, ...NOT_REPEATED];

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
  const read = async () => Promise.all(directories.map((name) => userFiles.readDirectoryTime(`materials/${name}`)));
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
async function compareSteps(
  group: Step[], names: string[], action: () => Promise<unknown>, only?: string[],
): Promise<void> {
  const steps = names.map((name) => {
    const step = group.find((item) => item.name === name);
    if (step === undefined) throw new Error(`The reference has no step "${name}"`);
    return step;
  });
  const directories = only ?? Object.keys(steps[0].directories).filter(hasRecord);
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

/** Every record of the three stores. Nothing is left out. */
async function snapshot() {
  const saved = await db.transaction(["user_files", "material_dir_times", "kv"], "readonly", async (tx) => ({
    files: await tx.getAll<userFiles.UserFile>("user_files"),
    directoryTimes: await tx.getAll<{ path: string; time: number }>("material_dir_times"),
    kv: await tx.getAll("kv"),
  }));
  return {
    ...saved,
    files: await Promise.all(saved.files.map(async ({ blob, ...file }) => ({ ...file, text: await blob.text() }))),
  };
}

const recordedDirectories = async (): Promise<string[]> =>
  (await snapshot()).directoryTimes.map(({ path }) => path).sort();

/** Exactly the directories with files that keep a time have a record. */
async function expectConsistent(): Promise<void> {
  const { files, directoryTimes } = await snapshot();
  const expected = new Set<string>();
  for (const { path } of files) {
    const parts = path.split("/");
    if (parts[0] !== "materials" || /^_(sync|solver_cache)$/i.test(parts[1].replace("ſ", "s"))) continue;
    for (let length = 2; length < parts.length; length++) expected.add(parts.slice(0, length).join("/"));
  }
  expect(directoryTimes.map(({ path }) => path).sort()).toEqual([...expected].sort());
  for (const { time } of directoryTimes) expect(time).toEqual(expect.any(Number));
}

const NOW = 1_700_000_000_123;

/**
 * The high resolution clock, for all copies of the modules. It stops, so all changes of a test are at the same
 * moment, unless the test moves the clock or lets each reading add `tick` milliseconds. Each test starts one
 * day after the one before, because the last time stays in the module.
 */
const clock = { timeOrigin: 1_800_000_000_000.25, elapsed: 0, tick: 0 };
const clockSeconds = (): number => (clock.timeOrigin + clock.elapsed) / 1000;

async function times(...directories: string[]): Promise<number[]> {
  return Promise.all(directories.map(async (directory) => {
    const time = await userFiles.readDirectoryTime(`materials/${directory}`);
    expect(time, directory).toEqual(expect.any(Number));
    return time!;
  }));
}

/** Every time is later than the one before. */
function expectIncreasing(values: number[]): void {
  for (let index = 1; index < values.length; index++) expect(values[index]).toBeGreaterThan(values[index - 1]);
}

beforeEach(async () => {
  Object.assign(clock, { timeOrigin: clock.timeOrigin + 86_400_000, elapsed: 5000.5, tick: 0 });
  // The system clock (`Date.now()`), also with the fractions of a millisecond that the tests use.
  vi.spyOn(Date, "now").mockImplementation(() => {
    clock.elapsed += clock.tick;
    return clock.timeOrigin + clock.elapsed;
  });
  vi.stubGlobal("fetch", () => Promise.reject(new Error("These tests do not use the network")));
  await db.transaction(["user_files", "material_dir_times", "kv", "catalog_cache"], "readwrite", async (tx) => {
    for (const store of ["user_files", "material_dir_times", "kv", "catalog_cache"] as const) {
      for (const key of await tx.getAllKeys(store)) await tx.delete(store, key);
    }
  });
});

/** For the tests of libraries without records. */
let recordsMissing = false;
/** Connections of other copies of `engine/db.ts`. */
let connections: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const close of connections) await close();
  connections = [];
  if (!recordsMissing) await expectConsistent();
  recordsMissing = false;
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
const writeMaterial = (directory: string): Promise<void> =>
  changeMaterials((files) => files.write(`materials/${directory}/material.json`, "{}"));

describe("changes to files and directories, compared with the original", () => {
  test("plain operations", async () => {
    const [brand, material, sub] = ["materials/品牌", "materials/品牌/甲", "materials/品牌/甲/子"];
    const actions: [string[], (files: Files) => Promise<void>][] = [
      [["mkdir -p of two new levels", "mkdir -p of existing directories", "new file"],
        (files) => files.write(`${material}/material.json`, "{}")],
      [["new file in a new subdirectory"], (files) => files.write(`${sub}/x`, "1")],
      [["second new file in the subdirectory"], (files) => files.write(`${sub}/y`, "1")],
      [["overwrite in the subdirectory"], (files) => files.write(`${sub}/y`, "2")],
      [["overwrite with open('w')"], (files) => files.write(`${material}/material.json`, "")],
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
    expect(await userFiles.readDirectoryTime("materials/missing")).toBeUndefined();
  });
});

describe("directory names", () => {
  // Names that a pattern or a range without "/" could confuse. The two "é" are different strings.
  const NAMES = ["a", "ab", "a%", "a_", "a_b", "a-b", "a.b", "a b", "a0", "A", "%", "_", "甲", "甲2", "é", "e\u0301", "😀", "😀a", "\uffee"];

  test.each(NAMES)("only %j and its subdirectories are moved and removed", async (name) => {
    for (const directory of NAMES) {
      await changeMaterials(async (files) => {
        await files.write(`materials/${directory}/material.json`, "{}");
        await files.write(`materials/${directory}/子/${name}/x`, "1");
      });
    }
    const of = (data: Awaited<ReturnType<typeof snapshot>>, directory: string) => ({
      files: data.files.filter(({ path }) => path.startsWith(`materials/${directory}/`)),
      directoryTimes: data.directoryTimes.filter(({ path }) => `${path}/`.startsWith(`materials/${directory}/`)),
    });
    const expectOthers = async (before: Awaited<ReturnType<typeof snapshot>>) => {
      const after = await snapshot();
      for (const other of NAMES.filter((item) => item !== name)) {
        expect(of(after, other).directoryTimes).toHaveLength(3);
        expect(of(after, other)).toEqual(of(before, other));
      }
    };
    const before = await snapshot();
    await changeMaterials((files) => files.moveDirectory(`materials/${name}`, "materials/moved"));
    await expectOthers(before);
    expect(of(await snapshot(), name)).toEqual({ files: [], directoryTimes: [] });
    expect(of(await snapshot(), "moved").directoryTimes.map(({ time }) => time))
      .toEqual(of(before, name).directoryTimes.map(({ time }) => time));
    await changeMaterials((files) => files.moveDirectory("materials/moved", `materials/${name}`));
    expect(await snapshot()).toEqual(before);
    await changeMaterials((files) => files.removeDirectory(`materials/${name}`));
    await expectOthers(before);
    expect(of(await snapshot(), name)).toEqual({ files: [], directoryTimes: [] });
    for (const directory of NAMES) {
      if (directory !== name) await changeMaterials((files) => files.remove(`materials/${directory}/子/${name}/x`));
    }
    expect((await recordedDirectories())).toEqual(
      NAMES.filter((item) => item !== name).map((item) => `materials/${item}`).sort());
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
      clock.elapsed += 50;
      await use("丙");
      clock.elapsed += 50;
      const installStarted = clockSeconds();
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

describe("changes to a MaterialTree", () => {
  const changeTree = (change: (tree: MaterialTree) => Promise<void> | void): Promise<void> =>
    db.withLock("materials", async () => {
      const tree = await MaterialTree.load("materials");
      await change(tree);
      await tree.commit();
    });

  /** The changes of `_create_material_directory_backup` and `_restore_material_directory_backup`. */
  async function createBackup(directory: string): Promise<() => Promise<void>> {
    const backup = new MaterialTree();
    await copyTree(await MaterialTree.load("materials"), directory, backup, "material");
    return () => changeTree(async (tree) => {
      tree.remove(directory);
      await copyTree(backup, "material", tree, directory);
    });
  }

  test("a restored backup", async () => {
    const { save, use, order } = await loadLibrary();
    await save("甲");
    await save("乙", { brand: "品牌" });
    await changeMaterials((files) => files.write("materials/品牌/乙/子/x", "1"));
    const [subdirectory] = await times("品牌/乙/子");
    const files = async () => (await snapshot()).files.filter(({ path }) => path.startsWith("materials/品牌/"));
    const filesBefore = await files();
    await compareSteps(reference.writers, [ROUTE[0]], async () => {
      const restore = await createBackup("materials/品牌/乙");
      await save("乙", { existingDirectoryName: "品牌/乙" });
      await changeMaterials(async (changes) => {
        await changes.write("materials/品牌/乙/新", "1");
        await changes.write("materials/品牌/乙/子/y", "1");
      });
      expect((await times("品牌/乙/子"))[0]).toBeGreaterThan(subdirectory);
      await restore();
    });
    expect(await times("品牌/乙/子")).toEqual([subdirectory]);
    expect(await files()).toEqual(filesBefore);

    const orders: Record<string, string[]> = {};
    await changeMaterials((changes) => changes.removeDirectory("materials/品牌"));
    await save("乙");
    const restore = await createBackup("materials/甲");
    await use("甲");
    orders["first usage of 甲"] = await order();
    await restore();
    orders["after the backup is restored"] = await order();
    expect(orders).toEqual(reference.restore_orders);
  });

  test("a new material that is removed again", async () => {
    const { save } = await loadLibrary();
    const { pruneEmptyParents } = await import("../src/core/single_stage/material_files");
    await save("甲");
    await compareSteps(reference.writers, [ROUTE[1]], async () => {
      await save("丁", { brand: "新品牌" });
      await changeTree((tree) => {
        tree.remove("materials/新品牌/丁");
        pruneEmptyParents(tree, "materials/新品牌", "materials");
      });
    }, ["甲", "新品牌", "新品牌/丁"]);
  });

  test("one commit keeps the times and the order of its changes, and not the time of the commit", async () => {
    for (const name of ["甲", "乙", "丙"]) await writeMaterial(name);
    clock.elapsed += 50;
    let changed = 0;
    await changeTree((tree) => {
      // This is neither the order of the paths nor that of the first changes.
      for (const name of ["乙", "丙", "甲"]) tree.write(`materials/${name}/x`, "1");
      tree.mkdir("materials/丁");
      tree.write("materials/丁/material.json", "{}");
      tree.write("materials/乙/y", "1");
      tree.write("materials/丙/x", "overwritten");
      changed = clockSeconds();
      clock.elapsed += 50;
    });
    const values = await times("丙", "甲", "丁", "乙");
    expectIncreasing([changed - 0.001, ...values, clockSeconds() - 0.001]);
  });

  test("a file that is removed and created again in one commit changes its directory", async () => {
    await writeMaterial("品牌/甲");
    const [brand, before] = await times("品牌", "品牌/甲");
    await changeTree((tree) => {
      tree.remove("materials/品牌/甲/material.json");
      tree.write("materials/品牌/甲/material.json", "{}");
    });
    const [brandAfter, after] = await times("品牌", "品牌/甲");
    expect(after).toBeGreaterThan(before);
    expect(brandAfter).toBe(brand);
  });

  test("a tree that is committed several times, without changes and after an error", async () => {
    await writeMaterial("品牌/甲");
    const tree = await MaterialTree.load("materials");
    const before = await snapshot();
    await tree.commit();
    expect(await snapshot()).toEqual(before);
    tree.write("materials/品牌/甲/x", "1");
    await tree.commit();
    const [first] = await times("品牌/甲");
    tree.write("materials/品牌/甲/x", "2");
    await tree.commit();
    expect(await times("品牌/甲")).toEqual([first]);
    tree.remove("materials/品牌/甲");
    tree.write("materials/品牌/y", "1");
    const committed = await snapshot();
    vi.spyOn(userFiles.UserFileChanges.prototype, "setDirectoryTime").mockRejectedValueOnce(new OSError("stopped"));
    await expect(tree.commit()).rejects.toThrow("stopped");
    expect(await snapshot()).toEqual(committed);
    await tree.commit();
    expect(await recordedDirectories()).toEqual(["materials/品牌"]);
  });
});

describe("time values", () => {
  test("changes at the same moment keep their order", async () => {
    for (const name of ["乙", "甲"]) await writeMaterial(name);
    await changeMaterials(async (files) => {
      for (const name of ["丁", "丙"]) await files.write(`materials/${name}/material.json`, "{}");
    });
    const values = await times("乙", "甲", "丁", "丙");
    expect(values[0]).toBe(clockSeconds());
    expectIncreasing(values);
    // A change of the oldest directory makes it the newest one.
    await changeMaterials((files) => files.write("materials/乙/usage_stats.json", "{}"));
    expectIncreasing(await times("甲", "丁", "丙", "乙"));
  });

  test("1,000 changes at one moment stay different and close to the clock", async () => {
    const names = Array.from({ length: 1000 }, (_, index) => `m${index}`);
    await changeMaterials(async (files) => {
      for (const name of names) await files.write(`materials/${name}/material.json`, "{}");
    });
    const values = await times(...names);
    expectIncreasing(values);
    expect(values[999] - values[0]).toBeLessThan(0.01);
  });

  test("a clock that goes back does not move the times back, and a later clock is used as it is", async () => {
    await writeMaterial("甲");
    clock.elapsed -= 4000;
    await writeMaterial("乙");
    await writeMaterial("丙");
    expectIncreasing(await times("甲", "乙", "丙"));
    clock.elapsed += 8000;
    await writeMaterial("丁");
    expect(await times("丁")).toEqual([clockSeconds()]);
    clock.elapsed += 0.5;
    await writeMaterial("戊");
    expect(await times("戊")).toEqual([clockSeconds()]);
  });

  test("a deleted directory is not forgotten by the clock", async () => {
    await writeMaterial("甲");
    await writeMaterial("乙");
    const [newest] = await times("乙");
    await changeMaterials((files) => files.removeDirectory("materials/乙"));
    clock.elapsed -= 1000;
    await writeMaterial("丙");
    expect((await times("丙"))[0]).toBeGreaterThan(newest);
  });

  test("a time that is set is kept until the next change", async () => {
    await writeMaterial("品牌/甲");
    const [brand] = await times("品牌");
    await changeMaterials(async (files) => {
      await files.write("materials/品牌/甲/x", "1");
      await files.setDirectoryTime("materials/品牌/甲", 12.5);
      await files.write("materials/品牌/甲/x", "2");
    });
    expect(await times("品牌", "品牌/甲")).toEqual([brand, 12.5]);
    await writeMaterial("品牌/甲/子");
    expect((await times("品牌/甲"))[0]).toBeGreaterThan(brand);
    const before = await snapshot();
    for (const missing of ["materials/品牌/乙", "materials/品"]) {
      await expect(changeMaterials((files) => files.setDirectoryTime(missing, 1))).rejects.toBeInstanceOf(FileNotFoundError);
    }
    // These directories keep no time.
    await changeMaterials(async (files) => {
      for (const path of ["materials", "materials/_sync", "lut-preset/x"]) await files.setDirectoryTime(path, 1);
    });
    expect(await snapshot()).toEqual(before);
  });
});

// Tabs are separate copies of the modules in one thread, with the same IndexedDB (in memory) and the same Web
// Locks. They are not real tabs or workers, and they read the same clock.
describe("two tabs", () => {
  async function openTab() {
    vi.resetModules();
    const tabDb = await import("../src/engine/db");
    connections.push(tabDb.closeDatabase);
    return {
      db: tabDb,
      files: await import("../src/engine/user_files"),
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
    clock.tick = 0.01;
    const order: string[] = [];
    await Promise.all(tabs.flatMap((tab, number) => Array.from({ length: 20 }, (_, index) => {
      const name = `tab${number}-${index}`;
      const change = () => tab.files.changeUserFiles(async (files) => {
        await files.write(`materials/${name}/material.json`, "{}");
        // Transactions that change the same stores run one after another, so this is their order.
        order.push(name);
      });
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

  // The limit of rule 2.
  test("tabs with the same or different clocks only keep their own order", async () => {
    const tabs = await openTabs();
    const save = async (tab: number, name: string) => {
      await tabs[tab].files.changeUserFiles((files) => files.write(`materials/${name}/material.json`, "{}"));
      return (await times(name))[0];
    };
    const now = clockSeconds();
    expect([await save(0, "甲"), await save(1, "乙")]).toEqual([now, now]);
    expectIncreasing([now, await save(0, "丙")]);
    expectIncreasing([now, await save(1, "丁")]);
    const { elapsed } = clock;
    clock.elapsed += 3000;
    const later = await save(0, "戊");
    clock.elapsed = elapsed;
    expect(await save(1, "己")).toBeLessThan(later);
    expect(await save(0, "庚")).toBeGreaterThan(later);
  });

  test("an import in one tab has the time of its preparation, before a later change in another tab", async () => {
    const { save, remove, bundle, prepare, order, sync } = await loadLibrary();
    await save("甲");
    const archive = await bundle("甲");
    await remove("甲");
    await save("乙");
    clock.tick = 0.01;
    const prepared = await prepare(archive);
    const before = await snapshot();
    // Preparing saves nothing, so an import that never continues leaves nothing behind.
    const [tab] = await openTabs();
    expect(await snapshot()).toEqual(before);
    await tab.db.withLock("materials", () => tab.files.changeUserFiles((files) =>
      files.write("materials/乙/usage_stats.json", "{}")));
    await sync.changeMaterialLibrary("materials", (tree) => prepared.install(tree, "materials"));
    expect(await order()).toEqual(["乙", "甲"]);
  });

  test("each tab's trees save their own directories and keep the times of the others", async () => {
    await writeMaterial("甲");
    await writeMaterial("乙");
    const before = await times("甲", "乙");
    const tabs = await openTabs();
    clock.elapsed += 1;
    clock.tick = 0.01;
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
    "overwrite, add and set a time": async (files) => {
      await files.write("materials/品牌/甲/material.json", "2");
      await files.write("materials/品牌/甲/y", "3");
      await files.setDirectoryTime("materials/品牌/甲", 1);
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
    expect(after.directoryTimes).not.toEqual(before.directoryTimes);
  });

  test("all changes of one call are in one transaction with both stores", async () => {
    const open = vi.spyOn(IDBDatabase.prototype, "transaction");
    await changeMaterials(async (files) => {
      for (const change of Object.values(changes).slice(0, 2)) await change(files);
    });
    const writes = open.mock.calls.filter(([, mode]) => mode === "readwrite");
    expect(writes.map(([stores]) => [...[stores].flat()].sort())).toEqual([["material_dir_times", "user_files"]]);
  });

  /** The browser ends the transaction after its `count`-th change of any store, as when the tab is closed. */
  function interruptAfter(count: number): () => string[] {
    const prototype = IDBObjectStore.prototype as unknown as Record<string, (...args: unknown[]) => IDBRequest>;
    const seen: string[] = [];
    for (const method of ["put", "delete"] as const) {
      const original = prototype[method];
      vi.spyOn(prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        const request = original.apply(this, args);
        // Log lines are saved in their own transactions.
        if (this.name !== "logs" && seen.push(this.name) === count) {
          request.addEventListener("success", () => this.transaction.abort());
        }
        return request;
      });
    }
    return () => seen;
  }

  test.each(Object.entries(changes))("a transaction that ends at any write: %s", async (_name, change) => {
    await prepare();
    const before = await snapshot();
    for (let count = 1; ; count++) {
      const changed = interruptAfter(count);
      const error: unknown = await changeMaterials(change).then(() => null, (reason: unknown) => reason);
      vi.restoreAllMocks();
      if (changed().length < count) {
        expect(error).toBeNull();
        expect(new Set(changed())).toEqual(new Set(["user_files", "material_dir_times"]));
        break;
      }
      expect(error).toBeInstanceOf(Error);
      expect(await snapshot()).toEqual(before);
    }
  });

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
      let changed: string[] = [];
      for (let count = 1; ; count++) {
        const changes = interruptAfter(count);
        const error: unknown = await action().then(() => null, (reason: unknown) => reason);
        vi.restoreAllMocks();
        changed = changes();
        // It works when no write is left to interrupt, and the files and the times are saved together.
        if (changed.length < count) {
          expect(error, name).toBeNull();
          break;
        }
        expect(error, name).toBeInstanceOf(Error);
        expect(await snapshot(), name).toEqual(before);
        expect(await order(), name).toEqual(orderBefore);
      }
      expect(changed, name).toContain("user_files");
      const after = await snapshot();
      expect(after.files, name).not.toEqual(before.files);
      if (name === "edit") expect(after.directoryTimes, name).toEqual(before.directoryTimes);
      else expect(after.directoryTimes, name).not.toEqual(before.directoryTimes);
      expect(after.kv, name).toEqual(before.kv);
      await expectConsistent();
    }
    expect(await order()).toEqual(["乙", "甲", "品牌/新"]);
  }, 60_000); // Every write is interrupted once, and each time the whole list is read again.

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

describe("the records", () => {
  test("one value for each directory, removed together with the directory", async () => {
    await changeMaterials(async (files) => {
      await files.write("materials/品牌/甲/material.json", "{}");
      await files.write("materials/_sync/index.json", "{}");
      await files.write("lut-preset/Custom/x.npy", "1");
    });
    expect(await recordedDirectories()).toEqual(["materials/品牌", "materials/品牌/甲"]);
    for (const { path, time } of (await snapshot()).directoryTimes) {
      expect(await userFiles.readDirectoryTime(path)).toBe(time);
    }
    for (const directory of ["materials", "materials/_sync", "lut-preset", "lut-preset/Custom"]) {
      expect(await userFiles.readDirectoryTime(directory)).toBeUndefined();
    }
    await changeMaterials((files) => files.removeDirectory("materials/品牌/甲"));
    expect(await recordedDirectories()).toEqual([]);
    expect(await userFiles.readDirectoryTime("materials/品牌")).toBeUndefined();
  });

  // `INTERNAL_MATERIAL_ROOT_NAMES`, compared after `casefold()`.
  const OTHER_PATHS = [
    "lut-preset/Custom/x.npy", "materials_backup/x/y", "materials/material.json", "materials/_sync/index.json",
    "materials/_SYNC/x", "materials/_ſync/x", "materials/_solver_cache/x.npz",
    "materials/_Solver_Cache/甲/material.json",
  ];

  test("other paths have no record, and no change waits for kv", async () => {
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
    for (const path of OTHER_PATHS) await changeMaterials((files) => files.write(path, "1"));
    expect(await userFiles.listUserFiles("")).toHaveLength(OTHER_PATHS.length);
    await changeMaterials(async (files) => {
      await files.moveDirectory("lut-preset/Custom", "lut-preset/Moved");
      await files.remove("materials/_sync/index.json");
      await files.removeDirectory("materials/_solver_cache");
    });
    expect(await db.transaction("material_dir_times", "readonly", (tx) => tx.getAll("material_dir_times"))).toEqual([]);
    await writeMaterial("甲");
    const writes = open.mock.calls.filter(([, mode]) => mode === "readwrite");
    expect(writes.map(([stores]) => [...[stores].flat()].sort())).toEqual(
      Array.from({ length: OTHER_PATHS.length + 2 }, () => ["material_dir_times", "user_files"]),
    );
    release = true;
    await holder;
    expect(await recordedDirectories()).toEqual(["materials/甲"]);
  });

  test("internal names below a material are normal directories", async () => {
    for (const name of ["甲/_sync", "甲/_solver_cache/x", "甲/_SYNC", "_sync2", "_syn"]) await writeMaterial(name);
    expect(await recordedDirectories()).toEqual([
      "甲", "甲/_sync", "甲/_solver_cache", "甲/_solver_cache/x", "甲/_SYNC", "_sync2", "_syn",
    ].map((name) => `materials/${name}`).sort());
  });

  test("directories that are moved out of and into the directories with records", async () => {
    await changeMaterials(async (files) => {
      await files.write("materials/品牌/甲/material.json", "1", 100);
      await files.write("materials/品牌/甲/子/x", "1", 300);
    });
    await changeMaterials((files) => files.moveDirectory("materials/品牌/甲", "lut-preset/甲"));
    expect(await recordedDirectories()).toEqual([]);
    await changeMaterials((files) => files.moveDirectory("lut-preset/甲", "materials/新/乙"));
    // The times of the moved directories were not kept, so they are the newest file times.
    expect(await times("新/乙", "新/乙/子")).toEqual([300, 300]);
    expect(await times("新")).toEqual([expect.closeTo(clockSeconds(), 3)]);
  });

  test("the whole library can be removed", async () => {
    await writeMaterial("品牌/甲");
    await changeMaterials((files) => files.removeDirectory("materials"));
    expect(await snapshot()).toEqual({ files: [], directoryTimes: [], kv: [] });
  });
});

describe("libraries without records (recovery)", () => {
  const FILES = [
    { path: "lut-preset/Custom/x.npy", mtime: 900 },
    { path: "materials/_sync/index.json", mtime: 800 },
    { path: "materials/乙/material.json", mtime: 200 },
    { path: "materials/品牌/甲/material.json", mtime: 100 },
    { path: "materials/品牌/甲/stage_A_parameters.json", mtime: 300 },
    { path: "materials/品牌/甲/子/x", mtime: 700 },
  ];
  // The newest file below each directory. This is not upstream's time.
  const FALLBACK = {
    "materials/乙": 200, "materials/品牌": 700, "materials/品牌/甲": 700, "materials/品牌/甲/子": 700,
  };

  beforeEach(async () => {
    recordsMissing = true;
    await db.transaction("user_files", "readwrite", async (tx) => {
      for (const file of FILES) await tx.put("user_files", { ...file, blob: new Blob(["1"]), size: 1 });
    });
  });

  test("the time is the newest file time, and reading changes nothing", async () => {
    expect(db.DB_VERSION).toBe(1);
    const before = await snapshot();
    for (const [directory, time] of Object.entries(FALLBACK)) {
      expect(await userFiles.readDirectoryTime(directory)).toBe(time);
    }
    const { files, directoryTimes } = await userFiles.readUserDirectory("materials/品牌");
    expect(files.map(({ path }) => path)).toEqual(FILES.slice(3).map(({ path }) => path));
    expect(Object.fromEntries(directoryTimes)).toEqual(
      Object.fromEntries(Object.entries(FALLBACK).filter(([path]) => path.startsWith("materials/品牌"))));
    for (const directory of ["materials", "materials/_sync", "lut-preset/Custom", "materials/品"]) {
      expect(await userFiles.readDirectoryTime(directory)).toBeUndefined();
    }
    expect((await MaterialTree.load("materials")).directoryTime("materials/品牌/甲")).toBe(700);
    expect(await snapshot()).toEqual(before);
  });

  test("a change records only the directories that it changes", async () => {
    await changeMaterials((files) => files.write("materials/品牌/甲/usage_stats.json", "{}"));
    expect(await snapshot()).toMatchObject({
      directoryTimes: [{ path: "materials/品牌/甲", time: clockSeconds() }],
    });
    expect(await times("乙")).toEqual([200]);
    await changeMaterials((files) => files.moveDirectory("materials/品牌/甲", "materials/丙"));
    expect(await times("丙", "丙/子")).toEqual([clockSeconds(), 700]);
    expect(await recordedDirectories()).toEqual(["materials/丙", "materials/丙/子"]);
    const tree = await MaterialTree.load("materials");
    tree.write("materials/乙/x", "1");
    await tree.commit();
    expect(await recordedDirectories()).toEqual(["materials/丙", "materials/丙/子", "materials/乙"]);
  });
});

test("every order of the reference is covered", () => {
  // "the order of the list", "the order after imports" and "a restored backup" compare all orders of the groups.
  expect(Object.keys(reference).filter((key) => key.endsWith("orders")).sort())
    .toEqual(["import_orders", "orders", "restore_orders"]);
});
