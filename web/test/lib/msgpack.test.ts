// SPDX-License-Identifier: AGPL-3.0-only
// Compares web/src/lib/msgpack.ts with msgpack 1.2.4 (the Cython extension) for
//   unpackb(data, raw=False)  and  packb(value, use_bin_type=True).
// Reference data: tests/fixtures/numerics/msgpack/cases.json, made by tools/oracle/gen_numerics_msgpack.py.
//
// Pass criteria, fixed before any result of the TypeScript code was seen. Everything is class E, so there is
// no tolerance anywhere:
//  - Decoding returns the same value as Python: same type (null, boolean, integer, float, string, bytes,
//    list, dict, ExtType, Timestamp), same order of dict entries, same floats bit for bit (-0 and NaN
//    included), and an integer is a `number` when it is a safe integer and a `bigint` otherwise.
//  - Encoding returns the same bytes (or the same length and SHA-256 for the long ones).
//  - Every error has the same class (registered name, so a JavaScript TypeError never passes for
//    Python's), the same message, and the same fields (UnicodeDecodeError start/end/reason, ExtraData
//    unpacked/extra). `instanceof` follows Python's base classes, and a serialize/deserialize round trip
//    (the Worker boundary) keeps class, message and fields.
//  - For a re-pack, the bytes equal Python's `packb(unpackb(data))`.
// Differences that cannot be avoided (messages of unsupported JavaScript objects name the JavaScript type)
// are checked by class and message prefix only and are listed in handoff-numerics-formats.md.
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { deserializeError, serializeError, UnicodeDecodeError, UnicodeEncodeError, ValueError } from '../../src/engine/errors.ts';
import {
  BufferFull,
  ExtraData,
  ExtType,
  type FloatCodec,
  FormatError,
  OutOfData,
  packb,
  StackError,
  Timestamp,
  unpackb,
  UnpackException,
} from '../../src/lib/msgpack.ts';
import { fixtureJson } from './fixtures.ts';
import { F, floats, fromHex, fromTyped, hex, toTyped, typedText, type Typed } from './msgpack_typed.ts';

interface Case {
  h?: string;
  z?: string;
  in?: Typed;
  a?: Typed[];
  c?: string;
  ok?: Typed;
  sha?: string;
  repack?: string;
  out?: string | { len: number; sha: string };
  err?: { cls: string; msg?: string; u?: [number, number, string]; fields?: any };
}
const data = fixtureJson('msgpack/cases.json') as {
  version: number[];
  classes: Record<string, string[]>;
  decode: Case[];
  encode: Case[];
  ctors: Case[];
};

const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex').slice(0, 24);
const input = (c: Case) => new Uint8Array(c.z !== undefined ? inflateSync(Buffer.from(c.z, 'base64')) : Buffer.from(c.h!, 'hex'));

function failure(run: () => unknown): any {
  try {
    run();
  } catch (e) {
    return e;
  }
  throw new Error('no error was thrown');
}

function checkError(e: any, expected: NonNullable<Case['err']>, what: string) {
  const registered = serializeError(e).registered;
  expect(registered, what).toBe(expected.cls);
  if (expected.cls === 'TypeError' && expected.msg?.startsWith("can not serialize '")) {
    expect(e.message, what).toMatch(/^can not serialize '.+' object$/);
  } else if (expected.msg !== undefined) {
    expect(e.message, what).toBe(expected.msg);
  }
  if (expected.cls === 'UnicodeDecodeError') {
    expect(e, what).toBeInstanceOf(UnicodeDecodeError);
    expect([e.start, e.end, e.reason], what).toEqual(expected.u);
    expect(e.encoding).toBe('utf-8');
  }
  if (expected.cls === 'UnicodeEncodeError') {
    expect(e, what).toBeInstanceOf(UnicodeEncodeError);
    expect([e.start, e.end, e.reason], what).toEqual(expected.u);
  }
  if (expected.cls === 'msgpack.ExtraData') {
    expect(hex(e.extra), what).toBe(expected.fields.extra);
    if (expected.fields.unpacked) expect(JSON.stringify(toTyped(e.unpacked)), what).toBe(JSON.stringify(expected.fields.unpacked));
    else expect(sha(JSON.stringify(toTyped(e.unpacked))), what).toBe(expected.fields.unpacked_sha);
  }
  // The error keeps class, message and fields across a Worker boundary.
  const copy: any = deserializeError(structuredClone(serializeError(e)));
  expect(serializeError(copy).registered, what).toBe(registered);
  expect(copy.message, what).toBe(e.message);
  expect(copy.name, what).toBe(e.name);
  expect(Object.getPrototypeOf(copy), what).toBe(Object.getPrototypeOf(e));
  if (e instanceof ExtraData) expect(copy.extra, what).toEqual(e.extra);
}

describe('msgpack reference data', () => {
  it('was made by msgpack 1.2.4', () => {
    expect(data.version).toEqual([1, 2, 4]);
    expect(data.decode.length).toBeGreaterThan(5000);
    expect(data.encode.length).toBeGreaterThan(300);
  });
});

describe('unpackb', () => {
  it('matches Python for every case', () => {
    for (const [index, c] of data.decode.entries()) {
      const bytes = input(c);
      const what = `decode #${index} ${c.h ?? `${bytes.length} bytes`}`;
      if (c.err) {
        checkError(failure(() => unpackb(bytes, { floats })), c.err, what);
        continue;
      }
      const result = unpackb(bytes, { floats });
      const text = JSON.stringify(toTyped(result));
      expect(typedText(result), what).toBe(text); // the browser test uses this form
      if (c.ok) expect(text, what).toBe(JSON.stringify(c.ok));
      else expect(sha(text), what).toBe(c.sha);
      if (c.repack !== undefined) expect(hex(packb(result, { floats })), what).toBe(c.repack);
    }
  });

  it('reads from the middle of a larger buffer', () => {
    const outer = new Uint8Array([9, 9, 0x92, 0x01, 0xa1, 0x61, 9]);
    expect(unpackb(outer.subarray(2, 6))).toEqual([1, 'a']);
    expect(() => unpackb(outer.subarray(2, 7))).toThrow(ExtraData);
  });

  it('returns plain numbers for floats without a codec', () => {
    expect(unpackb(new Uint8Array([0xcb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0]))).toBe(1.5);
    expect(unpackb(new Uint8Array([0xca, 0x3f, 0xc0, 0, 0]))).toBe(1.5);
  });
});

describe('packb', () => {
  it('matches Python for every case', () => {
    for (const [index, c] of data.encode.entries()) {
      const what = `encode #${index} ${JSON.stringify(c.in).slice(0, 100)}`;
      if (c.err) {
        checkError(failure(() => packb(fromTyped(c.in), { floats })), c.err, what);
        continue;
      }
      const bytes = packb(fromTyped(c.in), { floats });
      if (typeof c.out === 'string') expect(hex(bytes), what).toBe(c.out);
      else {
        expect(bytes.length, what).toBe(c.out!.len);
        expect(sha(bytes), what).toBe(c.out!.sha);
      }
    }
  });

  it('keeps the order of a Map, including keys that look like numbers', () => {
    const bytes = packb(new Map<string, number>([['10', 1], ['2', 2], ['1', 3]]));
    expect(hex(bytes)).toBe('83a23130' + '01' + 'a132' + '02' + 'a131' + '03');
    expect([...(unpackb(bytes) as Map<string, number>).keys()]).toEqual(['10', '2', '1']);
  });
});

describe('without Node globals', () => {
  it('decodes and encodes bytes keys, duplicate bytes keys and ordinary values without Buffer', () => {
    // maps with bytes keys: {b"a": 1, b"\\xff\\x00": 2, b"a": 3, "s": [1.5, "x", b""]}
    const packed = new Uint8Array([0x84, 0xc4, 1, 0x61, 1, 0xc4, 2, 0xff, 0, 2, 0xc4, 1, 0x61, 3, 0xa1, 0x73, 0x93, 0xcb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0, 0xa1, 0x78, 0xc4, 0]);
    const long = new Uint8Array([0x81, 0xc6, 0, 0, 0x40, 0, ...new Uint8Array(0x4000).fill(7), 1]);
    vi.stubGlobal('Buffer', undefined);
    try {
      expect(typeof Buffer).toBe('undefined');
      const value = unpackb(packed) as Map<unknown, unknown>;
      expect(value.size).toBe(3);
      const keys = [...value.keys()];
      expect([...(keys[0] as Uint8Array)]).toEqual([0x61]);
      expect([...(keys[1] as Uint8Array)]).toEqual([0xff, 0]);
      expect(keys[2]).toBe('s');
      expect(value.get(keys[0])).toBe(3);
      expect([...packb(value)]).toEqual([0x83, 0xc4, 1, 0x61, 3, 0xc4, 2, 0xff, 0, 2, 0xa1, 0x73, 0x93, 0xcb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0, 0xa1, 0x78, 0xc4, 0]);
      // a long bytes key, and two equal ones
      const map = unpackb(new Uint8Array([0x82, ...long.subarray(1), ...long.subarray(1, long.length - 1), 2])) as Map<unknown, unknown>;
      expect(map.size).toBe(1);
      expect([...map.values()]).toEqual([2]);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(typeof Buffer).toBe('function');
  });
});

describe('ExtType and Timestamp', () => {
  it('validate their arguments like msgpack.ext', () => {
    for (const [index, c] of data.ctors.entries()) {
      const args = c.a!.map((t) => (t.t === 'float' ? new DataView(fromHex(t.v).buffer).getFloat64(0) : fromTyped(t) as any));
      const make = () => (c.c === 'ExtType' ? new ExtType(args[0], args[1]) : new Timestamp(args[0], args[1]));
      const what = `${c.c} #${index}`;
      if (c.err) {
        checkError(failure(make), c.err, what);
      } else {
        const typed = toTyped(make());
        expect(JSON.stringify(typed), what).toBe(JSON.stringify(c.ok));
      }
    }
  });
});

describe('exceptions', () => {
  const classes: Record<string, any> = { UnpackException, BufferFull, OutOfData, FormatError, StackError, ExtraData };
  it('follow the base classes of msgpack.exceptions', () => {
    const make = (name: string): Error => (name === 'ExtraData' ? new ExtraData(null, new Uint8Array()) : new classes[name]());
    for (const [name, mro] of Object.entries(data.classes)) {
      const error = make(name);
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe(name);
      for (const base of mro) {
        if (base in classes) expect(error, `${name} is ${base}`).toBeInstanceOf(classes[base]);
        if (base === 'ValueError') expect(error, `${name} is ValueError`).toBeInstanceOf(ValueError);
      }
      for (const other of Object.keys(classes)) {
        if (!mro.includes(other)) expect(error, `${name} is not ${other}`).not.toBeInstanceOf(classes[other]);
      }
      if (!mro.includes('ValueError')) expect(error).not.toBeInstanceOf(ValueError);
      const copy = deserializeError(structuredClone(serializeError(error)));
      expect(Object.getPrototypeOf(copy)).toBe(Object.getPrototypeOf(error));
      for (const base of mro) if (base in classes) expect(copy).toBeInstanceOf(classes[base]);
      expect(copy instanceof ValueError).toBe(mro.includes('ValueError'));
    }
  });

  it('are not confused with JavaScript errors', () => {
    expect(new TypeError('x')).not.toBeInstanceOf(UnpackException);
    expect(new SyntaxError('x')).not.toBeInstanceOf(FormatError);
    expect(new RangeError('x')).not.toBeInstanceOf(ValueError);
  });

  it('keep the decoded value and the extra bytes of ExtraData', () => {
    const e = failure(() => unpackb(new Uint8Array([0x01, 0x02, 0x03]))) as ExtraData;
    expect(e).toBeInstanceOf(ExtraData);
    expect(e.unpacked).toBe(1);
    expect([...e.extra]).toEqual([2, 3]);
    expect(e.message).toBe('unpack(b) received extra data.');
  });
});
