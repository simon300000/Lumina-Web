// SPDX-License-Identifier: AGPL-3.0-only
// Interrupted changes, full storage and several tabs. These depend on the browser and have no reference.
//
// Rules, written before any result was seen:
// - If any write of a change fails, every record must be as before: the files (with `_sync/index.json`), the
//   directory times and `kv`.
// - Two tabs that install the same package at the same time save it once. Different packages are both saved.
// - A change that cannot get the library lock in time fails with `MaterialSyncBusyError` and HTTP 409.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toHttpException } from "../src/api/errors";
import { handleRequest } from "../src/api/app";
import { MaterialSyncBusyError } from "../src/core/errors";
import { recordMaterialUsage } from "../src/core/single_stage";
import * as library from "../src/core/single_stage/material_library";
import * as materialSync from "../src/core/single_stage/material_sync";
import type { Dict } from "../src/core/single_stage/python_support";
import { StorageQuotaError, Transaction, withLock } from "../src/engine/db";
import { OSError } from "../src/engine/errors";
import {
  START, archive, connectReferencePorts, installFetch, readLibrary, readSavedData, resetData,
} from "./registry_material_support";

const DIRECTORY = "瑞贝思/PLA 白";
const install = (name: string, owner = library) =>
  owner.importSavedStageAMaterialArchives({ archiveBytes: archive(name) });

/** Every change that writes several files or the index. A rollback only writes the index, like upstream. */
const CHANGES: Record<string, () => Promise<unknown>> = {
  install: () => install("two"),
  update: () => install("ok_rev2"),
  rollback: () => materialSync.rollbackMaterialSyncRevision({ materialId: "mat_1", revisionId: "rev_1" }),
  delete: () => library.deleteSavedStageAMaterialArchive({ directoryName: DIRECTORY }),
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  connectReferencePorts();
  installFetch();
});

beforeEach(async () => {
  vi.setSystemTime(START + 1000);
  await resetData();
  await install("ok");
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Make one database write fail, and return how many writes there were. */
function failWrite(failAt: number, error: () => Error): { count: () => number; restore: () => void } {
  let count = 0;
  const put = Transaction.prototype.put;
  const remove = Transaction.prototype.delete;
  const check = (store: string) => {
    if (store !== "user_files" && store !== "material_dir_times") return;
    count += 1;
    if (count === failAt) throw error();
  };
  const spies = [
    vi.spyOn(Transaction.prototype, "put").mockImplementation(async function (this: Transaction, store, value) {
      check(store);
      return put.call(this, store, value);
    }),
    vi.spyOn(Transaction.prototype, "delete").mockImplementation(async function (this: Transaction, store, key) {
      check(store);
      return remove.call(this, store, key);
    }),
  ];
  return { count: () => count, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

describe("interrupted changes", () => {
  for (const [name, change] of Object.entries(CHANGES)) {
    it(`${name}: a failure at any write keeps every file`, async () => {
      if (name === "rollback") await install("ok_rev2");
      const before = await readSavedData();
      let writes = 0;
      for (let failAt = 1; ; failAt++) {
        const failure = failWrite(failAt, () => new OSError("interrupted"));
        try {
          await change();
          writes = failure.count();
          break;
        } catch (error) {
          expect((error as Error).message).toBe("interrupted");
        } finally {
          failure.restore();
        }
        expect(await readSavedData()).toEqual(before);
      }
      expect(writes).toBeGreaterThanOrEqual(name === "rollback" ? 1 : 2);
      expect(await readSavedData()).not.toEqual(before);
    });
  }

  it("a failed check of a later package keeps every file", async () => {
    const before = await readSavedData();
    await expect(install("manifest_package_record_hash")).rejects.toThrow("hash mismatch");
    expect(await readSavedData()).toEqual(before);
  });
});

describe("full storage", () => {
  const quotaError = () => new StorageQuotaError(28, "No space left on device");

  it("keeps every file and reports the error", async () => {
    const before = await readSavedData();
    for (const change of [CHANGES.install, CHANGES.update]) {
      const failure = failWrite(3, quotaError);
      await expect(change()).rejects.toBeInstanceOf(StorageQuotaError);
      failure.restore();
      expect(await readSavedData()).toEqual(before);
    }
  });

  it("answers an upload like any other storage error", async () => {
    const before = await readSavedData();
    const failure = failWrite(2, quotaError);
    const response = await handleRequest({
      method: "POST",
      path: "/api/material-sync/install",
      query: new URLSearchParams(),
      headers: new Headers(),
      body: { kind: "form", entries: [["archive", new File([archive("two")], "a.zip")]] },
      signal: new AbortController().signal,
    });
    failure.restore();
    expect(response.status).toBe(422);
    expect(JSON.parse(response.body as string)).toEqual({
      detail: "Material package install failed. Check the material package and try again.",
    });
    expect(await readSavedData()).toEqual(before);
  });

  it("does not make a conversion fail when usage cannot be saved", async () => {
    const before = await readSavedData();
    const failure = failWrite(1, quotaError);
    const results = await recordMaterialUsage([DIRECTORY], "4-Color");
    failure.restore();
    expect(results).toEqual({ [DIRECTORY]: { error: "write_failed: [Errno 28] No space left on device" } });
    expect(await readSavedData()).toEqual(before);
  });
});

describe("several tabs", () => {
  /** Load the modules again, like another tab. The database and the Web Locks stay the same. */
  async function openTab(): Promise<typeof library> {
    vi.resetModules();
    const support = await import("./registry_material_support");
    support.connectReferencePorts();
    return import("../src/core/single_stage/material_library");
  }

  it("installs the same package once", async () => {
    await resetData();
    const otherTab = await openTab();
    expect(otherTab).not.toBe(library);
    const results = await Promise.all([install("ok"), install("ok", otherTab), install("ok"), install("ok", otherTab)]);
    expect(results.map((result) => result.imported_materials.length).sort()).toEqual([0, 0, 0, 1]);
    expect(Object.keys(await readLibrary())).toEqual([
      "materials/_sync/index.json",
      `materials/${DIRECTORY}/material.json`,
      `materials/${DIRECTORY}/stage_A_parameters.json`,
    ]);
  });

  it("keeps different packages that are installed together", async () => {
    await resetData();
    const otherTab = await openTab();
    await Promise.all([install("ok"), install("two", otherTab), recordMaterialUsage([DIRECTORY], "a")]);
    const index = JSON.parse((await readLibrary())["materials/_sync/index.json"] as string) as Dict;
    expect(Object.keys(index.installed as Dict).sort()).toEqual(["mat_1", "mat_2"]);
    const directories = Object.keys(await readLibrary()).filter((path) => path.endsWith("/material.json"));
    expect(directories).toEqual(["materials/Other/PETG/material.json", `materials/${DIRECTORY}/material.json`]);
  });

  it("reports that the library is busy", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const started = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = withLock("materials", () => {
      locked();
      return released;
    });
    await started;
    const change = vi.fn(() => Promise.resolve());
    const error: unknown = await materialSync.withMaterialSyncLock(change, 20).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MaterialSyncBusyError);
    expect(change).not.toHaveBeenCalled();
    const response = toHttpException(error, "Material sync");
    expect([response.status_code, (response.detail as Dict).code]).toEqual([409, "material_sync_busy"]);
    release();
    await holder;

    // After the lock is free, changes work again. A change may take longer than the waiting time.
    await materialSync.withMaterialSyncLock(() => new Promise((resolve) => {
      setTimeout(resolve, 40);
    }), 20);
    await materialSync.withMaterialSyncLock(change, 20);
    expect(change).toHaveBeenCalledOnce();
  });
});
