// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reading JSON request bodies, compared with FastAPI (tools/oracle/gen_engine_json_body.py; the rules are there).
 *
 * Known differences (see handoff-schema.md): after validation, the router turns values of `Any` fields into plain
 * JavaScript numbers, like `JSON.parse` did before, so that handlers never see `PyFloat` or `bigint`. So 1.0 and 1
 * are the same there, -0.0 is an integer, and integers above 2**53 are rounded; an `int` field is rounded too. Plain
 * objects put names such as "1" first.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type EngineRequest, HTTPException } from "../src/engine/http";
import { APIRouter, RequestValidationError, dispatch } from "../src/engine/router";
import * as t from "../src/engine/schema";
import { floatRepr } from "../src/lib/python_json";

type Case = { route: string; body: string | [string, string, number, string]; status: number; response: unknown };
const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/json_body.json", import.meta.url), "utf8"),
) as { cases: Case[] };

/** Python's `ascii(text)`. */
function ascii(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let result = quote;
  for (let index = 0; index < text.length; index++) {
    const code = text.codePointAt(index)!;
    const isPair = code > 0xffff;
    if (isPair) index++;
    const char = String.fromCodePoint(code);
    if (char === quote || char === "\\") result += `\\${char}`;
    else if (char === "\n") result += "\\n";
    else if (char === "\r") result += "\\r";
    else if (char === "\t") result += "\\t";
    else if (code >= 0x20 && code < 0x7f) result += char;
    else if (code <= 0xff) result += `\\x${code.toString(16).padStart(2, "0")}`;
    else if (code <= 0xffff) result += `\\u${code.toString(16).padStart(4, "0")}`;
    else result += `\\U${code.toString(16).padStart(8, "0")}`;
  }
  return result + quote;
}

function describeValue(value: unknown): unknown {
  if (typeof value === "number") return Number.isInteger(value) ? { int: String(value) } : { float: floatRepr(value) };
  if (typeof value === "string") return { str: ascii(value) };
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map(describeValue);
  return { dict: Object.entries(value as object).map(([key, item]) => [key, describeValue(item)]) };
}

const router = new APIRouter();
const Numbers = t.model("Numbers", {
  whole: t.int().default(0), ratio: t.float().default(0), flag: t.bool().default(false), text: t.str().default(""),
  extra: t.any().default(null),
});
router.post("/numbers", { body: Numbers }, ({ body }) => ({
  whole: String(body.whole),
  // The default is the Python int 0, which is not validated.
  ratio: t.modelFieldsSet(body).has("ratio") ? floatRepr(body.ratio) : "0", flag: body.flag, text: ascii(body.text),
  extra: describeValue(body.extra),
}));
router.post("/any", { body: t.dict(t.any()) }, ({ body }) => describeValue(body));

async function send(item: Case): Promise<{ status: number; response: unknown }> {
  const text = typeof item.body === "string" ? item.body : item.body[0] + item.body[1].repeat(item.body[2]) + item.body[3];
  const request: EngineRequest = {
    method: "POST", path: item.route, query: new URLSearchParams(),
    headers: new Headers({ "content-type": "application/json" }), body: { kind: "text", text },
    signal: new AbortController().signal,
  };
  try {
    const response = await dispatch(router.routes, request);
    return { status: response.status, response: JSON.parse(response.body as string) as unknown };
  } catch (error) {
    if (error instanceof HTTPException) return { status: error.status_code, response: { detail: error.detail } };
    if (error instanceof RequestValidationError) {
      return { status: 422, response: { detail: error.issues.map(({ type, loc }) => ({ type, loc })) } };
    }
    throw error;
  }
}

/** Cases that differ for the reasons at the top of this file. */
// 3, 4, 30, 31: integers above 2**53; 11, 38: 1.0, a large integer and -0.0 in Any; 32, 35: 1.0 in Any;
// 12, 39: the name "1" comes first.
const KNOWN_DIFFERENCES = new Set<number>([3, 4, 11, 12, 30, 31, 32, 35, 38, 39]);

async function differences(): Promise<number[]> {
  const result: number[] = [];
  for (const [index, item] of reference.cases.entries()) {
    const actual = await send(item);
    if (JSON.stringify(actual) !== JSON.stringify({ status: item.status, response: item.response })) result.push(index);
  }
  return result;
}

describe("JSON request bodies", () => {
  it.each(reference.cases.map((item, index) => [index, item] as const).filter(([index]) => !KNOWN_DIFFERENCES.has(index)))(
    "case %i is read like FastAPI", async (_index, item) => {
      const actual = JSON.stringify(await send(item));
      const expected = JSON.stringify({ status: item.status, response: item.response });
      expect(actual, `${actual}\n${expected}`).toBe(expected);
    });

  it.skip("known differences: the cases in KNOWN_DIFFERENCES", () => {});

  it("differs from FastAPI only in the known cases", async () => {
    expect(await differences()).toEqual([...KNOWN_DIFFERENCES]);
  });
});
