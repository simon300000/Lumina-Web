// SPDX-License-Identifier: AGPL-3.0-only
// Proves that the network guard refuses every way to leave this machine before a connection or DNS query, and
// that a refusal at any time makes the test run fail. Everything runs in child processes with a safety net
// below the guard (`network_guard_cases/sentinel.ts`), and only uses reserved names and addresses.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOG_VARIABLE } from "./network_guard_log";

const web = fileURLToPath(new URL("../", import.meta.url));
const logs = fileURLToPath(new URL("../../build/network-guard/", import.meta.url));

function runNode(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  // The child must not think that it is part of this run. NODE_USE_SYSTEM_CA makes Node read the system's
  // certificates, which can take many seconds and is not needed here.
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(VITEST|TEST$|NODE_|FORCE_COLOR|LUMINA_NETWORK_GUARD)/.test(name)));
  return new Promise((resolve) => {
    execFile(process.execPath, args, {
      cwd: web, env: { ...inherited, NO_COLOR: "1", ...env }, timeout: 50_000, maxBuffer: 1 << 26,
    }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code ?? -1), stdout, stderr }));
  });
}

it("refuses every way to leave this machine, and nothing else", async () => {
  mkdirSync(logs, { recursive: true });
  const log = `${logs}probe-${crypto.randomUUID()}.jsonl`;
  const result = await runNode(
    ["--experimental-eventsource", "test/network_guard_cases/probe.ts"], { [LOG_VARIABLE]: log });
  expect(result.stderr).not.toContain("SENTINEL");
  expect(result.code).toBe(0);
  const report = JSON.parse(result.stdout) as {
    refused: { name: string; host: string; error: string | null; refusals: number; leaked: string[] }[];
    allowed: { name: string; error: string | null; refusals: number; leaked: string[] }[];
    webSocket: { error: string | null; refusals: number };
    total: number;
  };
  // 100 functions with 6 hosts each in Node 24. A newer Node may only add some.
  expect(report.refused.length).toBeGreaterThanOrEqual(600);
  for (const entry of report.refused) {
    // An EventSource does not report the reason of a failed redirect.
    const error = entry.name === "EventSource redirect" ? "error event" : "network guard:";
    expect(entry).toEqual({ ...entry, error: expect.stringContaining(error) as string, refusals: 1, leaked: [] });
  }
  for (const entry of report.allowed) expect(entry).toEqual({ ...entry, error: null, refusals: 0, leaked: [] });
  expect(report.webSocket).toEqual({ error: "error event", refusals: 0 });
  // The shared log has every refusal.
  expect(report.total).toBe(report.refused.length);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(report.total);
}, 60_000);

it("the safety net of these tests works without the guard", async () => {
  const result = await runNode(["--input-type=module", "-e", `
    const { leaked } = await import("./test/network_guard_cases/sentinel.ts");
    const { default: net } = await import("node:net");
    const { default: dns, lookup } = await import("node:dns");
    const { createSocket } = await import("node:dgram");
    const attempt = async (start) => { try { await start(); } catch {} };
    await attempt(() => net.connect(47113, "192.0.2.1"));
    await attempt(() => fetch("http://192.0.2.1:47113/"));
    await attempt(() => lookup("guard.invalid", () => {}));
    await attempt(() => dns.promises.resolve4("guard.invalid"));
    const socket = createSocket("udp4");
    await attempt(() => socket.send("x", 47113, "192.0.2.1"));
    socket.close();
    console.log(leaked.length);
  `]);
  expect(result.stdout.trim()).toBe("5");
}, 60_000);

describe("a refusal makes the run fail", () => {
  const stages: [stage: string, reportedByTest: boolean][] = [
    ["load", true], ["beforeAll", true], ["test", true], ["afterEach", true], ["afterAll", true],
    ["after the last hook", false],
  ];
  const run = (stage: string) => runNode([
    "node_modules/vitest/vitest.mjs", "run", "--config", "test/network_guard_cases/vitest.config.ts",
  ], { LUMINA_GUARD_STAGE: stage });

  it.concurrent.each(stages)("%s", async (stage, reportedByTest) => {
    const { code, stdout, stderr } = await run(stage);
    expect(stderr).not.toContain("SENTINEL");
    expect(code).toBe(1);
    expect(stderr.includes("Error: Refused external requests: fetch GET http://guard.invalid/")).toBe(reportedByTest);
    expect(stdout.includes("Test Files  1 passed")).toBe(!reportedByTest);
    const log = /^Refused external requests \((.+)\):$/m.exec(stderr)![1];
    const refusals = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { target: string });
    // The file has two tests.
    expect(refusals.map(({ target }) => target)).toEqual(
      Array.from({ length: stage === "afterEach" ? 2 : 1 }, () => "GET http://guard.invalid/"));
  }, 60_000);

  it.concurrent("but a run without external requests passes", async () => {
    const { code, stdout, stderr } = await run("");
    expect(stdout).toContain("Test Files  1 passed");
    expect(stderr).not.toContain("Refused");
    expect(code).toBe(0);
  }, 60_000);
});

it("is installed in this process", () => {
  expect(process.env[LOG_VARIABLE]).toMatch(/\.jsonl$/);
  expect(Object.getOwnPropertySymbols(globalThis)).toContain(Symbol.for("lumina.network_guard"));
});
