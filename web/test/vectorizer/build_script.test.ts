// SPDX-License-Identifier: AGPL-3.0-only
// native/wasm/vectorizer/build.sh deletes directories below build/. It must stop before it creates or
// deletes anything when one of them, or a parent, is a symbolic link. This runs a copy of the script in a
// new directory below build/, where one directory is a link to another directory with a marker file.
// The commands that download, unpack, compile or delete are replaced by one that only records its name.
// Not covered, because the script does not check it: links in the shared download directory, and a path
// that is replaced while the script runs.
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = "native/wasm/vectorizer/build.sh";

const COMMANDS = ["curl", "tar", "shasum", "git", "cmake", "emcmake", "ninja", "emcc", "mkdir", "rm", "cp", "patch"];

/** Every path below a directory. Links are listed but not followed. */
const tree = (directory: string): string[] => (readdirSync(directory, { recursive: true }) as string[]).sort();

function run(variant: string, link: string | null) {
  const parent = join(ROOT, "build/script-tests");
  mkdirSync(parent, { recursive: true });
  const base = mkdtempSync(join(parent, "case-"));
  const [repo, outside, bin, calls] = ["repo", "outside", "bin", "calls"].map((name) => join(base, name));
  for (const directory of [join(repo, dirname(SCRIPT)), join(repo, "tools"), outside, bin]) mkdirSync(directory, { recursive: true });
  copyFileSync(join(ROOT, SCRIPT), join(repo, SCRIPT));
  for (const command of COMMANDS) {
    writeFileSync(join(bin, command), `#!/bin/sh\necho ${command} >> "${calls}"\nexit 1\n`);
    chmodSync(join(bin, command), 0o755);
  }
  writeFileSync(join(repo, "tools/env.sh"), `export LUMINA_TOOLCHAIN_DIR="$PWD/toolchain" PATH="${bin}:$PATH"\n`);
  writeFileSync(join(outside, "marker"), "keep");
  if (link !== null) {
    mkdirSync(dirname(join(repo, link)), { recursive: true });
    symlinkSync(outside, join(repo, link));
  }
  const before = [tree(repo), tree(outside)];
  const result = spawnSync("bash", [join(repo, SCRIPT), variant], { encoding: "utf8" });
  return {
    result,
    unchanged: JSON.stringify([tree(repo), tree(outside)]) === JSON.stringify(before),
    marker: readFileSync(join(outside, "marker"), "utf8"),
    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
  };
}

const source = readFileSync(join(ROOT, SCRIPT), "utf8");
/** The directories below $deps that refuse_links checks at the start. */
const checked = /^ {2}"\$deps"\/\{([^}]*)\}$/m.exec(source)![1].split(",");

describe("build.sh", () => {
  test("every directory that is unpacked to or deleted is checked at the start", () => {
    // Joins continued lines, then finds the last argument of fetch and all arguments of rm -rf.
    const lines = source.replace(/\\\n/g, " ").split("\n");
    const fetched = lines.filter((line) => /^\s*fetch \S+\.tar\.gz /.test(line)).map((line) => /"([^"]*)"\s*$/.exec(line)![1]);
    const deleted = lines.flatMap((line) => /\brm -rf (.*?)(?:;|$)/.exec(line)?.[1].match(/"[^"]*"/g) ?? [])
      .map((path) => path.slice(1, -1));
    expect(fetched).toEqual(["$deps/potrace", "$deps/lcms2", "$deps/jpeg-source"]);
    expect(deleted.length).toBeGreaterThan(0);
    for (const path of [...fetched, ...deleted]) {
      if (path.startsWith("$deps/")) expect(checked, path).toContain(path.slice("$deps/".length));
      // "$4" is the fetch destination; "$source" is "$work/source", which the test below covers.
      else expect(["$4", "$source"], path).toContain(path);
    }
    expect(source).toMatch(/fetch\(\)[^\n]*\n[^\n]*\n {2}refuse_links "\$4"\n/);
  });

  test.each([
    ["wasm", "build"],
    ["wasm", "build/deps"],
    ["wasm", "build/deps/vectorizer-wasm"],
    ...checked.map((name) => ["wasm", `build/deps/vectorizer-wasm/${name}`]),
    ["wasm", "build/deps/vectorizer-wasm-cmake"],
    ["wasm", "build/deps/vectorizer-wasm-cmake/build"],
    ["wasm", "build/wasm"],
    ["wasm", "build/wasm/vectorizer"],
    ["wasm-upstream", "build/deps/vectorizer-wasm-upstream-cmake/source"],
    ["wasm-upstream", "build/test/vectorizer-upstream"],
    ["wasm-profile", "build/test/vectorizer-profile"],
    ["native", "build/native/vectorizer"],
    ["native", "build/deps/vectorizer-native/jpeg-source"],
  ])("%s stops before doing anything when %s is a link", (variant, link) => {
    const { result, unchanged, marker, calls } = run(variant, link);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to use a symbolic link");
    expect(result.stderr).toContain(`/${link}`);
    // No directory was created, and nothing was downloaded, unpacked, compiled or deleted.
    expect({ unchanged, marker, calls }).toEqual({ unchanged: true, marker: "keep", calls: [] });
  });

  test("the recording works: without links, the script continues to its first command", () => {
    const { result, calls } = run("wasm", null);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("symbolic link");
    expect(calls).toEqual(["mkdir"]);
  });

  test("an unknown variant does nothing", () => {
    const { result, unchanged, calls } = run("other", null);
    expect([result.status, unchanged, calls]).toEqual([2, true, []]);
  });
});
