// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_lut_provider.py (core/material_lut_provider.py load_materials) on the archives
// of tests/fixtures/material_solver/materials, written to the user's library as "materials/".
//
// Pass criteria, fixed before the implementation was written (level E): every case gives the same materials (all
// fields, in order) or the same error type, message and `error_type`.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { loadMaterials } from "../src/core/material_lut_provider";
import { changeUserFiles } from "../src/engine/user_files";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_solver/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "provider.json"), "utf8")) as any;

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeAll(async () => {
  const root = join(fixtures, "materials");
  await changeUserFiles(async (changes) => {
    for (const file of files(root)) {
      await changes.write(`materials/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
    }
  });
});

interface Case { names: string[]; materials_dir: string | null }
const cases = (expected.load_materials as Case[]).map((c): [string, Case] => [`${JSON.stringify(c.names)} ${c.materials_dir ?? ""}`, c]);

it.each(cases)("%s", async (_name, c) => {
  const { names: _n, materials_dir: materialsDir, ...reference } = c as unknown as Record<string, unknown>;
  let result: Record<string, unknown>;
  try {
    const loaded = await loadMaterials(c.names, materialsDir === null ? {} : { materialsDir: materialsDir as string });
    result = {
      value: loaded.map((p) => ({
        name: p.name, directory_name: p.directory_name, E: [...p.E], k: [...p.k], C0_white: [...p.C0_white],
        estimated_rgb: [...p.estimated_rgb], material_type: p.material_type,
        backing_only: p.backing_only, material_id: p.material_id, revision_id: p.revision_id,
        content_hash: p.content_hash,
      })),
    };
  } catch (error) {
    const { name, message } = error as Error;
    result = {
      error: [name.replace(/^Py/, ""), message],
      error_type: (error as { error_type?: string }).error_type ?? null,
    };
  }
  expect(result).toEqual(reference);
});
