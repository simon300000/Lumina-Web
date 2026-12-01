// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Checks where native/wasm/opencv/build.sh writes and deletes. OpenCV is not built.
 *
 * NOT APPROVED YET: these tests only run with LUMINA_SCRIPT_TESTS=1, and must not run before the isolation in
 * `../support/script_sandbox.ts` was reviewed. Remove this switch after that, so that `pnpm test` runs them.
 *
 * The rules are the same as in commit 7498e4fd:
 * - Without LUMINA_OPENCV_OUT, or if it is empty, the output directory is build/wasm/opencv.
 * - Otherwise it must be an absolute path below build/ of the same checkout. These are refused: build/ itself,
 *   relative paths, paths outside build/ (also ones that only start with the same text), paths with "." or
 *   "..", empty parts ("//" or "/" at the end), and paths that reach the checkout through a symbolic link.
 * - A symbolic link is refused anywhere from build/ to the output directory, and in place of everything that
 *   the script writes or deletes in it. It does not matter where the link points, or if its target exists.
 * - The script refuses with exit code 1, before it runs any command that could write, and before anything
 *   changes: names, types, contents, modification times and link targets stay the same.
 * - For accepted paths, everything that is deleted is inside the output directory and is never that directory.
 *
 * Not checked by the script: hard links, and changes by other programs while it runs.
 *
 * How it is tested:
 * 1. Text only: `check_output_path ROOT OUT` in output_path.sh only compares text. It must not use files or
 *    start commands. All unusual paths are tested here and nowhere else, with ROOT "/checkout", which is not a
 *    real directory. Paths such as "/", "//" and "~" are only arguments of this function. It prints nothing
 *    and returns 0 for an accepted path, and otherwise prints an error with LUMINA_OPENCV_OUT and returns 1.
 * 2. Links only: `check_no_links ROOT OUT` in output_path.sh only tests paths with `[ -L ]`. It runs in the
 *    sandbox, with links that point to other directories of the same test. It prints "refusing to use a
 *    symbolic link: PATH" and returns 1 for the first link, and otherwise prints nothing and returns 0.
 * 3. Complete script: only in the sandbox, only a few cases, and only with paths below the test directory. It
 *    never gets a path outside that directory, so "outside the checkout" is another directory of the test.
 *    Before it can start, `requireCheckedScript` checks the source: the checks must come first. The script
 *    from before the change does not pass, so it can never run.
 * All of them, also 1 and 2, run in the sandbox after its self-test. If the sandbox does not work, they fail.
 *
 * Static checks, without running anything: both scripts have valid syntax (`bash -n` in the sandbox), every rm
 * stops if its variable is empty, and every redirection in build.sh writes to a checked name in "$out".
 */
import {
  copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { ROOT, ScriptSandbox, type SandboxResult } from "../support/script_sandbox";

const SCRIPT_DIR = "native/wasm/opencv";
const SCRIPTS = ["build.sh", "compile.sh", "output_path.sh"];
const DEFAULT_OUT = "build/wasm/opencv";
/** Everything in the output directory that build.sh deletes or writes. */
const DELETED = ["binding", "cv", "downloads", "install", "opencv.stamp", "source"];
const WRITTEN = [
  ...DELETED, "opencv.mjs", "opencv.wasm", "configure.log", "build.log", "install.log", "binding-configure.log",
];
/** In `cv`, which the script has just deleted and created again. */
const WRITTEN_IN_NEW_DIRECTORIES = ["cv/modules/core/version_string.inc"];

const source = (name: string) => readFileSync(join(ROOT, SCRIPT_DIR, name), "utf8");
const codeLines = (text: string) => text.split("\n").filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));

/** The only lines that may come before the checks. They only set variables and load the two functions. */
const FIRST_LINES = [
  "set -euo pipefail",
  'here="$(cd "$(dirname "$0")" && pwd -P)"; root="$(cd "$here/../../.." && pwd -P)"',
  'out="${LUMINA_OPENCV_OUT:-$root/build/wasm/opencv}"',
  '. "$here/output_path.sh"',
  'check_output_path "$root" "$out" || exit 1',
  'check_no_links "$root" "$out" || exit 1',
];

/** Throws unless the script starts with the checks, so that a script without them can never run. */
function requireCheckedScript(): void {
  const lines = codeLines(source("build.sh"));
  if (JSON.stringify(lines.slice(0, FIRST_LINES.length)) !== JSON.stringify(FIRST_LINES)) {
    throw new Error("build.sh does not start with its path checks, so it must not run");
  }
  // Nothing may change the checked path later.
  if (lines.slice(FIRST_LINES.length).some((line) => /(^|[\s;&|({])(out|root)=/.test(line))) {
    throw new Error("build.sh changes a checked path, so it must not run");
  }
  // output_path.sh may only define the two functions, and these may only use shell built-ins.
  const functions = codeLines(source("output_path.sh"));
  let inside = false;
  for (const line of functions) {
    if (/^(check_output_path|check_no_links)\(\) \{$/.test(line)) inside = true;
    else if (line === "}") inside = false;
    else if (!inside) throw new Error(`output_path.sh has code outside its functions: ${line}`);
    // "source" is also a directory name in the data, so this only looks for it where a command can start.
    if (/`|\$\(|<\(|>\(|[^>&]>(?!&2)|\b(mkdir|rm|mv|cp|touch|tee|cat|ln|cd|eval|exec)\b/.test(line) ||
      /(^\s*|[;&|({]\s*|\b(?:do|then|else|if|while)\s+)(source|\.)\s/.test(line)) {
      throw new Error(`output_path.sh may only compare text and test for links: ${line}`);
    }
  }
}

async function newSandbox(): Promise<ScriptSandbox> {
  const sandbox = new ScriptSandbox(/^OPENCV_REVISION=([0-9a-f]{40})$/m.exec(source("build.sh"))![1]);
  for (const name of SCRIPTS) {
    mkdirSync(join(sandbox.caseDir, "repo", SCRIPT_DIR), { recursive: true });
    copyFileSync(join(ROOT, SCRIPT_DIR, name), join(sandbox.caseDir, "repo", SCRIPT_DIR, name));
  }
  await sandbox.selfTest();
  return sandbox;
}

/** Call one function of output_path.sh. Arguments are never part of the code. */
function call(sandbox: ScriptSandbox, name: string, ...args: string[]): SandboxResult {
  const file = join(sandbox.caseDir, "repo", SCRIPT_DIR, "output_path.sh");
  return sandbox.run(["-c", '. "$0"; "$@"', file, name, ...args]);
}

/** Everything below a directory: types, contents, modification times and link targets. Links are not followed. */
function snapshot(directory: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (path: string, name: string) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) result[name] = `link ${readlinkSync(path)} ${info.mtimeMs}`;
    else if (info.isDirectory()) {
      result[name] = `directory ${info.mtimeMs}`;
      for (const child of readdirSync(path).sort()) visit(join(path, child), `${name}/${child}`);
    } else result[name] = `file ${readFileSync(path, "hex")} ${info.mtimeMs}`;
  };
  visit(directory, ".");
  return result;
}

describe.runIf(process.env.LUMINA_SCRIPT_TESTS === "1")("native/wasm/opencv/build.sh", () => {
  test("the scripts pass the static checks", async () => {
    requireCheckedScript();
    const sandbox = await newSandbox();
    for (const name of SCRIPTS) {
      const result = sandbox.run(["-n", join(sandbox.caseDir, "repo", SCRIPT_DIR, name)]);
      expect([result.status, result.stderr, result.commands]).toEqual([0, "", []]);
    }
    for (const name of ["build.sh", "compile.sh"]) {
      const lines = codeLines(source(name)).filter((line) => /(^|[\s;&|({])rm\s/.test(line));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const variables = line.match(/\$\{?\w+[^}\s"]*\}?/g) ?? [];
        expect(variables.length).toBeGreaterThan(0);
        for (const variable of variables) expect(variable).toMatch(/^\$\{\w+:\?\}$/);
      }
    }
    const targets = codeLines(source("build.sh"))
      .flatMap((line) => [...line.matchAll(/(?<![\d&<>-])>{1,2}\s*(?!&)("[^"]*"|\S+)/g)].map((match) => match[1]));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      const name = /^"\$out\/([\w./-]+)"$/.exec(target)?.[1];
      expect([...WRITTEN, ...WRITTEN_IN_NEW_DIRECTORIES]).toContain(name);
    }
  });

  describe("check_output_path only compares text", () => {
    const root = "/checkout";
    const accepted = [
      "/checkout/build/wasm/opencv", "/checkout/build/opencv", "/checkout/build/a/b/c", "/checkout/build/..x",
      "/checkout/build/a..b/.c", "/checkout/build/a b",
    ];
    const refused = [
      "", "/", "//", "///", ".", "..", " ", "~", "~/opencv", "build/opencv", "./build/opencv", "../outside",
      "/checkout", "/checkout/", "/checkout/build", "/checkout/build/", "/checkout/build//", "/checkout/build/.",
      "/checkout/build/..", "/checkout/build/a/..", "/checkout/build/a/../b", "/checkout/build/../../outside",
      "/checkout/build/./a", "/checkout/build/a/.", "/checkout/build//a", "/checkout/build/a//b", "/checkout/build/a/",
      "/checkout//build/a", "//checkout/build/a", "/checkout/../checkout/build/a", "/checkout/./build/a",
      "/checkout/build2/a", "/checkout/buil", "/checkout2/build/a", "/CHECKOUT/build/a", "/checkout/BUILD/a",
      "/checkout/native/wasm/opencv", "/other/build/a", "/*/build/a", "/checkout/*/a", "/checkou?/build/a",
      " /checkout/build/a", "\n/checkout/build/a", "x/checkout/build/a",
    ];

    test("accepted and refused paths", async () => {
      requireCheckedScript();
      const sandbox = await newSandbox();
      const before = snapshot(join(sandbox.base, "allowed/case"));
      for (const out of accepted) {
        const { status, stdout, stderr, commands } = call(sandbox, "check_output_path", root, out);
        expect({ out, status, stdout, stderr, commands }).toEqual({ out, status: 0, stdout: "", stderr: "", commands: [] });
      }
      for (const out of refused) {
        const { status, stdout, stderr, commands } = call(sandbox, "check_output_path", root, out);
        expect({ out, status, stdout, commands }).toEqual({ out, status: 1, stdout: "", commands: [] });
        expect(stderr).toContain("LUMINA_OPENCV_OUT");
      }
      // A wrong root must never accept anything.
      for (const wrong of ["", "/", "checkout", "/checkout/", "/checkout/."]) {
        expect([wrong, call(sandbox, "check_output_path", wrong, `${wrong}/build/a`).status]).toEqual([wrong, 1]);
      }
      expect(snapshot(join(sandbox.base, "allowed/case"))).toEqual(before);
    }, 120_000);
  });

  describe("check_no_links only tests for links", () => {
    const out = "build/a/b";
    const links = ["build", "build/a", out, ...WRITTEN.map((name) => `${out}/${name}`)];

    test("links at every level, to every kind of target", async () => {
      requireCheckedScript();
      for (const target of ["directory", "file", "missing", "same"]) {
        for (const link of links) {
          const sandbox = await newSandbox();
          const repo = join(sandbox.caseDir, "repo");
          const other = join(sandbox.caseDir, "outside");
          mkdirSync(other);
          writeFileSync(join(other, "file"), "keep");
          mkdirSync(dirname(join(repo, link)), { recursive: true });
          symlinkSync(
            { directory: other, file: join(other, "file"), missing: join(other, "missing"), same: "." }[target]!,
            join(repo, link),
          );
          const before = snapshot(sandbox.caseDir);
          const { status, stdout, stderr, commands } = call(sandbox, "check_no_links", repo, join(repo, out));
          expect({ status, stdout, stderr, commands }).toEqual({
            status: 1, stdout: "", stderr: `refusing to use a symbolic link: ${join(repo, link)}\n`, commands: [],
          });
          expect(snapshot(sandbox.caseDir)).toEqual(before);
        }
      }
    }, 300_000);

    test("no links", async () => {
      requireCheckedScript();
      const sandbox = await newSandbox();
      const repo = join(sandbox.caseDir, "repo");
      for (const create of [false, true]) {
        if (create) for (const name of WRITTEN) mkdirSync(join(repo, out, name), { recursive: true });
        const { status, stderr, commands } = call(sandbox, "check_no_links", repo, join(repo, out));
        expect({ status, stderr, commands }).toEqual({ status: 0, stderr: "", commands: [] });
      }
    });
  });

  describe("the complete script", () => {
    /** A checkout in the test directory. Nothing in it is a real source file except the scripts. */
    async function newCheckout(): Promise<{ sandbox: ScriptSandbox; repo: string; run: (out?: string) => SandboxResult }> {
      requireCheckedScript();
      const sandbox = await newSandbox();
      const repo = join(sandbox.caseDir, "repo");
      for (const name of [`${SCRIPT_DIR}/hal`, `${SCRIPT_DIR}/patches`, "tools", "third_party/opencv5"]) {
        mkdirSync(join(repo, name), { recursive: true });
      }
      mkdirSync(join(sandbox.caseDir, "outside"));
      writeFileSync(join(repo, SCRIPT_DIR, "hal/test.hpp"), "");
      writeFileSync(join(repo, SCRIPT_DIR, "patches/0001-test.patch"), "");
      // The real file changes PATH, which must only have the replacement commands.
      writeFileSync(join(repo, "tools/env.sh"), "");
      return {
        sandbox, repo,
        run: (out) => {
          // This function can only get paths below the test directory, or the default.
          if (out !== undefined && out !== "" && !out.startsWith(`${sandbox.caseDir}/`)) {
            throw new Error("The complete script only runs with paths in the test directory");
          }
          return sandbox.run(
            [join(repo, SCRIPT_DIR, "build.sh")], out === undefined ? {} : { LUMINA_OPENCV_OUT: out },
          );
        },
      };
    }

    test.each([
      ["the default", undefined, DEFAULT_OUT],
      ["an empty LUMINA_OPENCV_OUT", "", DEFAULT_OUT],
      ["another directory below build/", "build/test/opencv-off", "build/test/opencv-off"],
    ] as const)("builds in %s", async (_name, value, out) => {
      const { sandbox, repo, run } = await newCheckout();
      const result = run(value === undefined || value === "" ? value : join(repo, value));
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      expect(result.commands.filter(([name]) => name === "REFUSED")).toEqual([]);
      const target = join(repo, out);
      const deleted = result.commands.filter(([name]) => name === "rm")
        .flatMap(([, ...args]) => args.filter((arg) => !arg.startsWith("-")));
      expect(deleted.sort()).toEqual(DELETED.map((name) => `${target}/${name}`).sort());
      const directories = result.commands.flatMap(([name, ...args]) => {
        const after = (option: string) => [args[args.indexOf(option) + 1]];
        if (name === "tar") return after("-C");
        if (name === "patch") return after("-d");
        if (name === "emcmake") return after("-B");
        if (name === "cmake") return [args[1]];
        return name === "mkdir" ? args.filter((arg) => arg !== "-p") : [];
      });
      expect(directories.length).toBeGreaterThan(5);
      for (const path of directories) expect(`${path}/`.startsWith(`${target}/`)).toBe(true);
      expect(readFileSync(join(target, "opencv.mjs"), "utf8")).toBe("mjs\n");
      expect(readdirSync(join(sandbox.caseDir, "outside"))).toEqual([]);
    }, 60_000);

    test.each([
      ["a directory outside the checkout", (c: string) => `${c}/outside`, null],
      ["build/ itself", (c: string) => `${c}/repo/build`, null],
      ["dots out of build/", (c: string) => `${c}/repo/build/../../outside`, null],
      ["a link to the checkout", (c: string) => `${c}/link/build/opencv`, ["link", "repo"]],
      ["a linked build directory", (c: string) => `${c}/repo/build/opencv`, ["repo/build", "../outside"]],
      ["a linked output directory", (c: string) => `${c}/repo/build/opencv`, ["repo/build/opencv", "../../outside"]],
      ["a linked source directory", (c: string) => `${c}/repo/build/opencv`, ["repo/build/opencv/source", "../../../outside"]],
      ["a linked binding directory", (c: string) => `${c}/repo/build/opencv`, ["repo/build/opencv/binding", "../../../outside"]],
    ] as const)("refuses %s before it does anything", async (_name, path, link) => {
      const { sandbox, run } = await newCheckout();
      if (link !== null) {
        mkdirSync(dirname(join(sandbox.caseDir, link[0])), { recursive: true });
        symlinkSync(link[1], join(sandbox.caseDir, link[0]));
      }
      const before = snapshot(sandbox.caseDir);
      const { status, stderr, commands } = run(path(sandbox.caseDir));
      // `dirname` is the only command before the checks. It only changes text.
      expect(commands.filter(([name]) => name !== "dirname")).toEqual([]);
      expect(snapshot(sandbox.caseDir)).toEqual(before);
      expect(status).toBe(1);
      expect(stderr).toMatch(/LUMINA_OPENCV_OUT|refusing to use a symbolic link/);
    }, 60_000);
  });
});
