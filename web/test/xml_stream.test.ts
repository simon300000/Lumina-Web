// SPDX-License-Identifier: AGPL-3.0-only
// Compares the streaming XML parser with Python's ElementTree (expat)
// (tests/fixtures/merged_threemf/xml.json.gz from tools/oracle/gen_xml_stream.py).
//
// Rules, committed before the first run of the Web code:
// - events (with tags, attributes and their order), the tree (text, tails) and ET.tostring: exact;
// - errors: the same events before them, and the same type and text, including line and column;
// - every document is fed whole, in single bytes and in 7-byte chunks, with the same result;
// - numbers: float() as float64 and float32, and int() as uint32: the same bits or the same error.
import { createHash } from "node:crypto";
import { gunzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  XmlStreamParser, XmlTreeBuilder, type XmlElement, parseFloatRange, parseUint32Range, parseXml, xmlToString,
} from "../src/lib/xml_stream.ts";
import { fixtureBytes } from "./support/threemf.ts";

const reference = JSON.parse(new TextDecoder().decode(gunzipSync(fixtureBytes("merged_threemf/xml.json.gz")))) as {
  cases: any[];
  numbers: [text: string, float: unknown, float32: unknown, uint32: unknown][];
};

function tree(element: XmlElement): unknown[] {
  return [element.tag, [...element.attrib], element.text, element.tail, element.children.map(tree)];
}

function parse(data: Uint8Array, chunkSize: number): any {
  const events: unknown[] = [];
  const builder = new XmlTreeBuilder();
  const result: any = {};
  const parser = new XmlStreamParser({
    start(tag, attributes) {
      builder.start(tag, attributes);
      events.push(["start", tag, attributes.entries()]);
    },
    end(tag) {
      events.push(["end", tag, [...builder.current!.attrib]]);
      builder.end();
    },
    text: (text) => builder.text(text),
  });
  try {
    for (let start = 0; start < data.length; start += chunkSize) parser.feed(data.subarray(start, start + chunkSize));
    parser.close();
    const root = builder.close();
    result.tree = tree(root);
    result.text = xmlToString(root);
  } catch (error: any) {
    result.error = [error.name, error.message];
  }
  result.events = events;
  return result;
}

/** `json.dumps(value, ensure_ascii=True)`. */
function dumps(value: any): string {
  if (Array.isArray(value)) return `[${value.map(dumps).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).map(([key, item]) => `${dumps(key)}: ${dumps(item)}`).join(", ")}}`;
  }
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (char) =>
    (char === "\u007f" ? char : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

describe("XmlStreamParser", () => {
  const groups = new Map<string, any[]>();
  for (const item of reference.cases) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  for (const [group, items] of groups) {
    it(`${group} (${items.length})`, () => {
      const different: any[] = [];
      for (const item of items) {
        const data = new Uint8Array(Buffer.from(item.data, "base64"));
        for (const size of [Math.max(1, data.length), 1, 7]) {
          const actual = dumps(parse(data, size));
          const same = item.sha256
            ? createHash("sha256").update(actual).digest("hex") === item.sha256
            : actual === dumps(item.result);
          if (same) continue;
          different.push({
            size, data: Buffer.from(data).toString("latin1").slice(0, 600),
            actual: actual.slice(0, 600), expected: item.result ?? item.error,
          });
          break;
        }
      }
      expect(different.slice(0, 20), `${different.length} different`).toEqual([]);
    }, 120_000);
  }

  it("parses complete documents like ET.fromstring", () => {
    const root = parseXml("<a><b k='1'>x</b>y<b/></a>");
    expect(tree(root)).toEqual([
      "a", [], null, null, [["b", [["k", "1"]], "x", "y", []], ["b", [], null, null, []]],
    ]);
  });
});

function hexFloat(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value < 0 ? "-inf" : "inf";
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const sign = bits >> 63n ? "-" : "";
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = (bits & 0xfffffffffffffn).toString(16).padStart(13, "0");
  if (exponent === 0 && /^0+$/.test(fraction)) return `${sign}0x0.0p+0`;
  const power = exponent === 0 ? -1022 : exponent - 1023;
  return `${sign}0x${exponent === 0 ? 0 : 1}.${fraction}p${power < 0 ? "" : "+"}${power}`;
}

describe("number texts", () => {
  const outcome = (call: () => unknown): unknown => {
    try {
      return call();
    } catch (error: any) {
      return [error.name, error.message];
    }
  };

  it(`matches float() and int() (${reference.numbers.length})`, () => {
    const different: unknown[] = [];
    for (const [text, float, float32, uint32] of reference.numbers) {
      const padded = `12${text}34`;
      const end = padded.length - 2;
      const actual = [
        text,
        outcome(() => hexFloat(parseFloatRange(padded, 2, end))),
        outcome(() => hexFloat(Math.fround(parseFloatRange(padded, 2, end)))),
        outcome(() => parseUint32Range(padded, 2, end)),
      ];
      if (JSON.stringify(actual) !== JSON.stringify([text, float, float32, uint32])) {
        different.push({ actual, expected: [text, float, float32, uint32] });
      }
    }
    expect(different).toEqual([]);
  });
});
