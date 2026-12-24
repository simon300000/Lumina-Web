// SPDX-License-Identifier: AGPL-3.0-only
// The cases are from commit f3c7bfe7 (tests/lib-browser).
//
// web/src/lib/msgpack.ts in a module Worker of each browser, with the reference data of msgpack 1.2.4 that
// web/test/lib/msgpack.test.ts uses. Nothing is sampled or regenerated.
//
// Pass criteria (class E, no tolerance):
// - The Worker has no Buffer, process or require.
// - Every decode case gives the same typed value as Python, every encode case the same bytes, and every
//   re-pack equals Python's packb(unpackb(data)).
// - Every error, after it has been sent from the Worker and rebuilt in the page, has the registered class,
//   the message and the fields of Python's error, and is an instance of exactly the classes of Python's bases.
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { fixtureJson } from "../../../web/test/lib/fixtures";
import { check, eachCase, test, valueOf, type Outcome } from "./library";

interface Case {
  h?: string;
  z?: string;
  in?: unknown;
  ok?: unknown;
  sha?: string;
  repack?: string;
  out?: string | { len: number; sha: string };
  err?: { cls: string; msg?: string; u?: [number, number, string]; fields?: any };
}
type MsgpackOutcome = Outcome & { detail?: { unpacked: string; extra: string } };

const data = fixtureJson("msgpack/cases.json") as { decode: Case[]; encode: Case[] };

/** The checked classes that an error of each registered name is an instance of. */
const INSTANCES: Record<string, string[]> = {
  ValueError: ["ValueError"],
  TypeError: ["TypeError"],
  OverflowError: ["OverflowError"],
  UnicodeDecodeError: ["UnicodeDecodeError", "UnicodeError", "ValueError"],
  UnicodeEncodeError: ["UnicodeEncodeError", "UnicodeError", "ValueError"],
  "msgpack.FormatError": ["ValueError", "msgpack.FormatError", "msgpack.UnpackException"],
  "msgpack.StackError": ["ValueError", "msgpack.StackError", "msgpack.UnpackException"],
  "msgpack.ExtraData": ["ValueError", "msgpack.ExtraData"],
};

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex").slice(0, 24);
const inputHex = (c: Case) => (c.z !== undefined ? inflateSync(Buffer.from(c.z, "base64")).toString("hex") : c.h!);
const decodeName = (c: Case, index: number) => `decode #${index} ${(c.h ?? "").slice(0, 60)}`;

function checkError(outcome: MsgpackOutcome, want: NonNullable<Case["err"]>, what: string) {
  const { error } = outcome;
  if (!error) throw new Error(`${what}: expected ${want.cls}, but the call succeeded`);
  check([error.registered, error.name], what).toEqual([want.cls, want.cls.replace("msgpack.", "")]);
  // Python names its own type here, so only the form of the message can be the same.
  if (want.cls === "TypeError" && want.msg?.startsWith("can not serialize '")) {
    check(error.message, what).toMatch(/^can not serialize '.+' object$/);
  } else if (want.msg !== undefined) {
    check(error.message, what).toBe(want.msg);
  }
  check(error.instances, what).toEqual(INSTANCES[want.cls]);
  if (want.u) check([error.fields.start, error.fields.end, error.fields.reason], what).toEqual(want.u);
  if (want.cls === "UnicodeDecodeError") check(error.fields.encoding, what).toBe("utf-8");
  if (want.cls === "msgpack.ExtraData") {
    check(outcome.detail?.extra, what).toBe(want.fields.extra);
    if (want.fields.unpacked) check(outcome.detail?.unpacked, what).toBe(JSON.stringify(want.fields.unpacked));
    else check(sha(outcome.detail!.unpacked), what).toBe(want.fields.unpacked_sha);
  }
}

test("the Worker and the page have no Node globals", async ({ page, run }) => {
  const none = { buffer: "undefined", process: "undefined", require: "undefined" };
  check(await run("msgpack", "environment")).toEqual(none);
  check(await page.evaluate(() => window.libTest.page())).toEqual(none);
});

test("E: unpackb matches Python", async ({ run }) => {
  const cases = data.decode;
  const results: MsgpackOutcome[] = await run("msgpack", "decode", cases.map(inputHex));
  check(results.length).toBe(cases.length);
  check(cases.length).toBeGreaterThan(5000);
  await eachCase(cases, decodeName, (c, index) => {
    const what = decodeName(c, index);
    if (c.err) return checkError(results[index], c.err, what);
    const value: string = valueOf(results[index], what);
    if (c.ok) check(value, what).toBe(JSON.stringify(c.ok));
    else check(sha(value), what).toBe(c.sha);
  });
});

test("E: packb(unpackb(data)) matches Python", async ({ run }) => {
  const cases = data.decode.filter((c) => c.repack !== undefined);
  const results: Outcome[] = await run("msgpack", "repack", cases.map(inputHex));
  check(results.length).toBe(cases.length);
  check(cases.length).toBeGreaterThan(100);
  await eachCase(cases, decodeName, (c, index) => {
    const what = `repack ${decodeName(c, index)}`;
    check(valueOf(results[index], what), what).toBe(c.repack);
  });
});

test("E: packb matches Python", async ({ run }) => {
  const cases = data.encode;
  const name = (c: Case, index: number) => `encode #${index} ${JSON.stringify(c.in).slice(0, 80)}`;
  const results: MsgpackOutcome[] = await run("msgpack", "encode", cases.map((c) => c.in));
  check(results.length).toBe(cases.length);
  check(cases.length).toBeGreaterThan(300);
  await eachCase(cases, name, (c, index) => {
    const what = name(c, index);
    if (c.err) return checkError(results[index], c.err, what);
    const value: string = valueOf(results[index], what);
    if (typeof c.out === "string") return check(value, what).toBe(c.out);
    const bytes = Buffer.from(value, "hex");
    check([bytes.length, sha(bytes)], what).toEqual([c.out!.len, c.out!.sha]);
  });
});
