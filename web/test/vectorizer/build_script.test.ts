// SPDX-License-Identifier: AGPL-3.0-only
// native/wasm/vectorizer/build.sh deletes directories below build/. It must stop before it creates or
// deletes anything when one of them, or a parent, is a symbolic link. This runs a copy of the script in a
// new directory below build/, where one directory is a link to another directory with a marker file.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = "native/wasm/vectorizer/build.sh";

/** Returns the result of the copied script and the files in the linked directory afterwards. */
function run(variant: string, link: string | null) {
  const parent = join(ROOT, "build/script-tests");
  mkdirSync(parent, { recursive: true });
  const base = mkdtempSync(join(parent, "case-"));
  const [repo, outside] = [join(base, "repo"), join(base, "outside")];
  for (const directory of [join(repo, dirname(SCRIPT)), join(repo, "tools"), outside]) mkdirSync(directory, { recursive: true });
  copyFileSync(join(ROOT, SCRIPT), join(repo, SCRIPT));
  writeFileSync(join(repo, "tools/env.sh"), 'export LUMINA_TOOLCHAIN_DIR="$PWD/toolchain"\n');
  writeFileSync(join(outside, "marker"), "keep");
  if (link !== null) {
    mkdirSync(dirname(join(repo, link)), { recursive: true });
    symlinkSync(outside, join(repo, link));
  }
  const result = spawnSync("bash", [join(repo, SCRIPT), variant], { encoding: "utf8" });
  return { result, marker: readFileSync(join(outside, "marker"), "utf8"), outside: readdirSync(outside), repo: readdirSync(repo) };
}

describe("build.sh", () => {
  test.each([
    ["wasm", "build"],
    ["wasm", "build/deps"],
    ["wasm", "build/deps/vectorizer-wasm"],
    ["wasm", "build/deps/vectorizer-wasm/opencv"],
    ["wasm", "build/deps/vectorizer-wasm/potrace"],
    ["wasm", "build/deps/vectorizer-wasm-cmake"],
    ["wasm", "build/wasm"],
    ["wasm", "build/wasm/vectorizer"],
    ["wasm-upstream", "build/deps/vectorizer-wasm-upstream-cmake/source"],
    ["wasm-profile", "build/test/vectorizer-profile"],
    ["native", "build/native/vectorizer"],
    ["native", "build/deps/vectorizer-native/jpeg-source"],
  ])("%s stops when %s is a link", (variant, link) => {
    const { result, marker, outside } = run(variant, link);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to use a symbolic link");
    expect(result.stderr).toContain(`/${link}`);
    expect([marker, outside]).toEqual(["keep", ["marker"]]);
  });

  test("ordinary directories pass this check and reach the next one", () => {
    const { result, outside, repo } = run("wasm", null);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("symbolic link");
    expect(result.stderr).toContain("third_party/opencv4");
    expect(outside).toEqual(["marker"]);
    expect(repo).toContain("build");
  });

  test("an unknown variant does nothing", () => {
    const { result, repo } = run("other", null);
    expect(result.status).toBe(2);
    expect(repo).not.toContain("build");
  });
});
