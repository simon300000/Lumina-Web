// SPDX-License-Identifier: AGPL-3.0-only
// Lumina-Web has no offline material collection (plan §2.2). The results and messages come from the paths of
// upstream api/material_seed.py that run when the collection file does not exist. They must be equal.
import { expect, it } from "vitest";
import {
  installMaterialSeedRevision, materialSeedCatalog, materialSeedStatus, restoreMaterialSeed,
} from "../src/api/material_seed";
import { setResourceSeed } from "../src/api/services/lut_registry_ports";
import type { Dict } from "../src/core/single_stage/python_support";
import { FileNotFoundError } from "../src/engine/errors";
import { changeUserFiles, getUserFile, listUserFiles, readUserFileText } from "../src/engine/user_files";

// The part of core/resource_seed.py that a restore without a collection uses.
setResourceSeed({
  readSeedState: async (stateDir) =>
    (await getUserFile(`${stateDir}/seed.json`))
      ? (JSON.parse(await readUserFileText(`${stateDir}/seed.json`)) as Dict)
      : { state: "uninitialized" },
  initializeSeed: async ({ stateDir, install, restore }) => {
    if (!restore) throw new Error("Only a restore can start this");
    const result = await install();
    if (result !== null) throw new Error("There is no collection");
    const state = JSON.stringify({ schema_version: 1, state: "ready", reason: "no_bundled_seed" });
    await changeUserFiles((files) => files.write(`${stateDir}/seed.json`, state));
    return null;
  },
});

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
    schema_version: 1, state: "ready", reason: "no_bundled_seed", available: false,
  });
  expect((await listUserFiles("materials")).map((file) => file.path)).toEqual([
    "materials/_sync/seed.json", "materials/a/material.json",
  ]);
});
