// SPDX-License-Identifier: AGPL-3.0-only
// Helpers for the *.spec.ts files, run in Node. The modules of web/src/lib run in a real module Worker of
// each browser. Only run these tests with `pnpm test:e2e tests/e2e/lib`, which separates them from the
// user's folders.
//
// Arrays keep their type and bytes on the whole way: Playwright sends typed arrays, -0, NaN and bigint
// between Node and the page as they are, and the page and the Worker use structured cloning (checked by
// transport.spec.ts).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test as base } from "@playwright/test";
import { REPO_DIR, Site } from "../fixtures";

export interface Outcome {
  value?: any;
  error?: { registered: string | null; name: string; message: string; fields: Record<string, unknown>; instances: string[] };
}

/** Calls a case (a function of cases/<module>.ts) in the Worker of a new page. */
export type Run = (module: string, name: string, ...args: unknown[]) => Promise<any>;

export const test = base.extend<{ run: Run }, { library: Site }>({
  library: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, workerInfo) => {
      // Every Playwright worker builds its own copy. This is not part of the site.
      const directory = join(REPO_DIR, "build/e2e-lib", String(workerInfo.workerIndex));
      const options = ["--config", "../tests/e2e/lib/vite.config.ts", "--outDir", directory, "--emptyOutDir"];
      execFileSync("pnpm", ["exec", "vite", "build", ...options], {
        cwd: join(REPO_DIR, "web"),
        stdio: ["ignore", "ignore", "inherit"],
      });
      const site = new Site(directory);
      await site.start();
      await use(site);
      await site.stop();
    },
    { scope: "worker", timeout: 120_000 },
  ],
  run: async ({ page, library }, use, testInfo) => {
    testInfo.setTimeout(180_000);
    await page.goto(library.url);
    await page.waitForFunction(() => window.libTest !== undefined);
    await use((module, name, ...args) =>
      page.evaluate(([m, n, a]) => window.libTest.run(m, n, ...a), [module, name, args] as const));
  },
});

/** The checked classes that an error of each class is an instance of. */
const INSTANCES: Record<string, string[]> = { ValueError: ["ValueError"], IndexError: ["IndexError", "LookupError"] };

/** Like expect(), but the test goes on, so that it reports every difference. It still fails. */
export const check = expect.soft;

/** Runs the checks of every case. If one throws, its test fails with the name of the case, and the others still run. */
export async function eachCase<T>(
  cases: readonly T[], name: (item: T, index: number) => string, run: (item: T, index: number) => void | Promise<void>,
): Promise<void> {
  for (const [index, item] of cases.entries()) {
    try {
      await run(item, index);
    } catch (error) {
      check(String(error), name(item, index)).toBe("no error");
    }
  }
}

/** Checks an error after it has been sent from the Worker and rebuilt in the page. */
export function expectError(outcome: Outcome, registered: string, message: string, what: string): void {
  const { error } = outcome;
  if (!error) throw new Error(`${what}: expected ${registered}, but the call succeeded`);
  check([error.registered, error.name, error.message], what).toEqual([registered, registered, message]);
  check(error.instances, what).toEqual(INSTANCES[registered]);
}

/** The value of a call that must succeed. */
export function valueOf(outcome: Outcome, what: string): any {
  if (outcome.error) throw new Error(`${what}: unexpected ${outcome.error.name}: ${outcome.error.message}`);
  return outcome.value;
}

/** A stored result: a complete array with this key, if there is one, and always its SHA-256. */
export interface Stored {
  key: string;
  shape: number[];
  dtype?: string;
  sha256: string;
}

/** Compares with the complete result if there is one, and with the SHA-256 as the Node test does. */
export function expectStored(
  actual: Int32Array | Float64Array, want: Stored, stored: Record<string, { data: any }>,
  digest: "always" | "if not stored", what: string,
): void {
  check(actual.length, what).toBe(want.shape.reduce((a, b) => a * b, 1));
  const full = stored[want.key];
  if (full) expectSame(actual, full.data, what);
  if (full && digest === "if not stored") return;
  const hash = createHash("sha256").update(`${actual instanceof Float64Array ? "<f8" : "<i4"}|${want.shape.join(",")}|`);
  hash.update(new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength));
  check(hash.digest("hex"), what).toBe(want.sha256);
}

/**
 * Same type, length and values. NaN equals NaN, but -0 and 0 differ, as with toEqual() in the Node tests.
 * Reports every difference: up to 50 in the message, and all of them in a file in test-results/.
 */
export function expectSame(actual: Int32Array | Float64Array, wanted: Int32Array | Float64Array, what: string): void {
  check([actual.constructor.name, actual.length], what).toEqual([wanted.constructor.name, wanted.length]);
  const text = (x: number | undefined) => (Object.is(x, -0) ? "-0" : String(x));
  const differences: string[] = [];
  for (let i = 0; i < Math.max(actual.length, wanted.length); i++) {
    if (!Object.is(actual[i], wanted[i])) differences.push(`[${i}] ${text(actual[i])}, expected ${text(wanted[i])}`);
  }
  let summary = `${what}: ${differences.length} differences`;
  if (differences.length > 50) {
    const info = base.info();
    // Every such comparison adds an error, so the name is new.
    const file = info.outputPath(`differences-${info.errors.length}.txt`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${what}\n${differences.join("\n")}\n`);
    summary += `, all in ${file}`;
  }
  check(differences.slice(0, 50), summary).toEqual([]);
}
