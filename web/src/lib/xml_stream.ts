// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * A streaming XML parser that behaves like Python's `xml.etree.ElementTree` with expat 2.9: the same
 * events, tree, serialization, errors and error positions. It supports internal DTD subsets
 * (entities and attribute defaults) and never loads external DTDs or entities.
 *
 * Feed it bytes in chunks of any size. Only incomplete markup is kept between chunks, and reading the
 * attributes of an element creates no objects, so millions of vertices can go directly into typed arrays.
 */
import { LookupError, OverflowError, ParseError, ValueError } from "../engine/errors.ts";
import { pyFloatFromString, pyInt } from "./py_builtins.ts";

// ------------------------------------------------------------------ characters

const enum C {
  Other, NameStart, Digit, Name, Minus, Colon, Space, Cr, Lf, Lt, Gt, Amp, Semicolon, Quote, Apostrophe, Equals,
  Slash, Question, Exclamation, OpenBracket, CloseBracket, Hash, Percent, OpenParen, CloseParen, Asterisk, Plus,
  Comma, Bar, Invalid, Pair, Incomplete,
}

// The decoder puts these lone surrogates in place of invalid bytes and of an incomplete last character.
const INVALID_CHAR = "\udc01";
// An invalid byte that cannot even start a character.
const INVALID_BYTE = "\udc02";
const INCOMPLETE_CHAR = "\udc00";

// Non-ASCII name characters of XML 1.0, 4th edition, as used by expat.
const NAME_START =
  "c0-d6 d8-f6 f8-131 134-13e 141-148 14a-17e 180-1c3 1cd-1f0 1f4-1f5 1fa-217 250-2a8 2bb-2c1 386 388-38a " +
  "38c 38e-3a1 3a3-3ce 3d0-3d6 3da 3dc 3de 3e0 3e2-3f3 401-40c 40e-44f 451-45c 45e-481 490-4c4 4c7-4c8 " +
  "4cb-4cc 4d0-4eb 4ee-4f5 4f8-4f9 531-556 559 561-586 5d0-5ea 5f0-5f2 621-63a 641-64a 671-6b7 6ba-6be " +
  "6c0-6ce 6d0-6d3 6d5 6e5-6e6 905-939 93d 958-961 985-98c 98f-990 993-9a8 9aa-9b0 9b2 9b6-9b9 9dc-9dd " +
  "9df-9e1 9f0-9f1 a05-a0a a0f-a10 a13-a28 a2a-a30 a32-a33 a35-a36 a38-a39 a59-a5c a5e a72-a74 a85-a8b a8d " +
  "a8f-a91 a93-aa8 aaa-ab0 ab2-ab3 ab5-ab9 abd ae0 b05-b0c b0f-b10 b13-b28 b2a-b30 b32-b33 b36-b39 b3d " +
  "b5c-b5d b5f-b61 b85-b8a b8e-b90 b92-b95 b99-b9a b9c b9e-b9f ba3-ba4 ba8-baa bae-bb5 bb7-bb9 c05-c0c " +
  "c0e-c10 c12-c28 c2a-c33 c35-c39 c60-c61 c85-c8c c8e-c90 c92-ca8 caa-cb3 cb5-cb9 cde ce0-ce1 d05-d0c " +
  "d0e-d10 d12-d28 d2a-d39 d60-d61 e01-e2e e30 e32-e33 e40-e45 e81-e82 e84 e87-e88 e8a e8d e94-e97 e99-e9f " +
  "ea1-ea3 ea5 ea7 eaa-eab ead-eae eb0 eb2-eb3 ebd ec0-ec4 f40-f47 f49-f69 10a0-10c5 10d0-10f6 1100 " +
  "1102-1103 1105-1107 1109 110b-110c 110e-1112 113c 113e 1140 114c 114e 1150 1154-1155 1159 115f-1161 1163 " +
  "1165 1167 1169 116d-116e 1172-1173 1175 119e 11a8 11ab 11ae-11af 11b7-11b8 11ba 11bc-11c2 11eb 11f0 11f9 " +
  "1e00-1e9b 1ea0-1ef9 1f00-1f15 1f18-1f1d 1f20-1f45 1f48-1f4d 1f50-1f57 1f59 1f5b 1f5d 1f5f-1f7d 1f80-1fb4 " +
  "1fb6-1fbc 1fbe 1fc2-1fc4 1fc6-1fcc 1fd0-1fd3 1fd6-1fdb 1fe0-1fec 1ff2-1ff4 1ff6-1ffc 2126 212a-212b 212e " +
  "2180-2182 3007 3021-3029 3041-3094 30a1-30fa 3105-312c 4e00-9fa5 ac00-d7a3";
const NAME_OTHER =
  "b7 2d0-2d1 300-345 360-361 387 483-486 591-5a1 5a3-5b9 5bb-5bd 5bf 5c1-5c2 5c4 640 64b-652 660-669 670 " +
  "6d6-6e4 6e7-6e8 6ea-6ed 6f0-6f9 901-903 93c 93e-94d 951-954 962-963 966-96f 981-983 9bc 9be-9c4 9c7-9c8 " +
  "9cb-9cd 9d7 9e2-9e3 9e6-9ef a02 a3c a3e-a42 a47-a48 a4b-a4d a66-a71 a81-a83 abc abe-ac5 ac7-ac9 acb-acd " +
  "ae6-aef b01-b03 b3c b3e-b43 b47-b48 b4b-b4d b56-b57 b66-b6f b82-b83 bbe-bc2 bc6-bc8 bca-bcd bd7 be7-bef " +
  "c01-c03 c3e-c44 c46-c48 c4a-c4d c55-c56 c66-c6f c82-c83 cbe-cc4 cc6-cc8 cca-ccd cd5-cd6 ce6-cef d02-d03 " +
  "d3e-d43 d46-d48 d4a-d4d d57 d66-d6f e31 e34-e3a e46-e4e e50-e59 eb1 eb4-eb9 ebb-ebc ec6 ec8-ecd ed0-ed9 " +
  "f18-f19 f20-f29 f35 f37 f39 f3e-f3f f71-f84 f86-f8b f90-f95 f97 f99-fad fb1-fb7 fb9 20d0-20dc 20e1 3005 " +
  "302a-302f 3031-3035 3099-309a 309d-309e 30fc-30fe";

/** The class of every UTF-16 code unit. */
const CLASSES = new Uint8Array(0x10000);
CLASSES.fill(C.Invalid, 0, 0x20);
CLASSES.fill(C.Pair, 0xd800, 0xdc00);
CLASSES.fill(C.Invalid, 0xdc00, 0xe000);
CLASSES.fill(C.Invalid, 0xfffe);
CLASSES[INCOMPLETE_CHAR.charCodeAt(0)] = C.Incomplete;
CLASSES.fill(C.NameStart, 0x41, 0x5b);
CLASSES.fill(C.NameStart, 0x61, 0x7b);
CLASSES.fill(C.Digit, 0x30, 0x3a);
for (const [ranges, type] of [[NAME_START, C.NameStart], [NAME_OTHER, C.Name]] as const) {
  for (const range of ranges.split(" ")) {
    const [first, last = first] = range.split("-").map((value) => parseInt(value, 16));
    CLASSES.fill(type, first, last! + 1);
  }
}
for (const [char, type] of [
  ["_", C.NameStart], [".", C.Name], ["-", C.Minus], [":", C.Colon], [" ", C.Space], ["\t", C.Space], ["\r", C.Cr],
  ["\n", C.Lf], ["<", C.Lt], [">", C.Gt], ["&", C.Amp], [";", C.Semicolon], ['"', C.Quote], ["'", C.Apostrophe],
  ["=", C.Equals], ["/", C.Slash], ["?", C.Question], ["!", C.Exclamation], ["[", C.OpenBracket],
  ["]", C.CloseBracket], ["#", C.Hash], ["%", C.Percent], ["(", C.OpenParen], [")", C.CloseParen],
  ["*", C.Asterisk], ["+", C.Plus], [",", C.Comma], ["|", C.Bar],
] as const) CLASSES[char.charCodeAt(0)] = type;

const isSpaceType = (type: C): boolean => type === C.Space || type === C.Cr || type === C.Lf;
const isNameType = (type: C): boolean =>
  type === C.NameStart || type === C.Digit || type === C.Name || type === C.Minus;

/** Copy a substring, so that it does not keep the whole chunk in memory. */
const detach = (text: string): string => (text.length < 13 ? text : ` ${text}`.slice(1));

// ------------------------------------------------------------------ numbers

const POWERS_OF_TEN = Array.from({ length: 23 }, (_, exponent) => Number(`1e${exponent}`));

/** `float(text[start:end])`. */
export function parseFloatRange(text: string, start: number, end: number): number {
  // Up to 15 digits and powers up to 10**22 are exact, so one division or multiplication is
  // correctly rounded. Everything else uses the general conversion.
  let position = start;
  let code = position < end ? text.charCodeAt(position) : 0;
  const negative = code === 0x2d;
  if (negative || code === 0x2b) code = ++position < end ? text.charCodeAt(position) : 0;
  let mantissa = 0;
  let digits = 0;
  let scale = 0;
  while (code >= 0x30 && code <= 0x39) {
    mantissa = mantissa * 10 + code - 0x30;
    digits += 1;
    code = ++position < end ? text.charCodeAt(position) : 0;
  }
  if (code === 0x2e) {
    code = ++position < end ? text.charCodeAt(position) : 0;
    while (code >= 0x30 && code <= 0x39) {
      mantissa = mantissa * 10 + code - 0x30;
      digits += 1;
      scale -= 1;
      code = ++position < end ? text.charCodeAt(position) : 0;
    }
  }
  if (digits > 0 && digits <= 15) {
    if (code === 0x65 || code === 0x45) {
      code = ++position < end ? text.charCodeAt(position) : 0;
      const negativeExponent = code === 0x2d;
      if (negativeExponent || code === 0x2b) code = ++position < end ? text.charCodeAt(position) : 0;
      let exponent = 0;
      const first = position;
      while (code >= 0x30 && code <= 0x39 && position - first < 4) {
        exponent = exponent * 10 + code - 0x30;
        code = ++position < end ? text.charCodeAt(position) : 0;
      }
      if (position === first) position = -1;
      else scale += negativeExponent ? -exponent : exponent;
    }
    if (position === end && scale >= -22 && scale <= 22) {
      const value = scale < 0 ? mantissa / POWERS_OF_TEN[-scale]! : mantissa * POWERS_OF_TEN[scale]!;
      return negative ? -value : value;
    }
  }
  return pyFloatFromString(text.slice(start, end));
}

/** `int(text[start:end])` stored in a NumPy uint32 array. */
export function parseUint32Range(text: string, start: number, end: number): number {
  if (end - start > 0 && end - start < 10) {
    let value = 0;
    let position = start;
    for (; position < end; position += 1) {
      const digit = text.charCodeAt(position) - 0x30;
      if (digit < 0 || digit > 9) break;
      value = value * 10 + digit;
    }
    if (position === end) return value;
  }
  const value = pyInt(text.slice(start, end));
  if (value < -(2n ** 63n) || value >= 2n ** 64n) {
    throw new OverflowError("Python int too large to convert to C long");
  }
  if (value < 0n || value > 0xffffffffn) {
    throw new OverflowError(`Python integer ${value} out of bounds for uint32`);
  }
  return Number(value);
}

// ------------------------------------------------------------------ encodings

const CP437 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

const MULTI_BYTE = new Set([
  "big5", "big5hkscs", "cp932", "cp949", "cp950", "eucjp", "euckr", "gb18030", "gb2312", "gbk", "johab",
  "shiftjis", "sjis", "utf7", "utf16", "utf16be", "utf16le", "utf32", "utf32be", "utf32le",
]);
const ASCII_ONLY = new Set(["ascii", "646", "utf8", "utf8sig", "hz", "iso2022jp", "iso2022kr"]);

/** The characters of bytes 128-255 in a Python codec; "�" marks undefined bytes. */
function highCharacters(label: string): string {
  const name = label.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (MULTI_BYTE.has(name)) throw new ValueError("multi-byte encodings are not supported");
  if (ASCII_ONLY.has(name)) return "�".repeat(128);
  if (name === "cp437") return CP437;
  const bytes = Uint8Array.from({ length: 128 }, (_, index) => index + 128);
  const windows = /^(?:windows|cp)(125[0-8])$/.exec(name);
  if (windows) {
    return new TextDecoder(`windows-${windows[1]}`).decode(bytes).replace(/[\u0080-\u009f]/g, "�");
  }
  if (name === "latin1") return String.fromCharCode(...bytes);
  const iso = name === "tis620" ? "11" : /^iso8859([1-9]|1[013456])$/.exec(name)?.[1];
  if (iso) {
    const page = iso === "1" ? "windows-1252" : iso === "9" ? "windows-1254"
      : iso === "11" ? "windows-874" : `iso-8859-${iso}`;
    const decoded = new TextDecoder(page).decode(bytes).slice(32);
    const result = String.fromCharCode(...bytes.subarray(0, 32)) + decoded;
    return name === "tis620" ? result.replace(" ", "�") : result;
  }
  const other = {
    koi8r: "koi8-r", koi8u: "koi8-u", macintosh: "macintosh", macroman: "macintosh", cp866: "ibm866",
  }[name];
  if (other) {
    const decoded = new TextDecoder(other).decode(bytes);
    // Browsers use ў and Ў in KOI8-U.
    return name === "koi8u" ? decoded.replace("ў", "╝").replace("Ў", "╬") : decoded;
  }
  throw new LookupError(`unknown encoding: ${label}`);
}

type Decode = (bytes: Uint8Array, final: boolean) => string;

/** Keeps incomplete characters for the next call; nothing follows an invalid character. */
function withPending(decode: (bytes: Uint8Array, final: boolean) => [text: string, used: number]): Decode {
  let pending = new Uint8Array(0);
  return (bytes, final) => {
    let input = bytes;
    if (pending.length > 0) {
      input = new Uint8Array(pending.length + bytes.length);
      input.set(pending);
      input.set(bytes, pending.length);
    }
    const [text, used] = decode(input, final);
    pending = input.slice(used);
    return text;
  };
}

function utf8Decoder(): Decode {
  const native = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const lengthOf = (lead: number): number => (lead < 0xc0 || lead > 0xf4 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4);
  return withPending((bytes, final) => {
    let complete = bytes.length;
    for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
      const byte = bytes[bytes.length - back]!;
      if ((byte & 0xc0) === 0x80) continue;
      if (lengthOf(byte) > back) complete = bytes.length - back;
      break;
    }
    const tail = final && complete < bytes.length ? INCOMPLETE_CHAR : "";
    const used = final ? bytes.length : complete;
    try {
      return [native.decode(bytes.subarray(0, complete)) + tail, used];
    } catch {
      // Find the first invalid character.
    }
    let valid = 0;
    for (let position = 0; position < complete;) {
      const length = lengthOf(bytes[position]!);
      try {
        native.decode(bytes.subarray(position, position + length));
      } catch {
        break;
      }
      position += length;
      valid = position;
    }
    // Like expat, only check characters whose bytes are all there.
    const text = native.decode(bytes.subarray(0, valid));
    const length = lengthOf(bytes[valid]!);
    if (length === 1) return [text + INVALID_BYTE, bytes.length];
    if (valid + length <= bytes.length) return [text + INVALID_CHAR, bytes.length];
    return final ? [text + INCOMPLETE_CHAR, bytes.length] : [text, valid];
  });
}

function utf16Decoder(littleEndian: boolean, setOddByte: (odd: boolean) => void): Decode {
  return withPending((bytes, final) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const units = bytes.length >> 1;
    const parts: string[] = [];
    let buffer: number[] = [];
    let index = 0;
    while (index < units) {
      const unit = view.getUint16(index * 2, littleEndian);
      let count = 1;
      if (unit >= 0xd800 && unit < 0xe000) {
        if (unit < 0xdc00 && index + 1 >= units) {
          if (!final) break;
          buffer.push(INCOMPLETE_CHAR.charCodeAt(0));
          index = units;
          break;
        }
        const low = unit < 0xdc00 ? view.getUint16(index * 2 + 2, littleEndian) : 0;
        if (low < 0xdc00 || low >= 0xe000) {
          buffer.push(INVALID_CHAR.charCodeAt(0));
          index = units;
          break;
        }
        buffer.push(unit);
        count = 2;
        buffer.push(low);
      } else buffer.push(unit);
      index += count;
      if (buffer.length >= 4096) {
        parts.push(String.fromCharCode(...buffer));
        buffer = [];
      }
    }
    parts.push(String.fromCharCode(...buffer));
    if (final) setOddByte(bytes.length % 2 === 1);
    return [parts.join(""), final ? bytes.length : index * 2];
  });
}

function singleByteDecoder(high: string): Decode {
  return (bytes) => {
    const parts: string[] = [];
    for (let start = 0; start < bytes.length; start += 4096) {
      const codes = Array.from(bytes.subarray(start, start + 4096), (byte) => {
        const code = byte < 128 ? byte : high.charCodeAt(byte - 128);
        return code === 0xfffd ? INVALID_BYTE.charCodeAt(0) : code;
      });
      parts.push(String.fromCharCode(...codes));
    }
    return parts.join("");
  };
}

// ------------------------------------------------------------------ parser

/** The attributes of the element that is being started. Valid only during that call. */
export interface XmlAttributes {
  readonly length: number;
  name(index: number): string;
  value(index: number): string;
  /** -1 if there is no such attribute. */
  indexOf(name: string): number;
  get(name: string): string | undefined;
  entries(): [name: string, value: string][];
  /** `float(value)` or `int(value)` as uint32, without creating a string. */
  float(index: number): number;
  uint32(index: number): number;
}

/** Names are `{namespace}local` or `local`, as in ElementTree. */
export interface XmlHandler {
  start?(tag: string, attributes: XmlAttributes): void;
  end?(tag: string): void;
  /** Adjacent text can arrive in several parts. */
  text?(data: string): void;
}

interface Name {
  raw: string;
  /** "" without a prefix. */
  prefix: string;
  local: string;
  /** The prefix that an `xmlns` or `xmlns:…` attribute declares. */
  declares: string | null;
  /** The start tag that last used this name as an attribute. */
  usedIn: number;
  tagVersion: number;
  tag: string;
  attributeVersion: number;
  attribute: string;
}

interface Entity {
  text: string | null;
  notation: boolean;
  open: boolean;
}

interface DefaultAttribute {
  name: Name;
  value: string | null;
  cdata: boolean;
}

const enum Token {
  None, PrologSpace, XmlDecl, Pi, Comment, Bom, DeclOpen, DeclClose, NameToken, PrefixedName, Nmtoken, PoundName, Or,
  Percent, OpenParen, CloseParen, OpenBracket, CloseBracket, Literal, ParamEntityRef, InstanceStart, NameQuestion,
  NameAsterisk, NamePlus, CondSectOpen, CondSectClose, CloseParenQuestion, CloseParenAsterisk, CloseParenPlus, Comma,
  EntityRef, CharRef, CdataOpen, StartTag, EmptyElement, EndTag,
}

// Results of the scanners; other results are the position after the token.
const PARTIAL = -1;
const PARTIAL_CHAR = -2;
const INVALID = -3;

const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const PREDEFINED: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const ATTRIBUTE_TYPES = new Set(
  ["CDATA", "ID", "IDREF", "IDREFS", "ENTITY", "ENTITIES", "NMTOKEN", "NMTOKENS"],
);
const AMPLIFICATION_THRESHOLD = 8 * 1024 * 1024;
const MAX_AMPLIFICATION = 100;

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

export class XmlStreamParser implements XmlAttributes {
  // Input
  private decode: Decode | null = null;
  private undecoded = new Uint8Array(0);
  /** The byte order of UTF-16 input. */
  private wideName: string | null = null;
  private oddByte = false;
  private inputBytes = 0;
  private expandedBytes = 0;
  private closed = false;
  /** Text that the last attempt could not use; more is needed before trying again. */
  private waitingFor = 0;
  private main = "";
  private line = 1;
  private column = 0;

  // The text being parsed: the document, or an entity inside it.
  private text = "";
  private pos = 0;
  private end = 0;
  private more = true;
  /** Where errors inside an entity are reported. */
  private entityStart = -1;
  /** The token that is being handled, and where a scanner found an invalid character. */
  private event = 0;
  private bad = 0;
  private token: Token = Token.None;

  // Document
  private phase: "prolog" | "content" | "epilog" = "prolog";
  private readonly open: Name[] = [];
  private readonly names: (Name[] | undefined)[] = new Array(1024);
  private readonly namespaces = new Map<string, string>([["xml", XML_NAMESPACE]]);
  /** Changes whenever a prefix can have another meaning. */
  private namespaceVersion = 0;
  private lastVersion = 0;
  private readonly declared: ({ version: number; previous: [string, string | undefined][] } | null)[] = [];
  private tagNumber = 0;
  private inCdata = false;

  // DTD
  private role: string = "prolog0";
  private groups: string[] = [];
  private standalone = false;
  private keepProcessing = true;
  private hasParamEntityRefs = false;
  private readonly entities = new Map<string, Entity>();
  private readonly defaults = new Map<Name, DefaultAttribute[]>();
  private entity: Entity | null = null;
  private element: Name | null = null;
  private attributeName: Name | null = null;
  private attributeCdata = false;

  // Attributes of the current start tag. A null value is `text.slice(starts[i], ends[i])`.
  length = 0;
  private attributeNames: Name[] = [];
  private starts = new Int32Array(16);
  private ends = new Int32Array(16);
  private values: (string | null)[] = [];
  private tagNameEnd = 0;
  private scanned = 0;
  private readonly scannedNames: number[] = [];

  constructor(private readonly handler: XmlHandler) {}

  // ---------------------------------------------------------------- input

  feed(bytes: Uint8Array): void {
    this.inputBytes += bytes.length;
    if (this.decode) {
      this.parse(this.decode(bytes, false), false);
      return;
    }
    const data = new Uint8Array(this.undecoded.length + bytes.length);
    data.set(this.undecoded);
    data.set(bytes, this.undecoded.length);
    this.undecoded = data;
    this.begin(false);
  }

  /** Check that the document is complete. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.decode) this.begin(true);
    this.parse(this.decode!(new Uint8Array(0), true), true);
  }

  /** Choose the encoding. The XML declaration is parsed first, because it can change it. */
  private begin(final: boolean): void {
    const data = this.undecoded;
    const [first, second, third] = data;
    if (data.length < 2 || (first === 0xef && second === 0xbb && data.length < 3)) {
      if (!final) return;
      // This could be the start of a byte order mark.
      if ([0x00, 0x3c, 0xef, 0xfe, 0xff].includes(first!)) this.fail("unclosed token", 0);
    }
    const bigEndian = (first === 0xfe && second === 0xff) || first === 0;
    const littleEndian = !bigEndian && ((first === 0xff && second === 0xfe) || second === 0);
    if ((bigEndian || littleEndian) && data.length > 0) {
      this.wideName = littleEndian ? "utf-16le" : "utf-16be";
      this.decode = utf16Decoder(littleEndian, (odd) => {
        this.oddByte = odd;
      });
      this.undecoded = new Uint8Array(0);
      this.parse(this.decode(data, false), false);
      return;
    }
    const start = first === 0xef && second === 0xbb && third === 0xbf ? 3 : 0;
    const declaration = [0x3c, 0x3f, 0x78, 0x6d, 0x6c];
    let declarationEnd = 0;
    if (declaration.every((byte, index) => start + index >= data.length || data[start + index] === byte)) {
      for (let index = start + 5; index + 1 < data.length && declarationEnd === 0; index += 1) {
        if (data[index] === 0x3f && data[index + 1] === 0x3e) declarationEnd = index + 2;
      }
      if (declarationEnd === 0 && !final) return;
    }
    this.undecoded = new Uint8Array(0);
    this.decode = utf8Decoder();
    // A declared encoding replaces `decode` here.
    if (declarationEnd > 0) this.parse(this.decode(data.subarray(0, declarationEnd), false), false);
    this.parse(this.decode(data.subarray(declarationEnd), false), false);
  }

  private parse(added: string, final: boolean): void {
    this.main = this.main === "" ? added : this.main + added;
    // Do not scan a long incomplete token again for every small chunk.
    if (!final && this.main.length < this.waitingFor) return;
    this.text = this.main;
    this.pos = 0;
    this.end = this.text.length;
    this.more = !final;
    if (this.phase === "prolog") this.prolog();
    if (this.phase === "content") this.content(0);
    if (this.phase === "epilog") this.epilog();
    [this.line, this.column] = this.locate(this.pos);
    this.main = this.pos === 0 ? this.main : this.main.slice(this.pos);
    this.text = this.main;
    this.waitingFor = this.main.length * 2;
  }

  /** The line and column of a position in `main`. Characters outside the BMP count once. */
  private locate(stop: number): [line: number, column: number] {
    const { main } = this;
    let { line, column } = this;
    let lineStart = 0;
    const nextBreak = main.slice(0, stop).includes("\r")
      ? (from: number): number => from + main.slice(from, stop).search(/[\r\n]/)
      : (from: number): number => main.indexOf("\n", from);
    for (let found = nextBreak(0); found >= lineStart && found < stop; found = nextBreak(lineStart)) {
      lineStart = main[found] === "\r" && main[found + 1] === "\n" && found + 1 < stop ? found + 2 : found + 1;
      line += 1;
      column = 0;
    }
    column += stop - lineStart;
    for (let index = lineStart; index < stop; index += 1) {
      if (CLASSES[main.charCodeAt(index)] === C.Pair) column -= 1;
    }
    return [line, column];
  }

  private fail(message: string, position = this.event): never {
    const [line, column] = this.locate(this.entityStart >= 0 ? this.entityStart : position);
    throw new ParseError(`${message}: line ${line}, column ${column}`);
  }

  private failScan(result: number): never {
    if (result === INVALID) this.fail("not well-formed (invalid token)", this.bad);
    this.fail(result === PARTIAL_CHAR ? "partial character" : "unclosed token");
  }

  // ---------------------------------------------------------------- scanners

  private typeAt(position: number): C {
    return CLASSES[this.text.charCodeAt(position)]!;
  }

  private invalid(position: number): number {
    this.bad = position;
    return INVALID;
  }

  /** 1 after a name start character, else the failure. */
  private nameStart(position: number): number {
    if (position >= this.end) return PARTIAL;
    const type = this.typeAt(position);
    if (type === C.NameStart) return 1;
    return type === C.Incomplete ? PARTIAL_CHAR : this.invalid(position);
  }

  /** The failure at a character that cannot continue a name. */
  private afterName(position: number): number {
    if (position >= this.end) return PARTIAL;
    return this.typeAt(position) === C.Incomplete ? PARTIAL_CHAR : this.invalid(position);
  }

  private skipName(position: number): number {
    const { text, end } = this;
    let index = position;
    while (index < end && isNameType(CLASSES[text.charCodeAt(index)]!)) index += 1;
    return index;
  }

  /** Step over one character of text, or return the failure. */
  private anyChar(position: number): number {
    switch (this.typeAt(position)) {
      case C.Invalid: return this.invalid(position);
      case C.Incomplete: return PARTIAL_CHAR;
      case C.Pair: return position + 2;
      default: return position + 1;
    }
  }

  /** After `<!-`. */
  private scanComment(start: number): number {
    const { text, end } = this;
    if (start >= end) return PARTIAL;
    if (text[start] !== "-") return this.invalid(start);
    let position = start + 1;
    while (position < end) {
      if (text.charCodeAt(position) === 0x2d) {
        position += 1;
        if (position >= end) return PARTIAL;
        if (text.charCodeAt(position) === 0x2d) {
          position += 1;
          if (position >= end) return PARTIAL;
          if (text[position] !== ">") return this.invalid(position);
          this.token = Token.Comment;
          return position + 1;
        }
      } else {
        position = this.anyChar(position);
        if (position < 0) return position;
      }
    }
    return PARTIAL;
  }

  /** After `<?`. */
  private scanPi(start: number): number {
    const { text, end } = this;
    const first = this.nameStart(start);
    if (first < 0) return first;
    let position = this.skipName(start + 1);
    if (position >= end) return PARTIAL;
    const type = this.typeAt(position);
    if (!isSpaceType(type) && type !== C.Question) return this.afterName(position);
    const target = text.slice(start, position);
    this.token = Token.Pi;
    if (target.length === 3 && target.toLowerCase() === "xml") {
      if (target !== "xml") return this.invalid(position);
      this.token = Token.XmlDecl;
    }
    if (type === C.Question) {
      position += 1;
      if (position >= end) return PARTIAL;
      return text[position] === ">" ? position + 1 : this.invalid(position);
    }
    position += 1;
    while (position < end) {
      if (text.charCodeAt(position) === 0x3f) {
        position += 1;
        if (position >= end) return PARTIAL;
        if (text[position] === ">") return position + 1;
      } else {
        position = this.anyChar(position);
        if (position < 0) return position;
      }
    }
    return PARTIAL;
  }

  /** After `&`. */
  private scanReference(start: number): number {
    const { text, end } = this;
    if (start < end && text[start] === "#") {
      let position = start + 1;
      if (position >= end) return PARTIAL;
      const hex = text[position] === "x";
      if (hex) position += 1;
      const first = position;
      for (; position < end; position += 1) {
        const type = this.typeAt(position);
        if (type === C.Digit || (hex && /[a-fA-F]/.test(text[position]!))) continue;
        if (type !== C.Semicolon || position === first) return this.invalid(position);
        this.token = Token.CharRef;
        return position + 1;
      }
      return PARTIAL;
    }
    const first = this.nameStart(start);
    if (first < 0) return first;
    const position = this.skipName(start + 1);
    if (position < end && this.typeAt(position) === C.Semicolon) {
      this.token = Token.EntityRef;
      return position + 1;
    }
    return this.afterName(position);
  }

  /** After `</`. */
  private scanEndTag(start: number): number {
    const { text, end } = this;
    const first = this.nameStart(start);
    if (first < 0) return first;
    let position = start + 1;
    while (position < end) {
      const type = CLASSES[text.charCodeAt(position)]!;
      if (type === C.Gt) {
        this.token = Token.EndTag;
        return position + 1;
      }
      if (isSpaceType(type)) {
        for (position += 1; position < end; position += 1) {
          const next = this.typeAt(position);
          if (next === C.Gt) {
            this.token = Token.EndTag;
            return position + 1;
          }
          if (!isSpaceType(next)) return this.invalid(position);
        }
        return PARTIAL;
      }
      if (!isNameType(type) && type !== C.Colon) return this.afterName(position);
      position += 1;
    }
    return PARTIAL;
  }

  /** The rest of a qualified name; `start` is after its first character. */
  private scanQualifiedName(start: number): number {
    let position = this.skipName(start);
    if (position < this.end && this.typeAt(position) === C.Colon) {
      const first = this.nameStart(position + 1);
      if (first < 0) return first;
      position = this.skipName(position + 2);
      if (position < this.end && this.typeAt(position) === C.Colon) return this.invalid(position);
    }
    return position;
  }

  /** `>` or `/>`. */
  private scanTagEnd(position: number, type: C): number {
    if (type === C.Gt) {
      this.token = Token.StartTag;
      return position + 1;
    }
    if (position + 1 >= this.end) return PARTIAL;
    if (this.text[position + 1] !== ">") return this.invalid(position + 1);
    this.token = Token.EmptyElement;
    return position + 2;
  }

  /**
   * A start tag, after `<` and the first character of its name. Attribute positions go to
   * `scannedNames` (name start and end, value start and end, and 1 if the value needs normalizing).
   */
  private scanStartTag(start: number): number {
    const { text, end, scannedNames } = this;
    this.scanned = 0;
    let position = this.scanQualifiedName(start);
    if (position < 0) return position;
    this.tagNameEnd = position;
    if (position >= end) return PARTIAL;
    let type = CLASSES[text.charCodeAt(position)]!;
    if (type === C.Gt || type === C.Slash) return this.scanTagEnd(position, type);
    if (!isSpaceType(type)) return this.afterName(position);
    for (;;) {
      do {
        position += 1;
        if (position >= end) return PARTIAL;
        type = CLASSES[text.charCodeAt(position)]!;
      } while (isSpaceType(type));
      if (type === C.Gt || type === C.Slash) return this.scanTagEnd(position, type);
      if (type !== C.NameStart) return this.afterName(position);
      const nameStart = position;
      position = this.scanQualifiedName(position + 1);
      if (position < 0) return position;
      const nameEnd = position;
      if (position >= end) return PARTIAL;
      type = CLASSES[text.charCodeAt(position)]!;
      if (isSpaceType(type)) {
        do {
          position += 1;
          if (position >= end) return PARTIAL;
          type = CLASSES[text.charCodeAt(position)]!;
        } while (isSpaceType(type));
        if (type !== C.Equals) return this.invalid(position);
      } else if (type !== C.Equals) return this.afterName(position);
      do {
        position += 1;
        if (position >= end) return PARTIAL;
        type = CLASSES[text.charCodeAt(position)]!;
      } while (isSpaceType(type));
      if (type !== C.Quote && type !== C.Apostrophe) return this.invalid(position);
      const quote = type;
      const valueStart = position + 1;
      let normalize = 0;
      position = valueStart;
      for (;;) {
        if (position >= end) return PARTIAL;
        type = CLASSES[text.charCodeAt(position)]!;
        if (type === quote) break;
        switch (type) {
          case C.Amp:
            normalize = 1;
            position = this.scanReference(position + 1);
            if (position < 0) return position;
            break;
          case C.Space:
          case C.Cr:
          case C.Lf:
            normalize = 1;
            position += 1;
            break;
          case C.Pair:
            position += 2;
            break;
          case C.Lt:
          case C.Invalid:
            return this.invalid(position);
          case C.Incomplete:
            return PARTIAL_CHAR;
          default:
            position += 1;
        }
      }
      const index = this.scanned * 5;
      scannedNames[index] = nameStart;
      scannedNames[index + 1] = nameEnd;
      scannedNames[index + 2] = valueStart;
      scannedNames[index + 3] = position;
      scannedNames[index + 4] = normalize;
      this.scanned += 1;
      position += 1;
      if (position >= end) return PARTIAL;
      type = CLASSES[text.charCodeAt(position)]!;
      if (type === C.Gt || type === C.Slash) return this.scanTagEnd(position, type);
      if (!isSpaceType(type)) return this.invalid(position);
    }
  }

  /** Markup in content, after `<`. */
  private scanMarkup(start: number): number {
    const { text, end } = this;
    if (start >= end) return PARTIAL;
    switch (this.typeAt(start)) {
      case C.NameStart: return this.scanStartTag(start + 1);
      case C.Slash: return this.scanEndTag(start + 1);
      case C.Question: return this.scanPi(start + 1);
      case C.Exclamation: break;
      default: return this.afterName(start);
    }
    if (start + 1 >= end) return PARTIAL;
    if (text[start + 1] === "-") return this.scanComment(start + 2);
    if (text[start + 1] !== "[") return this.invalid(start + 1);
    const keyword = "CDATA[";
    if (end - start - 2 < keyword.length && utf8Length(text.slice(start + 2, end)) < keyword.length) return PARTIAL;
    for (let index = 0; index < keyword.length; index += 1) {
      if (text[start + 2 + index] !== keyword[index]) return this.invalid(start + 2 + index);
    }
    this.token = Token.CdataOpen;
    return start + 2 + keyword.length;
  }

  /** The number of a character reference at `start`, or -1. */
  private referencedChar(start: number): number {
    const hex = this.text[start + 2] === "x";
    let value = 0;
    for (let position = start + (hex ? 3 : 2); this.text[position] !== ";"; position += 1) {
      value = value * (hex ? 16 : 10) + parseInt(this.text[position]!, 16);
      if (value >= 0x110000) return -1;
    }
    if (value >= 0xd800 && value < 0xe000) return -1;
    return value < 0x10000 && CLASSES[value] === C.Invalid ? -1 : value;
  }

  // ---------------------------------------------------------------- content

  /** Parse content until the text ends, or until the root element does in the document itself. */
  private content(startLevel: number): void {
    const { handler } = this;
    const inDocument = this.entityStart < 0;
    for (;;) {
      if (this.inCdata && !this.cdata()) return;
      const { text, end } = this;
      const start = this.pos;
      this.event = start;
      if (start >= end) {
        if (this.more) return;
        if (inDocument) this.fail(this.oddByte ? "unclosed token" : "no element found");
        if (this.open.length !== startLevel) this.fail("asynchronous entity");
        return;
      }
      const code = text.charCodeAt(start);
      if (code !== 0x3c && code !== 0x26) {
        if (!this.characters(startLevel)) return;
        continue;
      }
      const next = code === 0x26 ? this.scanReference(start + 1) : this.scanMarkup(start + 1);
      if (next < 0) {
        if (this.more && next !== INVALID) return;
        this.failScan(next);
      }
      switch (this.token) {
        case Token.StartTag:
        case Token.EmptyElement: {
          const empty = this.token === Token.EmptyElement;
          this.startElement(start);
          this.pos = next;
          if (empty) this.endElement();
          break;
        }
        case Token.EndTag: {
          if (this.open.length === startLevel) this.fail("asynchronous entity");
          const { raw } = this.open[this.open.length - 1]!;
          const after = start + 2 + raw.length;
          const type = CLASSES[text.charCodeAt(after)]!;
          if (!text.startsWith(raw, start + 2) || isNameType(type) || type === C.Colon) {
            this.fail("mismatched tag", start + 2);
          }
          this.pos = next;
          this.endElement();
          break;
        }
        case Token.CharRef: {
          const value = this.referencedChar(start);
          if (value < 0) this.fail("reference to invalid character number");
          handler.text?.(String.fromCodePoint(value));
          this.pos = next;
          break;
        }
        case Token.EntityRef:
          this.contentEntity(text.slice(start + 1, next - 1));
          this.pos = next;
          break;
        case Token.XmlDecl:
          this.fail("XML or text declaration not at start of entity");
          break;
        case Token.CdataOpen:
          this.inCdata = true;
          this.pos = next;
          break;
        default:
          this.pos = next;
      }
      if (inDocument && this.open.length === 0) {
        this.phase = "epilog";
        return;
      }
    }
  }

  private emit(start: number, stop: number): void {
    if (stop > start && this.handler.text) this.handler.text(this.text.slice(start, stop));
  }

  /** Character data without markup. False means that more input is needed. */
  private characters(startLevel: number): boolean {
    const { text, end } = this;
    let run = this.pos;
    let position = run;
    while (position < end) {
      const type = CLASSES[text.charCodeAt(position)]!;
      if (type === C.Lt || type === C.Amp) break;
      switch (type) {
        case C.Pair:
          position += 2;
          break;
        case C.Invalid:
          this.fail("not well-formed (invalid token)", position);
          break;
        case C.Incomplete:
          this.event = position;
          this.fail("partial character");
          break;
        case C.Cr:
          this.emit(run, position);
          if (position + 1 >= end && this.more) {
            this.pos = position;
            return false;
          }
          this.handler.text?.("\n");
          if (position + 1 >= end) {
            // expat reports the position of a final CR.
            this.event = position;
            this.endOfCharacters(startLevel);
          }
          position += text.charCodeAt(position + 1) === 0x0a && position + 1 < end ? 2 : 1;
          run = position;
          break;
        case C.CloseBracket:
          if (text.startsWith("]>", position + 1) && position + 2 < end) {
            this.fail("not well-formed (invalid token)", position + 2);
          }
          if (this.more && (position + 1 >= end || (position + 2 >= end && text[position + 1] === "]"))) {
            this.emit(run, position);
            this.pos = position;
            return false;
          }
          position += 1;
          break;
        default:
          position += 1;
      }
    }
    this.emit(run, position);
    this.pos = position;
    return true;
  }

  private endOfCharacters(startLevel: number): void {
    if (this.entityStart < 0) this.fail("no element found");
    if (this.open.length !== startLevel) this.fail("asynchronous entity");
  }

  /** Text of a CDATA section. False means that more input is needed. */
  private cdata(): boolean {
    const { text, end } = this;
    let run = this.pos;
    let position = run;
    while (position < end) {
      const type = CLASSES[text.charCodeAt(position)]!;
      if (type === C.CloseBracket) {
        if (text.startsWith("]>", position + 1) && position + 2 < end) {
          this.emit(run, position);
          this.pos = position + 3;
          this.inCdata = false;
          return true;
        }
        if (position + 1 >= end || (position + 2 >= end && text[position + 1] === "]")) break;
        position += 1;
      } else if (type === C.Cr) {
        if (position + 1 >= end) break;
        this.emit(run, position);
        this.handler.text?.("\n");
        position += text.charCodeAt(position + 1) === 0x0a ? 2 : 1;
        run = position;
      } else {
        const next = this.anyChar(position);
        if (next === INVALID) this.failScan(next);
        if (next < 0) break;
        position = next;
      }
    }
    this.emit(run, position);
    this.pos = position;
    if (this.more) return false;
    this.event = position;
    this.fail(position < end && this.typeAt(position) === C.Incomplete
      ? "partial character" : "unclosed CDATA section");
  }

  private expand(entity: Entity): void {
    this.expandedBytes += utf8Length(entity.text!);
    const total = this.inputBytes + this.expandedBytes;
    if (total >= AMPLIFICATION_THRESHOLD && total / this.inputBytes > MAX_AMPLIFICATION) {
      this.fail("limit on input amplification factor (from DTD and entities) breached");
    }
  }

  private contentEntity(name: string): void {
    const predefined = Object.hasOwn(PREDEFINED, name) ? PREDEFINED[name] : undefined;
    if (predefined !== undefined) {
      this.handler.text?.(predefined);
      return;
    }
    const entity = this.entities.get(name);
    if (!entity && (!this.hasParamEntityRefs || this.standalone)) this.fail("undefined entity");
    // ElementTree reports entities that expat skips. External entities are never loaded.
    if (!entity) this.fail(`undefined entity &${name};`);
    if (entity.open) this.fail("recursive entity reference");
    if (entity.notation) this.fail("reference to binary entity");
    if (entity.text === null) this.fail(`undefined entity &${name};`);
    const { text, pos, end, more, entityStart } = this;
    if (entityStart < 0) this.entityStart = pos;
    this.expand(entity);
    entity.open = true;
    this.text = entity.text;
    this.pos = 0;
    this.end = entity.text.length;
    this.more = false;
    this.content(this.open.length);
    entity.open = false;
    Object.assign(this, { text, pos, end, more, entityStart });
  }

  // ---------------------------------------------------------------- elements

  private intern(start: number, stop: number): Name {
    const { text } = this;
    let hash = 0;
    for (let index = start; index < stop; index += 1) hash = (hash * 31 + text.charCodeAt(index)) & 0xffffff;
    const bucket = (this.names[hash & 1023] ??= []);
    for (const name of bucket) {
      if (name.raw.length === stop - start && text.startsWith(name.raw, start)) return name;
    }
    const raw = detach(text.slice(start, stop));
    const colon = raw.indexOf(":");
    const name: Name = {
      raw, usedIn: 0, tagVersion: -1, tag: "", attributeVersion: -1, attribute: "",
      prefix: colon < 0 ? "" : raw.slice(0, colon),
      declares: raw === "xmlns" ? "" : raw.startsWith("xmlns:") ? raw.slice(6) : null,
      local: raw.slice(colon + 1),
    };
    bucket.push(name);
    return name;
  }

  private bind(prefix: string, uri: string, previous: [string, string | undefined][]): void {
    if (uri === "" && prefix !== "") this.fail("must not undeclare prefix");
    if (prefix === "xmlns") this.fail("reserved prefix (xmlns) must not be declared or undeclared");
    if (uri.includes("}")) this.fail("syntax error");
    if ((prefix === "xml") !== (uri === XML_NAMESPACE)) {
      this.fail(prefix === "xml"
        ? "reserved prefix (xml) must not be undeclared or bound to another namespace name"
        : "prefix must not be bound to one of the reserved namespace names");
    }
    if (uri === XMLNS_NAMESPACE) this.fail("prefix must not be bound to one of the reserved namespace names");
    previous.push([prefix, this.namespaces.get(prefix)]);
    if (uri === "") this.namespaces.delete(prefix);
    else this.namespaces.set(prefix, uri);
  }

  private addAttribute(name: Name, start: number, stop: number, value: string | null): void {
    if (this.length >= this.starts.length) {
      for (const key of ["starts", "ends"] as const) {
        const larger = new Int32Array(this.length * 2);
        larger.set(this[key]);
        this[key] = larger;
      }
    }
    this.attributeNames[this.length] = name;
    this.starts[this.length] = start;
    this.ends[this.length] = stop;
    this.values[this.length] = value;
    this.length += 1;
  }

  private startElement(start: number): void {
    const element = this.intern(start + 1, this.tagNameEnd);
    const defaults = this.defaults.size === 0 ? undefined : this.defaults.get(element);
    const serial = (this.tagNumber += 1);
    const inDocument = this.entityStart < 0;
    const { scannedNames, scanned } = this;
    let previous: [string, string | undefined][] | null = null;
    let prefixed = false;
    this.length = 0;
    for (let index = 0; index < scanned * 5; index += 5) {
      const name = this.intern(scannedNames[index]!, scannedNames[index + 1]!);
      if (name.usedIn === serial) this.fail("duplicate attribute", inDocument ? scannedNames[index]! : undefined);
      name.usedIn = serial;
      const valueStart = scannedNames[index + 2]!;
      const valueEnd = scannedNames[index + 3]!;
      const value = scannedNames[index + 4] === 1
        ? this.attributeValue(valueStart, valueEnd, defaults?.find((item) => item.name === name)?.cdata ?? true)
        : null;
      if (name.declares !== null) {
        this.bind(name.declares, value ?? detach(this.text.slice(valueStart, valueEnd)), previous ??= []);
      } else {
        if (name.prefix !== "") prefixed = true;
        this.addAttribute(name, valueStart, valueEnd, value);
      }
    }
    for (const { name, value } of defaults ?? []) {
      if (value === null || name.usedIn === serial) continue;
      name.usedIn = serial;
      if (name.declares !== null) this.bind(name.declares, value, previous ??= []);
      else {
        if (name.prefix !== "") prefixed = true;
        this.addAttribute(name, 0, 0, value);
      }
    }
    this.declared.push(previous && { version: this.namespaceVersion, previous });
    if (previous) this.namespaceVersion = this.lastVersion += 1;
    if (prefixed) this.expandAttributes();
    const tag = this.tagOf(element);
    this.open.push(element);
    this.handler.start?.(tag, this);
  }

  private expandAttributes(): void {
    const version = this.namespaceVersion;
    const seen = new Set<string>();
    for (let index = 0; index < this.length; index += 1) {
      const name = this.attributeNames[index]!;
      if (name.prefix === "") continue;
      if (name.attributeVersion !== version) {
        const uri = this.namespaces.get(name.prefix);
        if (uri === undefined) this.fail("unbound prefix");
        name.attribute = `{${uri}}${name.local}`;
        name.attributeVersion = version;
      }
      if (seen.has(name.attribute)) this.fail("duplicate attribute");
      seen.add(name.attribute);
    }
  }

  private endElement(): void {
    const element = this.open[this.open.length - 1]!;
    // The namespaces of this element are still valid, so its tag is too.
    this.handler.end?.(this.tagOf(element));
    this.open.pop();
    const declared = this.declared.pop();
    if (!declared) return;
    for (const [prefix, uri] of declared.previous.reverse()) {
      if (uri === undefined) this.namespaces.delete(prefix);
      else this.namespaces.set(prefix, uri);
    }
    this.namespaceVersion = declared.version;
  }

  private tagOf(element: Name): string {
    if (element.tagVersion !== this.namespaceVersion) {
      const uri = this.namespaces.get(element.prefix);
      if (uri === undefined && element.prefix !== "") this.fail("unbound prefix");
      element.tag = uri === undefined ? element.local : `{${uri}}${element.local}`;
      element.tagVersion = this.namespaceVersion;
    }
    return element.tag;
  }

  /** Normalize an attribute value and expand its references. */
  private attributeValue(start: number, stop: number, cdata: boolean): string {
    let result = "";
    const addSpace = (): void => {
      if (cdata || (result !== "" && !result.endsWith(" "))) result += " ";
    };
    // Entities use their own text; errors inside them are reported at the current token.
    const append = (text: string, from: number, to: number, inDocument: boolean): void => {
      const saved = { text: this.text, end: this.end };
      this.text = text;
      this.end = to;
      const at = (position: number): number | undefined => (inDocument ? position : undefined);
      let run = from;
      let position = from;
      while (position < to) {
        const type = CLASSES[text.charCodeAt(position)]!;
        if (type === C.Lt) this.fail("not well-formed (invalid token)", at(position));
        if (type !== C.Amp && !isSpaceType(type)) {
          position += 1;
          continue;
        }
        if (position > run) result += text.slice(run, position);
        if (type !== C.Amp) {
          addSpace();
          position += type === C.Cr && text.charCodeAt(position + 1) === 0x0a && position + 1 < to ? 2 : 1;
          run = position;
          continue;
        }
        const reference = position;
        const next = this.scanReference(position + 1);
        if (next < 0) {
          this.fail("not well-formed (invalid token)", at(next === INVALID ? this.bad : reference));
        }
        position = next;
        run = next;
        if (this.token === Token.CharRef) {
          const value = this.referencedChar(reference);
          if (value < 0) this.fail("reference to invalid character number", at(reference));
          if (value === 0x20) addSpace();
          else result += String.fromCodePoint(value);
          continue;
        }
        const name = text.slice(reference + 1, next - 1);
        if (Object.hasOwn(PREDEFINED, name)) {
          result += PREDEFINED[name];
          continue;
        }
        const entity = this.entities.get(name);
        if (!entity) {
          if (!this.hasParamEntityRefs || this.standalone) this.fail("undefined entity");
          continue;
        }
        if (entity.open) this.fail("recursive entity reference");
        if (entity.notation) this.fail("reference to binary entity", at(reference));
        if (entity.text === null) this.fail("reference to external entity in attribute", at(reference));
        this.expand(entity);
        entity.open = true;
        append(entity.text, 0, entity.text.length, false);
        entity.open = false;
      }
      if (position > run) result += text.slice(run, position);
      Object.assign(this, saved);
    };
    append(this.text, start, stop, true);
    return cdata || !result.endsWith(" ") ? result : result.slice(0, -1);
  }

  // ---------------------------------------------------------------- attributes

  name(index: number): string {
    const name = this.attributeNames[index]!;
    return name.prefix === "" ? name.raw : name.attribute;
  }

  value(index: number): string {
    return this.values[index] ?? detach(this.text.slice(this.starts[index]!, this.ends[index]!));
  }

  indexOf(name: string): number {
    for (let index = 0; index < this.length; index += 1) if (this.name(index) === name) return index;
    return -1;
  }

  get(name: string): string | undefined {
    const index = this.indexOf(name);
    return index < 0 ? undefined : this.value(index);
  }

  entries(): [string, string][] {
    return Array.from({ length: this.length }, (_, index) => [this.name(index), this.value(index)]);
  }

  float(index: number): number {
    const value = this.values[index]!;
    return value === null
      ? parseFloatRange(this.text, this.starts[index]!, this.ends[index]!)
      : parseFloatRange(value, 0, value.length);
  }

  uint32(index: number): number {
    const value = this.values[index]!;
    return value === null
      ? parseUint32Range(this.text, this.starts[index]!, this.ends[index]!)
      : parseUint32Range(value, 0, value.length);
  }

  // ---------------------------------------------------------------- prolog and DTD

  private scanLiteral(start: number): number {
    const quote = this.text[start];
    let position = start + 1;
    while (position < this.end) {
      if (this.text[position] === quote) {
        this.token = Token.Literal;
        position += 1;
        if (position >= this.end) return this.more ? PARTIAL : position;
        return /[ \t\r\n>%[]/.test(this.text[position]!) ? position : this.invalid(position);
      }
      position = this.anyChar(position);
      if (position < 0) return position;
    }
    return PARTIAL;
  }

  /** After `%`. */
  private scanPercent(start: number): number {
    if (start >= this.end) return PARTIAL;
    const type = this.typeAt(start);
    if (isSpaceType(type) || type === C.Percent) {
      this.token = Token.Percent;
      return start;
    }
    const first = this.nameStart(start);
    if (first < 0) return first;
    const position = this.skipName(start + 1);
    if (position < this.end && this.typeAt(position) === C.Semicolon) {
      this.token = Token.ParamEntityRef;
      return position + 1;
    }
    return this.afterName(position);
  }

  /** After `<!`. */
  private scanDeclaration(start: number): number {
    const { end } = this;
    if (start >= end) return PARTIAL;
    let type = this.typeAt(start);
    if (type === C.Minus) return this.scanComment(start + 1);
    if (type === C.OpenBracket) {
      this.token = Token.CondSectOpen;
      return start + 1;
    }
    const isLetter = (value: C, position: number): boolean =>
      value === C.NameStart && this.text.charCodeAt(position) < 128;
    if (!isLetter(type, start)) return this.invalid(start);
    for (let position = start + 1; position < end; position += 1) {
      type = this.typeAt(position);
      if (type === C.Percent) {
        if (position + 1 >= end) return PARTIAL;
        const next = this.typeAt(position + 1);
        if (isSpaceType(next) || next === C.Percent) return this.invalid(position);
      }
      if (type === C.Percent || isSpaceType(type)) {
        this.token = Token.DeclOpen;
        return position;
      }
      if (!isLetter(type, position)) return this.invalid(position);
    }
    return PARTIAL;
  }

  /** The next token outside of the root element. At the end of the document it can be incomplete. */
  private scanProlog(start: number): number {
    const { text, end } = this;
    const single = (token: Token): number => {
      this.token = token;
      return start + 1;
    };
    /** A token whose end is only known from the next character. */
    const open = (token: Token, position: number): number => {
      this.token = token;
      return this.more ? PARTIAL : position;
    };
    const type = this.typeAt(start);
    switch (type) {
      case C.Quote:
      case C.Apostrophe:
        return this.scanLiteral(start);
      case C.Lt: {
        if (start + 1 >= end) return PARTIAL;
        const next = this.typeAt(start + 1);
        if (next === C.Exclamation) return this.scanDeclaration(start + 2);
        if (next === C.Question) return this.scanPi(start + 2);
        if (next === C.NameStart || (text.charCodeAt(start + 1) >= 128 && text[start + 1] !== INVALID_BYTE)) {
          this.token = Token.InstanceStart;
          return start;
        }
        return this.invalid(start + 1);
      }
      case C.Space:
      case C.Lf:
      case C.Cr: {
        let position = start;
        while (position < end && isSpaceType(this.typeAt(position))) position += 1;
        if (position === end && this.more && text[end - 1] === "\r") position -= 1;
        this.token = Token.PrologSpace;
        return position === start ? PARTIAL : position;
      }
      case C.Percent: return this.scanPercent(start + 1);
      case C.Comma: return single(Token.Comma);
      case C.OpenBracket: return single(Token.OpenBracket);
      case C.CloseBracket:
        if (start + 1 >= end) return open(Token.CloseBracket, start + 1);
        if (text[start + 1] === "]") {
          if (start + 2 >= end) return PARTIAL;
          if (text[start + 2] === ">") {
            this.token = Token.CondSectClose;
            return start + 3;
          }
        }
        return single(Token.CloseBracket);
      case C.OpenParen: return single(Token.OpenParen);
      case C.CloseParen: {
        if (start + 1 >= end) return open(Token.CloseParen, start + 1);
        const next = this.typeAt(start + 1);
        const suffix = next === C.Asterisk ? Token.CloseParenAsterisk : next === C.Question ? Token.CloseParenQuestion
          : next === C.Plus ? Token.CloseParenPlus : null;
        if (suffix !== null) {
          this.token = suffix;
          return start + 2;
        }
        return isSpaceType(next) || next === C.Gt || next === C.Comma || next === C.Bar || next === C.CloseParen
          ? single(Token.CloseParen) : this.invalid(start + 1);
      }
      case C.Bar: return single(Token.Or);
      case C.Gt: return single(Token.DeclClose);
      case C.Hash: {
        const first = this.nameStart(start + 1);
        if (first < 0) return first;
        const position = this.skipName(start + 2);
        if (position >= end) return open(Token.PoundName, position);
        this.token = Token.PoundName;
        return /[ \t\r\n)>%|]/.test(text[position]!) ? position : this.afterName(position);
      }
      case C.NameStart:
      case C.Digit:
      case C.Name:
      case C.Minus:
      case C.Colon:
        break;
      default:
        return this.afterName(start);
    }
    let token = type === C.NameStart ? Token.NameToken : Token.Nmtoken;
    for (let position = start + 1; ; position += 1) {
      position = this.skipName(position);
      if (position >= end) return open(token, position);
      switch (this.typeAt(position)) {
        case C.Gt:
        case C.CloseParen:
        case C.Comma:
        case C.Bar:
        case C.OpenBracket:
        case C.Percent:
        case C.Space:
        case C.Cr:
        case C.Lf:
          this.token = token;
          return position;
        case C.Colon:
          if (token !== Token.NameToken) token = Token.Nmtoken;
          else {
            token = Token.PrefixedName;
            if (position + 1 >= end) return PARTIAL;
            const next = this.typeAt(position + 1);
            if (next === C.Incomplete) return PARTIAL_CHAR;
            if (!isNameType(next)) token = Token.Nmtoken;
          }
          break;
        case C.Plus:
        case C.Asterisk:
        case C.Question:
          if (token === Token.Nmtoken) return this.invalid(position);
          this.token = this.typeAt(position) === C.Plus ? Token.NamePlus
            : this.typeAt(position) === C.Asterisk ? Token.NameAsterisk : Token.NameQuestion;
          return position + 1;
        default:
          return this.afterName(position);
      }
    }
  }

  private prolog(): void {
    for (;;) {
      const start = this.pos;
      this.event = start;
      if (start >= this.end) {
        if (this.more) return;
        this.fail(this.oddByte ? "unclosed token" : "no element found");
      }
      if (this.text.charCodeAt(start) === 0xfeff && this.role === "prolog0" && this.line === 1 && this.column === 0 &&
        start === 0) {
        this.pos = 1;
        continue;
      }
      const next = this.scanProlog(start);
      if (next < 0) {
        if (this.more && next !== INVALID) return;
        this.failScan(next);
      }
      if (this.token === Token.InstanceStart && this.role.startsWith("prolog")) {
        this.phase = "content";
        return;
      }
      if (!this.declaration(start, next)) {
        if (this.token === Token.ParamEntityRef) this.fail("illegal parameter entity reference");
        if (this.token === Token.XmlDecl) this.fail("XML or text declaration not at start of entity");
        this.fail("syntax error");
      }
      this.pos = next;
    }
  }

  private epilog(): void {
    for (;;) {
      const start = this.pos;
      this.event = start;
      if (start >= this.end) {
        if (!this.more && this.oddByte) this.fail("unclosed token");
        return;
      }
      const next = this.scanProlog(start);
      if (next < 0) {
        if (this.more && next !== INVALID) return;
        this.failScan(next);
      }
      if (this.token !== Token.PrologSpace && this.token !== Token.Comment && this.token !== Token.Pi) {
        this.fail("junk after document element");
      }
      this.pos = next;
    }
  }

  /**
   * One step of the document type declaration (`xmlrole.c`). `role` names what is expected next.
   * Returns false if the token is not allowed.
   */
  private declaration(start: number, next: number): boolean {
    const { token } = this;
    const word = (): string => this.text.slice(start, next);
    const isName = token === Token.NameToken;
    const isElementName = isName || token === Token.PrefixedName;
    const go = (role: string): true => {
      this.role = role;
      return true;
    };
    const { role } = this;
    if (role === "prolog0" || role === "prolog1" || role === "prolog2") {
      switch (token) {
        case Token.XmlDecl:
          if (role !== "prolog0") return false;
          this.xmlDeclaration(start, next);
          return go("prolog1");
        case Token.PrologSpace:
        case Token.Pi:
        case Token.Comment:
          return go(role === "prolog0" ? "prolog1" : role);
        case Token.DeclOpen:
          return role !== "prolog2" && word() === "<!DOCTYPE" && go("doctype0");
        default:
          return false;
      }
    }
    if (role === "subset") {
      switch (token) {
        case Token.PrologSpace:
        case Token.Pi:
        case Token.Comment:
          return true;
        case Token.DeclOpen: {
          const roles: Record<string, string> = {
            "<!ENTITY": "entity0", "<!ATTLIST": "attlist0", "<!ELEMENT": "element0", "<!NOTATION": "notation0",
          };
          const declared = word();
          return Object.hasOwn(roles, declared) && go(roles[declared]!);
        }
        case Token.ParamEntityRef:
          // Parameter entities are not loaded, so later declarations are only used in standalone documents.
          this.hasParamEntityRefs = true;
          this.keepProcessing = this.standalone;
          return true;
        case Token.CloseBracket:
          return go("doctype5");
        default:
          return false;
      }
    }
    if (token === Token.PrologSpace) return true;
    const isLiteral = token === Token.Literal;
    const closes = token === Token.DeclClose;
    switch (role) {
      case "doctype0": return isElementName && go("doctype1");
      case "doctype1":
      case "doctype4":
        if (token === Token.OpenBracket) return go("subset");
        if (closes) return go("prolog2");
        if (role === "doctype4" || !isName) return false;
        return word() === "SYSTEM" ? go("doctype3") : word() === "PUBLIC" && go("doctype2");
      case "doctype2":
        if (!isLiteral) return false;
        this.hasParamEntityRefs = true;
        this.publicId(start, next);
        return go("doctype3");
      case "doctype3":
        if (!isLiteral) return false;
        this.hasParamEntityRefs = true;
        return go("doctype4");
      case "doctype5": return closes && go("prolog2");

      case "entity0":
        if (token === Token.Percent) return go("parameter0");
        if (!isName) return false;
        this.entity = null;
        if (this.keepProcessing && !Object.hasOwn(PREDEFINED, word()) && !this.entities.has(word())) {
          this.entity = { text: null, notation: false, open: false };
          this.entities.set(detach(word()), this.entity);
        }
        return go("entity1");
      case "parameter0":
        this.entity = null;
        return isName && go("parameter1");
      case "entity1":
      case "parameter1": {
        if (isLiteral) {
          if (this.keepProcessing) {
            const value = this.entityValue(start + 1, next - 1);
            if (this.entity) this.entity.text = value;
          }
          return go("close");
        }
        if (!isName) return false;
        const external = role === "entity1" ? "entity" : "parameter";
        return word() === "SYSTEM" ? go(`${external}3`) : word() === "PUBLIC" && go(`${external}2`);
      }
      case "entity2":
      case "parameter2":
        if (!isLiteral) return false;
        this.publicId(start, next);
        return go(role === "entity2" ? "entity3" : "parameter3");
      case "entity3": return isLiteral && go("entity4");
      case "parameter3": return isLiteral && go("close");
      case "entity4": return closes ? go("subset") : isName && word() === "NDATA" && go("entity5");
      case "entity5":
        if (isName && this.entity) this.entity.notation = true;
        return isName && go("close");
      case "close": return closes && go("subset");

      case "notation0": return isName && go("notation1");
      case "notation1":
        if (!isName) return false;
        return word() === "SYSTEM" ? go("notation3") : word() === "PUBLIC" && go("notation2");
      case "notation2":
        if (!isLiteral) return false;
        this.publicId(start, next);
        return go("notation4");
      case "notation3": return isLiteral && go("close");
      case "notation4": return closes ? go("subset") : isLiteral && go("close");

      case "attlist0":
        if (!isElementName) return false;
        this.element = this.intern(start, next);
        return go("attlist1");
      case "attlist1":
        if (closes) return go("subset");
        if (!isElementName) return false;
        this.attributeName = this.intern(start, next);
        this.attributeCdata = false;
        return go("attlist2");
      case "attlist2":
        if (token === Token.OpenParen) return go("attlist3");
        if (!isName) return false;
        if (word() === "NOTATION") return go("attlist5");
        this.attributeCdata = word() === "CDATA";
        return ATTRIBUTE_TYPES.has(word()) && go("attlist8");
      case "attlist3": return (isElementName || token === Token.Nmtoken) && go("attlist4");
      case "attlist4": return token === Token.CloseParen ? go("attlist8") : token === Token.Or && go("attlist3");
      case "attlist5": return token === Token.OpenParen && go("attlist6");
      case "attlist6": return isName && go("attlist7");
      case "attlist7": return token === Token.CloseParen ? go("attlist8") : token === Token.Or && go("attlist6");
      case "attlist8":
        if (token === Token.PoundName) {
          if (word() === "#FIXED") return go("attlist9");
          if (word() !== "#IMPLIED" && word() !== "#REQUIRED") return false;
          this.defineAttribute(null);
          return go("attlist1");
        }
        if (!isLiteral) return false;
        this.defineAttribute([start + 1, next - 1]);
        return go("attlist1");
      case "attlist9":
        if (!isLiteral) return false;
        this.defineAttribute([start + 1, next - 1]);
        return go("attlist1");

      case "element0": return isElementName && go("element1");
      case "element1":
        if (token === Token.OpenParen) {
          this.groups = [""];
          return go("element2");
        }
        return isName && (word() === "EMPTY" || word() === "ANY") && go("close");
      case "element2":
        if (token === Token.PoundName) return word() === "#PCDATA" && go("element3");
        return this.contentModel();
      case "element3":
        if (token === Token.CloseParen || token === Token.CloseParenAsterisk) return go("close");
        return token === Token.Or && go("element4");
      case "element4": return isElementName && go("element5");
      case "element5": return token === Token.CloseParenAsterisk ? go("close") : token === Token.Or && go("element4");
      case "element6": return this.contentModel();
      case "element7":
        switch (token) {
          case Token.CloseParen:
          case Token.CloseParenAsterisk:
          case Token.CloseParenQuestion:
          case Token.CloseParenPlus:
            this.groups.pop();
            return this.groups.length === 0 ? go("close") : true;
          case Token.Comma:
          case Token.Or: {
            const connector = token === Token.Comma ? "," : "|";
            const last = this.groups.length - 1;
            if (this.groups[last] !== "" && this.groups[last] !== connector) return false;
            this.groups[last] = connector;
            return go("element6");
          }
          default:
            return false;
        }
      default:
        return false;
    }
  }

  private contentModel(): boolean {
    switch (this.token) {
      case Token.OpenParen:
        this.groups.push("");
        this.role = "element6";
        return true;
      case Token.NameToken:
      case Token.PrefixedName:
      case Token.NameAsterisk:
      case Token.NamePlus:
      case Token.NameQuestion:
        this.role = "element7";
        return true;
      default:
        return false;
    }
  }

  private defineAttribute(value: [start: number, stop: number] | null): void {
    if (!this.keepProcessing) return;
    const text = value && this.attributeValue(value[0], value[1], this.attributeCdata);
    const name = this.attributeName!;
    let defaults = this.defaults.get(this.element!);
    if (!defaults) this.defaults.set(this.element!, defaults = []);
    // The first declaration of an attribute counts.
    if (!defaults.some((item) => item.name === name)) {
      defaults.push({ name, value: text, cdata: this.attributeCdata });
    }
  }

  private publicId(start: number, next: number): void {
    for (let position = start + 1; position < next - 1; position += 1) {
      if (!/[-a-zA-Z0-9 \r\n'()+,./:=?;!*#@$_%]/.test(this.text[position]!)) {
        this.fail("illegal character(s) in public id", position);
      }
    }
  }

  /** The text of an internal entity: character references are expanded, other references are kept. */
  private entityValue(start: number, stop: number): string {
    const { text, end } = this;
    this.end = stop;
    let result = "";
    let position = start;
    while (position < stop) {
      const type = this.typeAt(position);
      if (type === C.Percent) {
        const next = this.scanPercent(position + 1);
        if (next === PARTIAL) this.fail("not well-formed (invalid token)", position);
        if (next < 0) this.fail("not well-formed (invalid token)", this.bad);
        if (this.token === Token.Percent) this.fail("not well-formed (invalid token)", next);
        this.fail("illegal parameter entity reference", position);
      } else if (type === C.Amp) {
        const next = this.scanReference(position + 1);
        if (next < 0) this.fail("not well-formed (invalid token)", next === INVALID ? this.bad : position);
        if (this.token === Token.CharRef) {
          const value = this.referencedChar(position);
          if (value < 0) this.fail("reference to invalid character number", position);
          result += String.fromCodePoint(value);
        } else result += text.slice(position, next);
        position = next;
      } else if (type === C.Cr) {
        result += "\n";
        position += text.charCodeAt(position + 1) === 0x0a && position + 1 < stop ? 2 : 1;
      } else {
        result += text[position];
        position += 1;
      }
    }
    this.end = end;
    // The scanners changed the token of the literal.
    this.token = Token.Literal;
    return result;
  }

  private xmlDeclaration(start: number, next: number): void {
    const { text } = this;
    const stop = next - 2;
    const isSpace = (at: number): boolean => at < stop && isSpaceType(this.typeAt(at));
    const wrong = (at: number): never => this.fail("XML declaration not well-formed", at);
    let position = start + 5;
    const read = (): { name: string; nameStart: number; value: string; valueStart: number } | null => {
      if (position >= stop) return null;
      if (!isSpace(position)) wrong(position);
      const first = position;
      while (isSpace(position)) position += 1;
      if (position >= stop) {
        position = first;
        return null;
      }
      const nameStart = position;
      while (position < stop && text[position] !== "=" && !isSpace(position)) {
        if (text.charCodeAt(position) >= 128) wrong(position);
        position += 1;
      }
      const name = text.slice(nameStart, position);
      while (isSpace(position)) position += 1;
      if (position >= stop || text[position] !== "=" || name === "") wrong(position);
      position += 1;
      while (isSpace(position)) position += 1;
      const quote = text[position];
      if (position >= stop || (quote !== '"' && quote !== "'")) wrong(position);
      position += 1;
      const valueStart = position;
      while (text[position] !== quote) {
        if (position >= stop || !/[-a-zA-Z0-9._]/.test(text[position]!)) wrong(position);
        position += 1;
      }
      const value = text.slice(valueStart, position);
      position += 1;
      return { name, nameStart, value, valueStart };
    };

    const version = read();
    if (!version) wrong(position);
    if (version!.name !== "version") wrong(version!.nameStart);
    if (!/^1\.[0-9]+$/.test(version!.value)) wrong(version!.valueStart);
    let attribute = read();
    let encoding: typeof attribute = null;
    if (attribute?.name === "encoding") {
      if (!/^[a-zA-Z]/.test(attribute.value)) wrong(attribute.valueStart);
      encoding = attribute;
      attribute = read();
    }
    if (attribute) {
      if (attribute.name !== "standalone") wrong(attribute.nameStart);
      if (attribute.value !== "yes" && attribute.value !== "no") wrong(attribute.valueStart);
      this.standalone = attribute.value === "yes";
      while (isSpace(position)) position += 1;
      if (position < stop) wrong(position);
    }
    if (encoding) this.declareEncoding(encoding.value, encoding.valueStart);
  }

  private declareEncoding(label: string, position: number): void {
    const name = label.toLowerCase();
    if (["utf-8", "us-ascii", "iso-8859-1", "utf-16", "utf-16le", "utf-16be"].includes(name)) {
      const same = this.wideName === null
        ? !name.startsWith("utf-16")
        : name === "utf-16" || name === this.wideName;
      if (!same) this.fail("encoding specified in XML declaration is incorrect", position);
      if (name === "us-ascii") this.decode = singleByteDecoder("�".repeat(128));
      if (name === "iso-8859-1") this.decode = singleByteDecoder(highCharacters("latin1"));
      return;
    }
    if (/^(?:cp037|cp500|cp1140|ibm037|ibm500)$/.test(name)) this.fail("unknown encoding", position);
    const high = highCharacters(label);
    if (this.wideName === null) this.decode = singleByteDecoder(high);
  }
}

// ------------------------------------------------------------------ trees

/** The parts of `xml.etree.ElementTree.Element` that are needed here. */
export class XmlElement {
  text: string | null = null;
  tail: string | null = null;
  readonly children: XmlElement[] = [];

  constructor(readonly tag: string, readonly attrib: Map<string, string> = new Map()) {}

  get(name: string): string | undefined {
    return this.attrib.get(name);
  }

  /** The first child with this tag. */
  find(tag: string): XmlElement | null {
    return this.children.find((child) => child.tag === tag) ?? null;
  }

  findAll(tag: string): XmlElement[] {
    return this.children.filter((child) => child.tag === tag);
  }

  /** All elements below this one, in document order. */
  *descendants(): Generator<XmlElement, void, undefined> {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  }
}

/** `xml.etree.ElementTree.TreeBuilder`. */
export class XmlTreeBuilder implements XmlHandler {
  private readonly stack: XmlElement[] = [];
  private root: XmlElement | null = null;
  private last: XmlElement | null = null;
  private tail = false;
  private data: string[] = [];

  /** The innermost open element. */
  get current(): XmlElement | null {
    return this.stack.at(-1) ?? null;
  }

  private flush(): void {
    if (this.data.length === 0) return;
    const text = detach(this.data.join(""));
    this.data = [];
    if (this.last) this.last[this.tail ? "tail" : "text"] = text;
  }

  start(tag: string, attributes: XmlAttributes): void {
    this.flush();
    const element = new XmlElement(tag, new Map(attributes.entries()));
    this.current?.children.push(element);
    this.root ??= element;
    this.stack.push(element);
    this.last = element;
    this.tail = false;
  }

  /**
   * Call this instead of `start` for an element that is not kept, and do not call `end` for it.
   * As after `parent.remove(element)`, its tail is lost too.
   */
  skip(): void {
    this.flush();
    this.last = null;
  }

  end(): void {
    this.flush();
    this.last = this.stack.pop()!;
    this.tail = true;
  }

  text(data: string): void {
    this.data.push(data);
  }

  /** The root, after the parser was closed. */
  close(): XmlElement {
    return this.root!;
  }
}

/** `xml.etree.ElementTree.fromstring(data)`. */
export function parseXml(data: Uint8Array | string): XmlElement {
  const builder = new XmlTreeBuilder();
  const parser = new XmlStreamParser(builder);
  parser.feed(typeof data === "string" ? new TextEncoder().encode(data) : data);
  parser.close();
  return builder.close();
}

const KNOWN_PREFIXES: Readonly<Record<string, string>> = {
  [XML_NAMESPACE]: "xml",
  "http://www.w3.org/1999/xhtml": "html",
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#": "rdf",
  "http://schemas.xmlsoap.org/wsdl/": "wsdl",
  "http://www.w3.org/2001/XMLSchema": "xs",
  "http://www.w3.org/2001/XMLSchema-instance": "xsi",
  "http://purl.org/dc/elements/1.1/": "dc",
};

const escapeText = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeAttribute = (text: string): string => escapeText(text).replaceAll('"', "&quot;")
  .replaceAll("\r", "&#13;").replaceAll("\n", "&#10;").replaceAll("\t", "&#09;");

/** `xml.etree.ElementTree.tostring(root, encoding="unicode")`. */
export function xmlToString(root: XmlElement): string {
  const qualified = new Map<string, string>();
  const prefixes = new Map<string, string>();
  const add = (name: string): void => {
    if (qualified.has(name)) return;
    const end = name.startsWith("{") ? name.lastIndexOf("}") : -1;
    if (end < 0) {
      qualified.set(name, name);
      return;
    }
    const uri = name.slice(1, end);
    let prefix = prefixes.get(uri);
    if (prefix === undefined) {
      prefix = Object.hasOwn(KNOWN_PREFIXES, uri) ? KNOWN_PREFIXES[uri]! : `ns${prefixes.size}`;
      if (prefix !== "xml") prefixes.set(uri, prefix);
    }
    qualified.set(name, `${prefix}:${name.slice(end + 1)}`);
  };
  const collect = (element: XmlElement): void => {
    add(element.tag);
    for (const name of element.attrib.keys()) add(name);
    for (const child of element.children) collect(child);
  };
  collect(root);

  const parts: string[] = [];
  const write = (element: XmlElement, declarations: [uri: string, prefix: string][]): void => {
    const tag = qualified.get(element.tag)!;
    parts.push(`<${tag}`);
    for (const [uri, prefix] of declarations) parts.push(` xmlns:${prefix}="${escapeAttribute(uri)}"`);
    for (const [name, value] of element.attrib) parts.push(` ${qualified.get(name)}="${escapeAttribute(value)}"`);
    if (element.text || element.children.length > 0) {
      parts.push(">");
      if (element.text) parts.push(escapeText(element.text));
      for (const child of element.children) write(child, []);
      parts.push(`</${tag}>`);
    } else parts.push(" />");
    if (element.tail) parts.push(escapeText(element.tail));
  };
  write(root, [...prefixes].sort(([, left], [, right]) => (left < right ? -1 : left > right ? 1 : 0)));
  return parts.join("");
}
