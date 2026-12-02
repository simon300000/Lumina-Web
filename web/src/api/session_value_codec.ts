// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/session_value_codec.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Upstream uses this codec for Postgres sessions, which are not ported, and for feedback tickets. Only the
// encoder is needed. Differences: JavaScript has no tuples, so they are arrays. A typed array becomes a
// one-dimensional `ndarray`. A class instance becomes `{"__lumina_session_type__": "object", …}` with its
// fields, because JavaScript has no pickle.
import { PyTypeError } from "../engine/errors";
import { PyFloat, pyJsonDumps } from "../lib/python_json";

const TYPE_KEY = "__lumina_session_type__";

const DTYPES: Record<string, string> = {
  Uint8Array: "uint8", Uint8ClampedArray: "uint8", Int8Array: "int8", Uint16Array: "uint16", Int16Array: "int16",
  Uint32Array: "uint32", Int32Array: "int32", BigInt64Array: "int64", BigUint64Array: "uint64",
  Float32Array: "float32", Float64Array: "float64",
};

/** Part of a JSON text: text, or bytes that must be written as Base64. */
export type JsonPart = string | { base64: Blob };

/** Encode a value as JSON text. Binary data stays outside the text, so large arrays do not need large strings. */
export function encodeSessionValue(value: unknown): JsonPart[] {
  const parts: JsonPart[] = [];
  let text = "";

  const bytes = (data: Blob): void => {
    text += '"';
    parts.push(text, { base64: data });
    text = '"';
  };
  const tagged = (type: string): void => {
    text += `{"${TYPE_KEY}": "${type}", `;
  };
  const list = (items: Iterable<unknown>, write: (item: never) => void): void => {
    text += "[";
    let first = true;
    for (const item of items) {
      if (!first) text += ", ";
      first = false;
      write(item as never);
    }
    text += "]";
  };
  const pairs = (items: Iterable<[unknown, unknown]>): void => {
    text += '"items": ';
    list(items, (pair) => list(pair, encode));
    text += "}";
  };

  const encode = (item: unknown): void => {
    if (item === null || item === undefined) text += "null";
    else if (typeof item === "number" || item instanceof PyFloat) {
      const number = Number(item);
      if (Number.isFinite(number)) text += pyJsonDumps(item);
      else {
        tagged("float");
        text += `"value": "${Number.isNaN(number) ? "nan" : number > 0 ? "inf" : "-inf"}"}`;
      }
    } else if (typeof item === "string" || typeof item === "boolean" || typeof item === "bigint") {
      text += pyJsonDumps(item, { ensureAscii: false });
    } else if (typeof item !== "object") {
      throw new PyTypeError(`Session value of type '${typeof item}' is not serializable`);
    } else if (Array.isArray(item)) list(item, encode);
    else if (item instanceof Set) {
      tagged("set");
      text += '"items": ';
      list(item, encode);
      text += "}";
    } else if (item instanceof Map) {
      tagged("dict");
      pairs(item);
    } else if (ArrayBuffer.isView(item) && !(item instanceof DataView)) {
      const array = item as Uint8Array;
      const name = (Object.prototype.toString.call(array)).slice(8, -1);
      const dtype = DTYPES[name];
      if (dtype === undefined) throw new PyTypeError(`Session value of type '${name}' is not serializable`);
      tagged("ndarray");
      text += `"dtype": "${dtype}", "shape": [${array.length}], "data": `;
      // A Blob cannot be made from shared memory.
      bytes(new Blob([(array.buffer instanceof ArrayBuffer ? array : array.slice()) as BlobPart]));
      text += "}";
    } else if (item instanceof ArrayBuffer || item instanceof Blob) {
      tagged("bytes");
      text += '"data": ';
      bytes(new Blob([item]));
      text += "}";
    } else {
      const prototype: unknown = Object.getPrototypeOf(item);
      if (prototype === Object.prototype || prototype === null) {
        tagged("dict");
      } else {
        if (item instanceof Promise || item instanceof WeakMap || item instanceof WeakSet) {
          throw new PyTypeError(`Session value of type '${item.constructor.name}' is not serializable`);
        }
        tagged("object");
        text += `"class": ${pyJsonDumps(item.constructor.name)}, `;
      }
      pairs(Object.entries(item));
    }
  };

  encode(value);
  parts.push(text);
  return parts;
}
