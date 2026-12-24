// SPDX-License-Identifier: AGPL-3.0-only
// Typed form of msgpack values used by the msgpack reference data (tools/oracle/gen_numerics_msgpack.py).
// No Node APIs: the Chromium Worker test (tests/lib-browser) imports this file too.
import { ExtType, type FloatCodec, Timestamp } from '../../src/lib/msgpack.ts';

export type Typed = any;

export const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export const fromHex = (text: string) => Uint8Array.from({ length: text.length / 2 }, (_, i) => parseInt(text.slice(i * 2, i * 2 + 2), 16));

/** A Python float. `FloatCodec` lets tests tell 1.0 from 1. */
export class F {
  constructor(readonly value: number) {}
}
export const floats: FloatCodec = { wrap: (value) => new F(value), unwrap: (value) => (value instanceof F ? value.value : undefined) };


export function floatHex(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return view.getBigUint64(0).toString(16).padStart(16, '0');
}

/** The "typed" form of the fixtures; its JSON text is the same as Python's canonical text. */
export function toTyped(v: unknown): Typed {
  if (v === null) return { t: 'nil' };
  if (typeof v === 'boolean') return { t: 'bool', v };
  if (typeof v === 'bigint') {
    if (v >= -(2n ** 53n) + 1n && v <= 2n ** 53n - 1n) throw new Error(`bigint ${v} must be a number`);
    return { t: 'int', v: String(v) };
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`number ${v} is not a safe integer`);
    return { t: 'int', v: String(v) };
  }
  if (v instanceof F) return { t: 'float', v: floatHex(v.value) };
  if (typeof v === 'string') return { t: 'str', v };
  if (v instanceof Uint8Array) return { t: 'bin', v: hex(v) };
  if (v instanceof ExtType) return { t: 'ext', code: v.code, v: hex(v.data) };
  if (v instanceof Timestamp) return { t: 'ts', s: String(v.seconds), n: v.nanoseconds };
  if (Array.isArray(v)) return { t: 'list', v: v.map(toTyped) };
  if (v instanceof Map) return { t: 'dict', v: [...v].map(([k, x]) => [toTyped(k), toTyped(x)]) };
  throw new Error(`unexpected ${Object.prototype.toString.call(v)}`);
}

/**
 * `JSON.stringify(toTyped(v))` without recursion. msgpack allows 1024 levels. For maps, that is too deep for the
 * recursion of `toTyped` in a WebKit Worker, and for the browser's own `JSON.stringify` in a Firefox Worker.
 */
export function typedText(root: unknown): string {
  const parts: string[] = [];
  // Texts are written as they are, and values are replaced by their parts. The last entry is the next one.
  const next: ({ text: string } | { value: unknown })[] = [{ value: root }];
  for (let entry = next.pop(); entry; entry = next.pop()) {
    if ('text' in entry) {
      parts.push(entry.text);
      continue;
    }
    const { value } = entry;
    if (!Array.isArray(value) && !(value instanceof Map)) {
      parts.push(JSON.stringify(toTyped(value)));
      continue;
    }
    const inner: typeof next = [{ text: `{"t":"${Array.isArray(value) ? 'list' : 'dict'}","v":[` }];
    let first = true;
    for (const item of value) {
      if (!first) inner.push({ text: ',' });
      first = false;
      if (Array.isArray(value)) inner.push({ value: item });
      else inner.push({ text: '[' }, { value: item[0] }, { text: ',' }, { value: item[1] }, { text: ']' });
    }
    inner.push({ text: ']}' });
    for (const part of inner.reverse()) next.push(part);
  }
  return parts.join('');
}

export const unsafe = (s: string) => {
  const n = BigInt(s);
  return n >= -(2n ** 53n) + 1n && n <= 2n ** 53n - 1n ? Number(n) : n;
};

export function fromTyped(t: Typed): unknown {
  const n = t.n || 1; // Python: `* (n or 1)`
  switch (t.t) {
    case 'nil': return null;
    case 'bool': return t.v;
    case 'int': return unsafe(t.v);
    case 'float': {
      const view = new DataView(new ArrayBuffer(8));
      view.setBigUint64(0, BigInt(`0x${t.v}`));
      return new F(view.getFloat64(0));
    }
    case 'str': {
      const text = t.cp ? String.fromCodePoint(...t.cp) : t.v;
      return t.n ? text.repeat(t.n) : text;
    }
    case 'bin': return new Uint8Array(fromHex(t.v.repeat(n)));
    case 'ext': return new ExtType(t.code, new Uint8Array(fromHex(t.v.repeat(n))));
    case 'ts': return new Timestamp(unsafe(t.s), t.n);
    case 'list': {
      if (t.nest !== undefined) {
        let value: unknown = [];
        for (let i = 0; i < t.nest; i++) value = [value];
        return value;
      }
      const items = t.v.map(fromTyped);
      return Array.from({ length: items.length * n }, (_, i) => items[i % items.length]);
    }
    case 'dict': {
      if (t.nest !== undefined) {
        let value: unknown = new Map();
        for (let i = 0; i < t.nest; i++) value = new Map([['a', value]]);
        return value;
      }
      if (t.gen !== undefined) return new Map(Array.from({ length: t.gen }, (_, i) => [`k${i}`, i]));
      return new Map(t.v.map(([k, x]: [Typed, Typed]) => [fromTyped(k), fromTyped(x)]));
    }
    case 'unsupported':
      return t.name === 'set' ? new Set([1]) : t.name === 'complex' ? { re: 0, im: 1 } : new (class Foo {})();
  }
  throw new Error(`bad typed value ${JSON.stringify(t)}`);
}
