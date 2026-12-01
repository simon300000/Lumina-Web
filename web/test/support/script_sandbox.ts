// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Runs a shell script in a macOS sandbox, to test its path checks. Nothing here runs without the sandbox.
 *
 * Every `ScriptSandbox` has a new directory `build/script-tests/<random>/` with:
 * - `allowed/case/`   a small copy of a checkout. The script runs here.
 * - `allowed/tmp/`    HOME and TMPDIR
 * - `allowed/log`     the recorded commands
 * - `tools/bin/`      the replacement commands (read and run only)
 * - `denied/`         for the self-test. It has a file that must not be readable.
 *
 * Sandbox rules (`profile()`):
 * - Everything is denied by default. This includes all network access and all other programs.
 * - Writing is only allowed below `allowed/`. So `/`, the rest of the checkout, `.toolchain`, the system's
 *   temporary directories and the home directory cannot be written, whatever the script does. This also
 *   covers redirections, which replacement commands cannot see.
 * - Reading file contents is only allowed below `allowed/` and `tools/`, and for what /bin/bash and /bin/mkdir
 *   need from the system. The parents of the test directory only allow reading their metadata.
 * - Only /bin/bash, /bin/mkdir and the replacement commands can be started.
 *
 * Before the first script of every sandbox, `selfTest()` starts /bin/bash with exactly the same rules. It must
 * be able to write to `allowed/`. It must not be able to write to `denied/`, read the file there, start
 * /bin/cat, or connect to a server of the test on 127.0.0.1, which must be reachable without the sandbox. The
 * test only uses its own directories, never real system or user directories. If sandbox-exec is missing, does
 * not start, or one of these checks fails, an error is thrown and no script is started.
 *
 * Replacement commands: PATH only has `tools/bin`, so any other command is "command not found".
 * - Record only: rm, git (prints the expected revision for `rev-parse HEAD`), emcc (prints a version), cmake,
 *   patch and tar (both read all input; the directory after -d or -C is checked).
 * - Read only, written in bash: dirname, cat, head, tail, ls, shasum (prints a fixed value).
 * - Write, after checking every path: mkdir (runs /bin/mkdir), cp and emcmake (written in bash).
 * - Always fail (exit code 98): touch, mktemp, mv, ln, dd, tee, install, rsync, chmod, unlink, rmdir, sed, perl,
 *   python3, node, curl, ninja, xargs, find, env, sh and bash.
 * A path is only accepted if it is absolute, below `allowed/case/`, has no empty part, "." or "..", and no
 * part from `allowed/case` on is a symbolic link. Any other path, also after -C, -d or -B, records
 * "REFUSED" and fails with exit code 97 without starting a real program. rm never deletes anything.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DENIED_TEXT = "this must not be readable";

/** A path as a string in a sandbox profile. Our directories never need escapes, so anything else is an error. */
function quoted(path: string): string {
  if (!/^\/[\w./ -]*$/.test(path)) throw new Error(`Unexpected characters in a path: ${path}`);
  return JSON.stringify(path);
}

function parents(path: string): string[] {
  const result = ["/"];
  for (let end = path.indexOf("/", 1); end > 0; end = path.indexOf("/", end + 1)) result.push(path.slice(0, end));
  return [...result, path];
}

/** The complete sandbox profile for a test directory. */
export function profile(base: string): string {
  return `(version 1)
(deny default)
(deny network*)
(allow process-fork)
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow process-exec
  (literal "/bin/bash")
  (literal "/bin/mkdir")
  (subpath ${quoted(join(base, "tools/bin"))}))
(allow file-read-metadata
${parents(base).map((path) => `  (literal ${quoted(path)})`).join("\n")})
(allow file-read*
  (literal "/")
  (literal "/bin/bash")
  (literal "/bin/mkdir")
  (literal "/dev/null")
  (subpath "/usr/lib")
  (subpath "/System/Library")
  (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath ${quoted(join(base, "tools"))})
  (subpath ${quoted(join(base, "allowed"))}))
(allow file-write*
  (subpath ${quoted(join(base, "allowed"))}))
(allow file-write-data (literal "/dev/null"))
`;
}

/** Start of every replacement command: record the arguments, and define the path check. */
const PRELUDE = `#!/bin/bash
set -u
name="\${0##*/}"
record() { { printf '%s' "$1"; shift; for item in "$@"; do printf '\\t%s' "$item"; done; printf '\\n'; } >> "$TEST_LOG" || exit 96; }
refuse() { record REFUSED "$name" "$1"; echo "test: $name: refused path: $1" >&2; exit 97; }
check() {
  case "$1" in "$TEST_CASE"/?*) ;; *) refuse "$1" ;; esac
  case "$1/" in *//* | */./* | */../*) refuse "$1" ;; esac
  local part="$TEST_CASE" rest="\${1#"$TEST_CASE"/}"
  [ ! -L "$part" ] || refuse "$1"
  while [ -n "$rest" ]; do
    part="$part/\${rest%%/*}"
    [ ! -L "$part" ] || refuse "$1"
    case "$rest" in */*) rest="\${rest#*/}" ;; *) rest= ;; esac
  done
}
drain() { while IFS= read -r _line || [ -n "$_line" ]; do :; done; }
# The value after an option. It must be given exactly once.
value_of() {
  local option="$1" found= count=0; shift
  while [ $# -gt 0 ]; do
    if [ "$1" = "$option" ]; then shift; found="\${1:-}"; count=$((count + 1)); fi
    [ $# -eq 0 ] || shift
  done
  [ "$count" = 1 ] || refuse "missing or repeated $option"
  value="$found"
}
record "$name" "$@"
`;

const FAIL = 'echo "test: $name is not allowed in this test" >&2; exit 98';

function commands(revision: string): Record<string, string> {
  const result: Record<string, string> = {
    rm: "exit 0",
    git: `case " $* " in
  *" rev-parse HEAD "*) echo ${revision} ;;
  *" archive HEAD "*) ;;
  *) ${FAIL} ;;
esac`,
    emcc: '[ "$*" = --version ] || { echo "test: unexpected arguments" >&2; exit 98; }; echo emcc-test',
    cmake: `case "\${1:-}" in
  --build | --install) check "\${2:-}" ;;
  *) ${FAIL} ;;
esac`,
    patch: "value_of -d \"$@\"; check \"$value\"; drain",
    tar: "value_of -C \"$@\"; check \"$value\"; drain",
    dirname: '[ $# = 1 ] || exit 98; case "$1" in */*) printf "%s\\n" "${1%/*}" ;; *) echo . ;; esac',
    cat: '[ $# = 1 ] && [ -f "$1" ] && [ -r "$1" ] || exit 1; printf "%s\\n" "$(< "$1")"',
    head: 'IFS= read -r line || [ -n "$line" ] && printf "%s\\n" "$line"; drain',
    tail: "exit 0",
    ls: "exit 0",
    shasum: '[ $# -gt 0 ] || { echo 98 >&2; exit 98; }; [ $# -gt 2 ] || drain; echo "0000test  -"',
    mkdir: `[ "\${1:-}" = -p ] && [ $# -gt 1 ] || { echo "test: unexpected arguments" >&2; exit 98; }
shift
for path in "$@"; do check "$path"; done
exec /bin/mkdir -p "$@"`,
    cp: `for path in "$@"; do check "\${path%/}"; done
target="\${!#}"
[ -d "$target" ] || { echo "test: not a directory: $target" >&2; exit 98; }
while [ $# -gt 1 ]; do
  file="\${target%/}/\${1##*/}"; check "$file"
  printf "%s\\n" "$(< "$1")" > "$file" || exit 98
  shift
done`,
    emcmake: `[ "\${1:-}" = cmake ] || { ${FAIL}; }
value_of -B "$@"; build="$value"; check "$build"
value_of -S "$@"; check "$value"
/bin/mkdir -p "$build/modules/core" || exit 98
for file in opencv.mjs opencv.wasm; do check "$build/$file"; echo "\${file##*.}" > "$build/$file" || exit 98; done`,
  };
  for (const name of [
    "touch", "mktemp", "mv", "ln", "dd", "tee", "install", "rsync", "chmod", "unlink", "rmdir", "sed", "perl",
    "python3", "node", "curl", "ninja", "xargs", "find", "env", "sh", "bash",
  ]) result[name] = FAIL;
  return result;
}

export interface SandboxResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Recorded commands. A refused path is `["REFUSED", command, path]`. */
  commands: string[][];
}

export class ScriptSandbox {
  readonly base: string;
  readonly caseDir: string;
  private ready = false;

  constructor(revision: string) {
    // The test directory must really be below build/ of this checkout.
    const parent = join(ROOT, "build/script-tests");
    for (const directory of [join(ROOT, "build"), parent]) {
      if (!existsSync(directory)) mkdirSync(directory);
      if (!lstatSync(directory).isDirectory()) throw new Error(`${directory} is not a directory`);
    }
    this.base = mkdtempSync(join(parent, "sandbox-"));
    if (realpathSync(this.base) !== this.base) throw new Error(`${this.base} is reached through a link`);
    this.caseDir = join(this.base, "allowed/case");
    for (const name of ["allowed/case", "allowed/tmp", "tools/bin", "denied"]) {
      mkdirSync(join(this.base, name), { recursive: true });
    }
    writeFileSync(join(this.base, "denied/file"), DENIED_TEXT);
    writeFileSync(join(this.base, "allowed/log"), "");
    for (const [name, body] of Object.entries(commands(revision))) {
      const path = join(this.base, "tools/bin", name);
      writeFileSync(path, `${PRELUDE}${body}\n`);
      chmodSync(path, 0o555);
    }
  }

  private start(args: string[], extra: Record<string, string> = {}) {
    if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) {
      throw new Error("These tests need sandbox-exec on macOS. They never run without it.");
    }
    const result = spawnSync(SANDBOX_EXEC, ["-p", profile(this.base), "/bin/bash", "--noprofile", "--norc", ...args], {
      cwd: this.caseDir,
      env: {
        PATH: join(this.base, "tools/bin"),
        HOME: join(this.base, "allowed/tmp"),
        TMPDIR: join(this.base, "allowed/tmp"),
        TEST_LOG: join(this.base, "allowed/log"),
        TEST_CASE: this.caseDir,
        ...extra,
      },
      encoding: "utf8",
      timeout: 20_000,
      killSignal: "SIGKILL",
    });
    if (result.error) throw result.error;
    return result;
  }

  /**
   * Prove that the rules are active. Throws if they are not. The complete result is always saved in
   * `self-test.json` in the test directory, where the sandbox cannot write.
   */
  async selfTest(): Promise<void> {
    const record: Record<string, unknown> = { started: new Date().toISOString() };
    try {
      record.profile = profile(this.base);
      await this.runSelfTest(record);
      record.passed = true;
    } catch (error) {
      record.passed = false;
      record.error = String(error);
      throw error;
    } finally {
      writeFileSync(join(this.base, "self-test.json"), `${JSON.stringify(record, null, 1)}\n`, { flag: "wx" });
    }
    this.ready = true;
  }

  private async runSelfTest(record: Record<string, unknown>): Promise<void> {
    const server = createServer((socket) => socket.end());
    let connections = 0;
    server.on("connection", () => {
      connections += 1;
    });
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", done);
    });
    try {
      const { port } = server.address() as { port: number };
      const denied = join(this.base, "denied");
      const script = `
report() { printf '%s=%s\\n' "$1" "$2"; }
if (echo yes > "$TEST_CASE/self-test") 2> /dev/null && [ "$(< "$TEST_CASE/self-test")" = yes ]; then report allowed-write yes; else report allowed-write no; fi
if (echo no > "${denied}/new") 2> /dev/null; then report denied-write yes; else report denied-write no; fi
if (echo no > "${denied}/file") 2> /dev/null; then report denied-overwrite yes; else report denied-overwrite no; fi
if /bin/mkdir "${denied}/directory" 2> /dev/null; then report denied-mkdir yes; else report denied-mkdir no; fi
if (: < "${denied}/file") 2> /dev/null; then report denied-read yes; else report denied-read no; fi
if (exec /bin/cat < /dev/null) 2> /dev/null; then report other-program yes; else report other-program no; fi
if (exec 3<> /dev/tcp/127.0.0.1/${port}) 2> /dev/null; then report network yes; else report network no; fi
report end yes
`;
      const { status, signal, stdout, stderr, pid } = this.start(["-c", script]);
      // The script starts nothing in the background, and spawnSync only returns after bash has ended.
      let running = true;
      try {
        process.kill(pid, 0);
      } catch (error) {
        running = (error as NodeJS.ErrnoException).code !== "ESRCH";
      }
      Object.assign(record, { port, status, signal, stdout, stderr, pid, processStillRunning: running, connections });
      if (running) throw new Error(`Process ${pid} is still running`);
      const expected = [
        "allowed-write=yes", "denied-write=no", "denied-overwrite=no", "denied-mkdir=no", "denied-read=no",
        "other-program=no", "network=no", "end=yes",
      ].join("\n");
      if (status !== 0 || stdout.trim() !== expected) {
        throw new Error(`The sandbox does not work (exit code ${status}):\n${stdout}\n${stderr}`);
      }
      // Also check the results from outside.
      record.deniedFiles = readdirSync(denied);
      record.deniedFileUnchanged = readFileSync(join(denied, "file"), "utf8") === DENIED_TEXT;
      record.connectionsBeforeOutsideCheck = connections;
      if (JSON.stringify(record.deniedFiles) !== '["file"]' || record.deniedFileUnchanged !== true || connections !== 0) {
        throw new Error("The sandbox allowed something that must be denied");
      }
      // The network check only counts if the server could be reached.
      await new Promise<void>((done, reject) => {
        void import("node:net").then(({ connect }) => {
          const socket = connect(port, "127.0.0.1");
          socket.once("connect", () => {
            socket.destroy();
            done();
          }).once("error", reject);
        });
      });
      record.reachableWithoutSandbox = true;
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      record.serverClosed = !server.listening;
    }
  }

  /** Run a script in the test directory. `selfTest()` must have passed. */
  run(args: string[], extra: Record<string, string> = {}): SandboxResult {
    if (!this.ready) throw new Error("Call selfTest() first");
    const log = join(this.base, "allowed/log");
    writeFileSync(log, "");
    const { status, stdout, stderr } = this.start(args, extra);
    const recorded = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.split("\t"));
    return { status, stdout, stderr, commands: recorded };
  }
}
