// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares `python_url.ts` with `urllib.parse` from CPython 3.12.16 (`tools/oracle/gen_lib_text.py`).
 *
 * Rules, written before `python_url.ts` existed (level E, no tolerance):
 * - The same URLs are accepted. Every part has the same value, with the same difference between null and "".
 *   `urlparse` also has `params`. Errors have the same class and text.
 * - Parsing never fails because of the port. Only reading `port` throws, with the same class and text, and it
 *   throws again each time.
 * - `urljoin`, `quote` (for `safe` "" and "/", and "/" if it is missing) and `unquote` have the same results and
 *   errors, also for lone surrogates and invalid UTF-8.
 * - JavaScript errors are never accepted.
 * Upstream uses no other functions of `urllib.parse`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { serializeError } from "../../src/engine/errors";
import { quote, unquote, urljoin, urlparse, urlsplit } from "../../src/lib/python_url";

type Result<T> = { value: T } | { error: string; message: string };
type Parsed = { value: Record<string, string | null>; port: Result<number | null> } | { error: string; message: string };

const reference = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/python_url.json", import.meta.url), "utf8"),
) as {
  parse: { url: string; urlsplit: Parsed; urlparse: Parsed }[];
  join: ({ base: string; url: string } & Result<string>)[];
  quote: (({ text: string } | { code_points: number[] }) & { safe: "" | "/" } & Result<string>)[];
  unquote: ({ text: string } & Result<string>)[];
};

function attempt<T>(call: () => T): Result<T> {
  try {
    return { value: call() };
  } catch (error) {
    const name = serializeError(error).registered;
    if (name === null) throw error;
    return { error: name, message: (error as Error).message };
  }
}

const expected = <T>(item: Result<T>): Result<T> =>
  "error" in item ? { error: item.error, message: item.message } : { value: item.value };

/** Compare many cases in one test, and show the inputs of those that differ. */
function compare<T extends object>(cases: T[], run: (item: T) => [unknown, unknown], input: (item: T) => unknown): void {
  const different = cases.flatMap((item) => {
    const [actual, wanted] = run(item);
    return JSON.stringify(actual) === JSON.stringify(wanted) ? [] : [{ input: input(item), actual, wanted }];
  });
  expect(different).toEqual([]);
}

it("has the expected reference cases", () => {
  expect(reference.parse).toHaveLength(1010);
  expect(reference.parse.filter((item) => "error" in item.urlsplit)).toHaveLength(177);
  expect(reference.parse.filter((item) => "port" in item.urlsplit && "error" in item.urlsplit.port)).toHaveLength(56);
  expect([reference.join, reference.quote, reference.unquote].map((cases) => cases.length)).toEqual([1716, 300, 461]);
});

describe.each([["urlsplit", urlsplit], ["urlparse", urlparse]] as const)("%s", (name, parse) => {
  it("matches Python", () => {
    compare(reference.parse, (item) => {
      const wanted = item[name];
      const parsed = attempt(() => parse(item.url) as unknown as Record<string, unknown>);
      if ("error" in wanted || "error" in parsed) return [parsed, "error" in wanted ? wanted : wanted.value];
      const actual = Object.fromEntries(Object.keys(wanted.value).map((key) => [key, parsed.value[key]]));
      const port = () => attempt(() => parsed.value.port);
      return [{ value: actual, port: port(), again: port() }, { value: wanted.value, port: wanted.port, again: wanted.port }];
    }, (item) => item.url);
  });

  it("has no other properties", () => {
    const keys = ["scheme", "netloc", "path", "query", "fragment", "username", "password", "hostname", "port"];
    expect(Object.keys(parse("https://u:p@h:1/a;b?c#d")).sort()).toEqual(
      [...keys, ...(name === "urlparse" ? ["params"] : [])].sort(),
    );
  });
});

it("urljoin matches Python", () => {
  compare(reference.join, (item) => [attempt(() => urljoin(item.base, item.url)), expected(item)],
    ({ base, url }) => ({ base, url }));
});

describe("quote", () => {
  const textOf = (item: (typeof reference.quote)[number]) =>
    "text" in item ? item.text : String.fromCodePoint(...item.code_points);

  it("matches Python", () => {
    compare(reference.quote, (item) => [attempt(() => quote(textOf(item), item.safe)), expected(item)],
      (item) => [textOf(item), item.safe]);
  });

  it('uses safe="/" by default', () => {
    compare(reference.quote.filter((item) => item.safe === "/"),
      (item) => [attempt(() => quote(textOf(item))), expected(item)], textOf);
  });
});

it("unquote matches Python", () => {
  compare(reference.unquote, (item) => [attempt(() => unquote(item.text)), expected(item)], (item) => item.text);
});
