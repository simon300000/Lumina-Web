// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Checks where native/wasm/opencv/build.sh writes and deletes. OpenCV is not built.
 *
 * Rules, written before the script was changed:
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
 * Each test uses a new directory below build/script-tests/ with a copy of the script. Commands that could
 * write are replaced by programs that record their arguments. The replacements of rm and mv do nothing else,
 * so no test can delete a file. The others only write to absolute paths without ".." in the directory of the
 * test case. For any other path they write nothing and fail, which stops the script. The script creates its
 * output directory with mkdir before it writes anything else, so even a script without checks stops there.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const ROOT = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const SCRIPT_DIR = "native/wasm/opencv";
const DEFAULT_OUT = "build/wasm/opencv";
const REVISION = /^OPENCV_REVISION=([0-9a-f]{40})$/m.exec(readFileSync(join(ROOT, SCRIPT_DIR, "build.sh"), "utf8"))![1];

const RECORD = 'printf "%s" "$(basename "$0")" >> "$TEST_LOG"; for arg in "$@"; do printf "\\t%s" "$arg" >> "$TEST_LOG"; done; printf "\\n" >> "$TEST_LOG"';
/** Stop unless every path argument is in the directory of the test case. */
const ONLY_INSIDE = `for arg in "$@"; do
  case "$arg" in
    -*) ;;
    */../*|*/..) echo "test: refused $arg" >&2; exit 97 ;;
    "$TEST_CASE"/?*) ;;
    *) echo "test: refused $arg" >&2; exit 97 ;;
  esac
done`;
const COMMANDS: Record<string, string> = {
  rm: "", mv: "", patch: "/bin/cat > /dev/null", tar: "/bin/cat > /dev/null",
  mkdir: `${ONLY_INSIDE}\nexec /bin/mkdir "$@"`, cp: `${ONLY_INSIDE}\nexec /bin/cp "$@"`,
  emcc: "echo emcc-test",
  git: `case " $* " in *" rev-parse HEAD "*) echo ${REVISION} ;; esac`,
  cmake: "",
  // Creates what the script expects from CMake, in the directory after -B.
  emcmake: `while [ $# -gt 0 ]; do
  if [ "$1" = -B ]; then
    case "$2" in
      */../*|*/..) exit 97 ;;
      "$TEST_CASE"/?*) ;;
      *) exit 97 ;;
    esac
    /bin/mkdir -p "$2/modules/core"
    echo mjs > "$2/opencv.mjs"; echo wasm > "$2/opencv.wasm"
  fi
  shift
done`,
};
/** Commands that only read. */
const READ_ONLY = new Set(["emcc"]);

class Checkout {
  readonly base: string;
  readonly repo: string;
  readonly outside: string;
  private readonly tools: string;

  constructor() {
    const parent = join(ROOT, "build/script-tests");
    for (const directory of [join(ROOT, "build"), parent]) {
      if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw new Error(`${directory} is a link`);
      mkdirSync(directory, { recursive: true });
    }
    this.base = mkdtempSync(join(parent, "opencv-"));
    this.repo = join(this.base, "case/repo");
    this.outside = join(this.base, "case/outside");
    // Not in `case`, so that the records are not part of the comparison.
    this.tools = join(this.base, "tools");
    for (const directory of [
      join(this.repo, SCRIPT_DIR, "hal"), join(this.repo, SCRIPT_DIR, "patches"), join(this.repo, "tools"),
      join(this.repo, "third_party/opencv5"), this.outside, join(this.tools, "bin"), join(this.tools, "tmp"),
    ]) mkdirSync(directory, { recursive: true });
    for (const name of ["build.sh", "compile.sh"]) {
      copyFileSync(join(ROOT, SCRIPT_DIR, name), join(this.repo, SCRIPT_DIR, name));
    }
    writeFileSync(join(this.repo, SCRIPT_DIR, "hal/test.hpp"), "");
    writeFileSync(join(this.repo, SCRIPT_DIR, "patches/0001-test.patch"), "");
    writeFileSync(join(this.repo, "tools/env.sh"), "");
    writeFileSync(join(this.outside, "marker"), "keep");
    for (const [name, body] of Object.entries(COMMANDS)) {
      const path = join(this.tools, "bin", name);
      writeFileSync(path, `#!/bin/bash\n${RECORD}\n${body}\n`);
      chmodSync(path, 0o755);
    }
    writeFileSync(join(this.tools, "log"), "");
  }

  /** Create a directory or file with its parents. */
  create(path: string, content: string | null = null): void {
    const target = join(this.repo, path);
    mkdirSync(content === null ? target : dirname(target), { recursive: true });
    if (content !== null) writeFileSync(target, content);
  }

  link(path: string, target: string): void {
    mkdirSync(dirname(join(this.repo, path)), { recursive: true });
    symlinkSync(target, join(this.repo, path));
  }

  /** Everything in the test directory, except modification times of files that were only read. */
  snapshot(): Record<string, string> {
    const result: Record<string, string> = {};
    const visit = (path: string, name: string) => {
      const info = lstatSync(path);
      const time = String(info.mtimeMs);
      if (info.isSymbolicLink()) result[name] = `link ${readlinkSync(path)} ${time}`;
      else if (info.isDirectory()) {
        result[name] = `directory ${time}`;
        for (const child of readdirSync(path).sort()) visit(join(path, child), `${name}/${child}`);
      } else result[name] = `file ${readFileSync(path, "hex")} ${time}`;
    };
    visit(join(this.base, "case"), "case");
    return result;
  }

  run(out?: string, cwd = this.repo, script = join(this.repo, SCRIPT_DIR, "build.sh")) {
    const env: Record<string, string> = {
      PATH: `${join(this.tools, "bin")}:/usr/bin:/bin`,
      HOME: join(this.tools, "tmp"), TMPDIR: join(this.tools, "tmp"), TEST_LOG: join(this.tools, "log"),
      TEST_CASE: join(this.base, "case"),
    };
    if (out !== undefined) env.LUMINA_OPENCV_OUT = out;
    const result = spawnSync("/bin/bash", [script], { cwd, env, encoding: "utf8" });
    const commands = readFileSync(join(this.tools, "log"), "utf8").split("\n").filter(Boolean)
      .map((line) => line.split("\t"))
      .filter(([name]) => !READ_ONLY.has(name));
    return { status: result.status, stderr: result.stderr, commands };
  }
}

function expectRefused(checkout: Checkout, run: () => ReturnType<Checkout["run"]>, message: string): void {
  const before = checkout.snapshot();
  const { status, stderr, commands } = run();
  expect(commands).toEqual([]);
  expect(checkout.snapshot()).toEqual(before);
  expect(status).toBe(1);
  expect(stderr).toContain(message);
}

/** Every deleted path, and every path that the script writes to with a command. */
function deleted(commands: string[][]): string[] {
  return commands.filter(([name]) => name === "rm").flatMap(([, ...args]) => args.filter((arg) => !arg.startsWith("-")));
}

function expectBuilt(checkout: Checkout, result: ReturnType<Checkout["run"]>, out: string): void {
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const target = join(checkout.repo, out);
  const paths = deleted(result.commands);
  expect(paths.length).toBeGreaterThan(0);
  for (const path of paths) {
    expect(path.startsWith(`${target}/`)).toBe(true);
    expect(path.slice(target.length + 1)).toMatch(/^[a-z.]+$/);
    expect(path).not.toMatch(/\/\.{0,2}$/);
  }
  expect(paths.map((path) => path.slice(target.length + 1)).sort()).toEqual(
    ["binding", "cv", "downloads", "install", "opencv.stamp", "source"],
  );
  expect(result.commands.filter(([name]) => name === "mv")).toEqual([]);
  const directories = result.commands.flatMap(([name, ...args]) =>
    name === "tar" ? [args[args.indexOf("-C") + 1]]
      : name === "patch" ? [args[args.indexOf("-d") + 1]]
        : name === "emcmake" ? [args[args.indexOf("-B") + 1]]
          : name === "mkdir" ? args.filter((arg) => !arg.startsWith("-")) : []);
  expect(directories.length).toBeGreaterThan(4);
  for (const path of directories) expect(`${path}/`.startsWith(`${target}/`)).toBe(true);
  expect(readFileSync(join(target, "opencv.mjs"), "utf8")).toBe("mjs\n");
  expect(readdirSync(checkout.outside)).toEqual(["marker"]);
}

describe("accepted output directories", () => {
  test("the default", () => {
    const checkout = new Checkout();
    expectBuilt(checkout, checkout.run(), DEFAULT_OUT);
  });

  test("an empty LUMINA_OPENCV_OUT is the default", () => {
    const checkout = new Checkout();
    expectBuilt(checkout, checkout.run(""), DEFAULT_OUT);
  });

  test.each(["build/opencv", "build/test/opencv-off", "build/a/b/c", "build/..x", "build/a..b/.c"])("%s", (out) => {
    const checkout = new Checkout();
    expectBuilt(checkout, checkout.run(join(checkout.repo, out)), out);
  });

  test("existing directories and files from an earlier build", () => {
    const checkout = new Checkout();
    for (const name of ["source/old", "cv/old", "install/old", "downloads/old", "binding/old"]) {
      checkout.create(`${DEFAULT_OUT}/${name}`, "old");
    }
    checkout.create(`${DEFAULT_OUT}/opencv.stamp`, "old");
    checkout.create(`${DEFAULT_OUT}/opencv.mjs`, "old");
    expectBuilt(checkout, checkout.run(), DEFAULT_OUT);
  });

  test("the default, from another directory and through a link to the checkout", () => {
    const checkout = new Checkout();
    symlinkSync(checkout.repo, join(checkout.base, "case/link"));
    const script = join(checkout.base, "case/link", SCRIPT_DIR, "build.sh");
    expectBuilt(checkout, checkout.run(undefined, checkout.outside, script), DEFAULT_OUT);
  });
});

describe("refused output directories", () => {
  test.each([
    ["build/ itself", (c: Checkout) => join(c.repo, "build")],
    ["build/ itself with a slash", (c: Checkout) => `${c.repo}/build/`],
    ["build/ itself with a dot", (c: Checkout) => `${c.repo}/build/.`],
    ["the checkout", (c: Checkout) => c.repo],
    ["a source directory", (c: Checkout) => join(c.repo, SCRIPT_DIR)],
    ["a directory that starts with build", (c: Checkout) => join(c.repo, "build2/opencv")],
    ["outside the checkout", (c: Checkout) => c.outside],
    ["the root directory", () => "/"],
    ["two slashes", () => "//"],
    ["a relative path", () => "build/opencv"],
    ["a relative path with a dot", () => "./build/opencv"],
    ["a relative path with dots", () => "../outside"],
    ["one dot", () => "."],
    ["a tilde", () => "~/opencv"],
    ["a space", () => " "],
    ["dots out of build/", (c: Checkout) => `${c.repo}/build/../../outside`],
    ["dots to build/ itself", (c: Checkout) => `${c.repo}/build/a/..`],
    ["dots that stay in build/", (c: Checkout) => `${c.repo}/build/a/../b`],
    ["dots before build/", (c: Checkout) => `${c.repo}/../repo/build/opencv`],
    ["a dot in the path", (c: Checkout) => `${c.repo}/build/./opencv`],
    ["an empty part", (c: Checkout) => `${c.repo}/build//opencv`],
    ["a slash at the end", (c: Checkout) => `${c.repo}/build/opencv/`],
    ["a space before the path", (c: Checkout) => ` ${c.repo}/build/opencv`],
    ["a path in other case", (c: Checkout) => `${c.repo}/BUILD/opencv`],
    ["a pattern", (c: Checkout) => `${c.base}/case/*/build/opencv`],
  ] as const)("%s", (_name, path) => {
    const checkout = new Checkout();
    checkout.create("build/a");
    expectRefused(checkout, () => checkout.run(path(checkout)), "LUMINA_OPENCV_OUT");
  });

  test("a path through a link to the checkout", () => {
    const checkout = new Checkout();
    symlinkSync(checkout.repo, join(checkout.base, "case/link"));
    const out = join(checkout.base, "case/link/build/opencv");
    expectRefused(checkout, () => checkout.run(out), "LUMINA_OPENCV_OUT");
  });
});

describe("symbolic links", () => {
  const written = [
    "source", "cv", "install", "downloads", "binding", "opencv.stamp", "opencv.mjs", "opencv.wasm",
    "configure.log", "build.log", "install.log", "binding-configure.log",
  ];
  const cases: [string, string | undefined][] = [
    ["build", undefined], ["build/wasm", undefined], [DEFAULT_OUT, undefined],
    ...written.map((name): [string, undefined] => [`${DEFAULT_OUT}/${name}`, undefined]),
    ["build", "build/a/b"], ["build/a", "build/a/b"], ["build/a/b", "build/a/b"],
    ["build/a/b/source", "build/a/b"], ["build/a/b/binding", "build/a/b"],
  ];

  describe.each([
    ["to a directory outside", (c: Checkout) => c.outside],
    ["to a missing target", (c: Checkout) => join(c.outside, "missing")],
    ["to a directory in the checkout", (c: Checkout) => join(c.repo, "tools")],
    ["to a file outside", (c: Checkout) => join(c.outside, "marker")],
    ["with a relative target", () => "."],
  ] as const)("%s", (_name, target) => {
    test.each(cases)("%s (LUMINA_OPENCV_OUT: %s)", (link, out) => {
      const checkout = new Checkout();
      checkout.link(link, target(checkout));
      expectRefused(
        checkout, () => checkout.run(out && join(checkout.repo, out)),
        `symbolic link: ${join(checkout.repo, link)}`,
      );
    });
  });
});

test("every rm in the scripts stops if its variable is empty", () => {
  for (const name of ["build.sh", "compile.sh"]) {
    const lines = readFileSync(join(ROOT, SCRIPT_DIR, name), "utf8").split("\n")
      .filter((line) => /(^|[\s;&|({])rm\s/.test(line.replace(/#.*$/, "")));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const variables = line.match(/\$\{?\w+[^}\s"]*\}?/g) ?? [];
      expect(variables.length).toBeGreaterThan(0);
      for (const variable of variables) expect(variable).toMatch(/^\$\{\w+:\?\}$/);
    }
  }
});

test("the scripts have valid syntax", () => {
  for (const name of ["build.sh", "compile.sh"]) {
    const result = spawnSync("/bin/bash", ["-n", join(ROOT, SCRIPT_DIR, name)], { encoding: "utf8" });
    expect([result.status, result.stderr]).toEqual([0, ""]);
  }
});
