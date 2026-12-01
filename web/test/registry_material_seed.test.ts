// SPDX-License-Identifier: AGPL-3.0-only
// Lumina-Web has no offline material collection (plan §2.2). The results and messages come from the paths of
// upstream api/material_seed.py that run when the collection file does not exist. They must be equal.
import { expect, it } from "vitest";
import {
  installMaterialSeedRevision, materialSeedCatalog, materialSeedStatus, restoreMaterialSeed,
} from "../src/api/material_seed";
import { FileNotFoundError } from "../src/engine/errors";
import { changeUserFiles, listUserFiles } from "../src/engine/user_files";

it("reports that there is no offline collection, and never changes materials", async () => {
  expect(await materialSeedStatus()).toEqual({ state: "uninitialized", available: false });
  expect(materialSeedCatalog()).toEqual({ items: [], dataset_version: null });
  const install = await installMaterialSeedRevision("mat_1", "rev_1").catch((error: unknown) => error);
  expect(install).toBeInstanceOf(FileNotFoundError);
  expect((install as Error).message).toBe("The offline material collection is unavailable");

  await changeUserFiles((files) => files.write("materials/a/material.json", "{}"));
  const restore = await restoreMaterialSeed().catch((error: unknown) => error);
  expect(restore).toBeInstanceOf(FileNotFoundError);
  expect((restore as Error).message).toBe("No material starter resource is available");
  expect(await materialSeedStatus()).toEqual({
    schema_version: 1, updated_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}\+00:00$/),
    state: "ready", reason: "no_bundled_seed", available: false,
  });
  expect((await listUserFiles("materials")).map((file) => file.path)).toEqual([
    "materials/_sync/seed.json", "materials/a/material.json",
  ]);
});
