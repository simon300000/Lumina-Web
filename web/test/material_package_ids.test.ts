// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

// The ID rules of material packages, and the numbered directories of a project's materials.
import { beforeEach, describe, expect, it } from "vitest";
import {
  MaterialNotInProject, PROJECT_MATERIALS_INDEX, cleanContributorName, resolveSavedMaterialDir,
} from "../src/core/single_stage/material_files";
import {
  buildMaterialBundlePackageManifest, validateArchiveExplicitIds, validateMaterialPackageId,
} from "../src/core/single_stage/material_package";
import { MaterialTree } from "../src/core/single_stage/material_tree";
import { ValueError } from "../src/engine/errors";
import { resetData, writeLibrary } from "./registry_material_support";

describe("package IDs", () => {
  it.each(["a", "mat_1", "é材料", "x".repeat(128), "😀".repeat(128), "profile:1", "\ufeffx", "a.b"])("accepts %j", (value) => {
    expect(validateMaterialPackageId(value, "material_id")).toBe(value);
  });

  it.each([
    "", "x".repeat(129), "a b", " a", "a\n", "a\u00a0b", "a\u3000b", "a\u0085", "a/b", "a\\b", "a?b", "a..b", "a\u0000",
    "\ud800", "file:x", "x-FILE:y", "data:x", "MailTo:x", "f\u0131le:x",
  ])("rejects %j", (value) => {
    expect(() => validateMaterialPackageId(value, "revision_id")).toThrow(
      new ValueError("Material bundle package revision_id is invalid"),
    );
  });

  it("does not convert other types", () => {
    for (const value of [null, undefined, 1, true, ["a"]]) {
      expect(() => validateMaterialPackageId(value, "material_id")).toThrow("material_id must be a string");
    }
    expect(() => validateArchiveExplicitIds({ material_id: null })).toThrow("material_id must be a string");
    expect(() => validateArchiveExplicitIds({ revision_id: "" })).toThrow("revision_id is invalid");
    expect(() => validateArchiveExplicitIds({ material_name: "a" })).not.toThrow();
  });
});

describe("package contents", () => {
  const tree = (archive: object) => {
    const files = new MaterialTree();
    files.mkdir("materials/a/.history/a");
    files.write("materials/a/material.json", JSON.stringify(archive));
    files.write("materials/a/stage_A_parameters.json", "{}");
    files.write("materials/a/.history/a/1.json", "{}");
    return files;
  };

  it("leaves out the edit history", async () => {
    const [manifest, files] = await buildMaterialBundlePackageManifest(tree({ material_id: "mine" }), "materials", "materials/a");
    expect(manifest.material_id).toBe("mine");
    expect(files.map(([, path]) => path)).toEqual(["materials/a/material.json", "materials/a/stage_A_parameters.json"]);
  });

  it.each([null, "", "a b"])("rejects the saved material ID %j", async (id) => {
    await expect(buildMaterialBundlePackageManifest(tree({ material_id: id }), "materials", "materials/a"))
      .rejects.toBeInstanceOf(ValueError);
  });
});

describe("materials of a project", () => {
  const ROOT = "project_resources/e/1/materials";
  beforeEach(resetData);

  async function load(index: string): Promise<MaterialTree> {
    await writeLibrary({
      [`${ROOT}/${PROJECT_MATERIALS_INDEX}`]: index, [`${ROOT}/0/material.json`]: "{}", [`${ROOT}/A/material.json`]: "{}",
    });
    return MaterialTree.load(ROOT);
  }

  it("finds a material by the index of the saved project", async () => {
    const tree = await load('{"瑞贝思/PLA 白": "0", "gone": "1", "bad": "01", "escape": "../x"}');
    expect(resolveSavedMaterialDir(tree, ROOT, " 瑞贝思\\PLA 白 ")).toBe(`${ROOT}/0`);
    expect(() => resolveSavedMaterialDir(tree, ROOT, "A")).toThrow(MaterialNotInProject);
    expect(() => resolveSavedMaterialDir(tree, ROOT, "toString")).toThrow(MaterialNotInProject);
    expect(() => resolveSavedMaterialDir(tree, ROOT, "gone")).toThrow("Saved material directory not found: gone");
    for (const name of ["bad", "escape"]) {
      expect(() => resolveSavedMaterialDir(tree, ROOT, name)).toThrow("Invalid project material slot");
    }
    await tree.commit();
  });

  it("rejects a damaged index", async () => {
    expect(() => resolveSavedMaterialDir(new MaterialTree(), ROOT, "A")).toThrow("not found");
    const list = await load("[]");
    expect(() => resolveSavedMaterialDir(list, ROOT, "A")).toThrow("Invalid project material index");
    const text = await load("{");
    expect(() => resolveSavedMaterialDir(text, ROOT, "A")).toThrow();
  });
});

it("ignores placeholders for contributors", () => {
  expect(cleanContributorName("  张三 ")).toBe("张三");
  for (const name of ["", " ", null, 3, "匿名", " Anonymous ", "Lumina 用户", "UNKNOWN"]) {
    expect(cleanContributorName(name)).toBeNull();
  }
});
