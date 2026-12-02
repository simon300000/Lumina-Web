// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The parts of Python's `xml.dom.minidom` (with expat) that are needed to change small XML files:
 * `parseString(data)` and `document.toxml(encoding="utf-8")` give the same bytes. `XmlStreamParser`
 * first checks the document, so the code below only splits well-formed XML. Documents with a DTD
 * are not supported.
 */
import { NotImplementedError, ParseError } from "../engine/errors.ts";
import { XmlStreamParser, parseXml } from "./xml_stream.ts";

export class DomElement {
  readonly children: DomNode[] = [];
  /** Names as written, such as `p:name`. Namespace declarations come first. */
  readonly attributes = new Map<string, string>();

  constructor(readonly tagName: string) {}

  get prefix(): string | null {
    const colon = this.tagName.indexOf(":");
    return colon < 0 ? null : this.tagName.slice(0, colon);
  }

  get localName(): string {
    return this.tagName.slice(this.tagName.indexOf(":") + 1);
  }

  getAttribute(name: string): string {
    return this.attributes.get(name) ?? "";
  }
}

export interface DomCharacters {
  readonly type: "text" | "cdata" | "comment";
  data: string;
}

export interface DomInstruction {
  readonly type: "instruction";
  readonly target: string;
  readonly data: string;
}

export type DomNode = DomElement | DomCharacters | DomInstruction;

export interface DomDocument {
  readonly children: DomNode[];
  readonly root: DomElement;
}

/** Check that the document is well-formed. */
function validate(data: Uint8Array, wide: boolean): void {
  // minidom separates expanded names with a space, not "}" like ElementTree, so it allows "}" in
  // namespaces. Elsewhere in XML, "|" can replace "}" without changing what is well-formed.
  const copy = data.slice();
  for (let index = 0; index < copy.length; index += 1) {
    if (copy[index] === 0x7d && (!wide || copy[index ^ 1] === 0)) copy[index] = 0x7c;
  }
  const parser = new XmlStreamParser({});
  parser.feed(copy);
  parser.close();
}

/** Decode a valid document. Line breaks become "\n", as expat reports them. */
function decode(data: Uint8Array, wide: boolean): string {
  let text: string;
  if (wide) {
    const bigEndian = data[0] === 0xfe || data[0] === 0;
    text = new TextDecoder(bigEndian ? "utf-16be" : "utf-16le").decode(data);
  } else {
    const start = String.fromCharCode(...data.subarray(0, 1024));
    const label = /^<\?xml[^>]*?\sencoding\s*=\s*["']([^"']*)/.exec(start)?.[1] ?? "utf-8";
    if (/^(?:utf-8|us-ascii)$/i.test(label)) text = new TextDecoder().decode(data);
    else {
      // Let the parser decode each byte above 127 that occurs.
      const declaration = `<?xml version='1.0' encoding='${label}'?><a>`;
      const characters = Array.from({ length: 256 }, (_, byte) => String.fromCharCode(byte));
      for (const byte of new Set(data)) {
        if (byte < 128) continue;
        const bytes = new TextEncoder().encode(`${declaration}?</a>`);
        bytes[declaration.length] = byte;
        characters[byte] = parseXml(bytes).text!;
      }
      text = Array.from(data, (byte) => characters[byte]).join("");
    }
  }
  return text.replace(/\r\n?/g, "\n");
}

const ENTITIES: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function expandReferences(text: string): string {
  return text.replace(/&([^;]*);/g, (_, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name]!;
    return String.fromCodePoint(name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
  });
}

/** `minidom.parseString(data)`. Throws `ParseError` for expat's errors. */
export function parseMinidom(data: Uint8Array): DomDocument {
  const wide = data[0] === 0 || data[1] === 0 || data[0] === 0xfe || data[0] === 0xff;
  validate(data, wide);
  const text = decode(data, wide);

  const children: DomNode[] = [];
  const open: DomElement[] = [];
  let root: DomElement | null = null;
  const current = (): DomNode[] => open.at(-1)?.children ?? children;
  let position = text.startsWith("<?xml") && /\s/.test(text[5]!) ? text.indexOf("?>") + 2 : 0;
  const until = (start: number, end: string): string => {
    const stop = text.indexOf(end, start);
    position = stop + end.length;
    return text.slice(start, stop);
  };
  const addText = (value: string): void => {
    if (value === "" || open.length === 0) return;
    const last = current().at(-1);
    if (last && !(last instanceof DomElement) && last.type === "text") last.data += value;
    else current().push({ type: "text", data: value });
  };

  while (position < text.length) {
    if (text[position] !== "<") {
      const next = text.indexOf("<", position);
      const stop = next < 0 ? text.length : next;
      addText(expandReferences(text.slice(position, stop)));
      position = stop;
    } else if (text.startsWith("<!--", position)) {
      current().push({ type: "comment", data: until(position + 4, "-->") });
    } else if (text.startsWith("<![CDATA[", position)) {
      const value = until(position + 9, "]]>");
      if (value !== "") current().push({ type: "cdata", data: value });
    } else if (text.startsWith("<!", position)) {
      throw new NotImplementedError("XML document types are not supported");
    } else if (text.startsWith("<?", position)) {
      const [, target, value] = /^(\S+)\s*([^]*)$/.exec(until(position + 2, "?>"))!;
      current().push({ type: "instruction", target: target!, data: value! });
    } else if (text.startsWith("</", position)) {
      until(position, ">");
      open.pop();
    } else {
      const tag = /[^\s/>]+/y;
      tag.lastIndex = position + 1;
      const element = new DomElement(tag.exec(text)![0]);
      const attribute = /\s+([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
      attribute.lastIndex = tag.lastIndex;
      const others: [string, string][] = [];
      let end = tag.lastIndex;
      for (let match = attribute.exec(text); match; match = attribute.exec(text)) {
        end = attribute.lastIndex;
        const value = expandReferences((match[2] ?? match[3]!).replace(/[\t\n]/g, " "));
        if (match[1] !== "xmlns" && !match[1]!.startsWith("xmlns:")) others.push([match[1]!, value]);
        else {
          // expat rejects the separator in namespaces.
          if (value.includes(" ")) throw new ParseError("syntax error");
          element.attributes.set(match[1]!, value);
        }
      }
      for (const [name, value] of others) element.attributes.set(name, value);
      current().push(element);
      root ??= element;
      open.push(element);
      if (until(end, ">").endsWith("/")) open.pop();
    }
  }
  return { children, root: root! };
}

const escape = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;").replaceAll(">", "&gt;");

/** `document.toxml(encoding="utf-8")`. */
export function documentToXml(document: DomDocument): Uint8Array<ArrayBuffer> {
  const parts = ['<?xml version="1.0" encoding="utf-8"?>'];
  const write = (node: DomNode): void => {
    if (node instanceof DomElement) {
      parts.push(`<${node.tagName}`);
      for (const [name, value] of node.attributes) parts.push(` ${name}="${escape(value)}"`);
      if (node.children.length === 0) parts.push("/>");
      else {
        parts.push(">");
        node.children.forEach(write);
        parts.push(`</${node.tagName}>`);
      }
    } else if (node.type === "instruction") parts.push(`<?${node.target} ${node.data}?>`);
    else if (node.type === "text") parts.push(escape(node.data));
    else if (node.type === "cdata") parts.push(`<![CDATA[${node.data}]]>`);
    else parts.push(`<!--${node.data}-->`);
  };
  document.children.forEach(write);
  return new TextEncoder().encode(parts.join(""));
}
