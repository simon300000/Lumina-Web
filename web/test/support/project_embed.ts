// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { crc32, inflateRawSync } from "node:zlib";

const b64 = (data: Uint8Array): string => Buffer.from(data).toString("base64");
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`invalid ZIP: ${what}`);
}

/**
 * `describe` of tools/oracle/gen_project_embed.py: every header field of a ZIP. It does not use the
 * ZIP code of the port, and node's zlib checks the compressed data.
 */
export function describeZip(payload: Uint8Array): any {
  const buffer = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const eocd = buffer.lastIndexOf("PK\x05\x06", undefined, "latin1");
  check(buffer.readUInt32LE(eocd + 4) === 0 && buffer.readUInt16LE(eocd + 8) === buffer.readUInt16LE(eocd + 10), "end");
  const result: any = {
    count: buffer.readUInt16LE(eocd + 8),
    comment: b64(buffer.subarray(eocd + 22)),
    zip64: eocd >= 20 && buffer.readUInt32LE(eocd - 20) === 0x07064b50,
    entries: [],
  };
  check(buffer.readUInt16LE(eocd + 20) === buffer.length - eocd - 22, "comment size");
  let size = buffer.readUInt32LE(eocd + 12);
  let offset = buffer.readUInt32LE(eocd + 16);
  let end = eocd;
  if (result.zip64) {
    end = eocd - 76;
    check(buffer.readUInt32LE(end) === 0x06064b50, "ZIP64 end");
    check(buffer.readUInt32LE(eocd - 16) === 0 && Number(buffer.readBigUInt64LE(eocd - 12)) === end, "ZIP64 locator");
    check(buffer.readUInt32LE(eocd - 4) === 1, "disks");
    const big = (at: number): number => Number(buffer.readBigUInt64LE(end + at));
    result.zip64_record = [
      big(4), buffer.readUInt16LE(end + 12), buffer.readUInt16LE(end + 14), buffer.readUInt32LE(end + 16),
      buffer.readUInt32LE(end + 20), big(24), big(32),
    ];
    size = big(40);
    offset = big(48);
  }
  check(offset + size === end, "directory position");
  let position = offset;
  let expectedOffset = 0;
  while (position < end) {
    check(buffer.readUInt32LE(position) === 0x02014b50, "central signature");
    const u8 = (at: number): number => buffer.readUInt8(position + at);
    const u16 = (at: number): number => buffer.readUInt16LE(position + at);
    const u32 = (at: number): number => buffer.readUInt32LE(position + at);
    const nameEnd = position + 46 + u16(28);
    const extraEnd = nameEnd + u16(30);
    const next = extraEnd + u16(32);
    const name = buffer.subarray(position + 46, nameEnd);
    const local = u32(42);
    check(local === expectedOffset && buffer.readUInt32LE(local) === 0x04034b50, "local header position");
    const localNameEnd = local + 30 + buffer.readUInt16LE(local + 26);
    const start = localNameEnd + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + u32(20));
    check(raw.length === u32(20), "compressed size");
    expectedOffset = start + raw.length;
    const data = u16(10) === 0 ? raw : inflateRawSync(raw);
    check(data.length === u32(24) && crc32(data) === u32(16), "content");
    let localExtra: Uint8Array = buffer.subarray(localNameEnd, start);
    const localSizes = [buffer.readUInt32LE(local + 18), buffer.readUInt32LE(local + 22)];
    const localFields = [
      buffer.readUInt8(local + 4), buffer.readUInt8(local + 5), buffer.readUInt16LE(local + 6),
      buffer.readUInt16LE(local + 8), buffer.readUInt16LE(local + 10), buffer.readUInt16LE(local + 12),
      buffer.readUInt32LE(local + 14),
    ];
    if (localSizes[0] === 0xffffffff) {
      check(Number(buffer.readBigUInt64LE(start - 16)) === data.length, "ZIP64 size");
      check(Number(buffer.readBigUInt64LE(start - 8)) === raw.length, "ZIP64 compressed size");
      localExtra = Buffer.concat([localExtra.subarray(0, -16), Buffer.from("sizes")]);
      localFields.push(...localSizes);
    } else check(localSizes[0] === raw.length && localSizes[1] === data.length, "local sizes");
    localFields.push(localNameEnd - local - 30, start - localNameEnd);
    const entry: any = {
      name: b64(name),
      local_name: b64(buffer.subarray(local + 30, localNameEnd)),
      extra: b64(buffer.subarray(nameEnd, extraEnd)),
      local_extra: b64(localExtra),
      comment: b64(buffer.subarray(extraEnd, next)),
      central: [
        u8(4), u8(5), u8(6), u8(7), u16(8), u16(10), u16(12), u16(14), u32(16),
        u32(24), u16(28), u16(30), u16(32), u16(34), u16(36), u32(38),
      ],
      local: localFields,
      sha256: sha256(data),
    };
    if (name.toString("latin1").toLowerCase().endsWith(".3mf") && data.subarray(0, 2).toString("latin1") === "PK") {
      entry.package = describeZip(data);
      delete entry.sha256;
      // The CRC and size of a nested package depend on its deflated bytes.
      entry.central.splice(8, 2);
      entry.local.splice(6, 1);
    }
    result.entries.push(entry);
    position = next;
  }
  return result;
}

/** `neroued_3mf.has_l2_signature`, which looks for these bytes anywhere. */
export function hasL2Signature(data: Uint8Array): boolean {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).includes("3N\x08\x00neroued\x00", 0, "latin1");
}

/** A ZIP with empty stored entries, as Python's `zipfile` writes it. */
export function emptyEntriesZip(count: number): Uint8Array<ArrayBuffer> {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (let index = 0; index < count; index += 1) {
    const name = Buffer.from(index.toString(16));
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE((23 << 11) | (58 << 5) | 29, 6); // 23:58:58
    common.writeUInt16LE((40 << 9) | (2 << 5) | 29, 8); // 2020-02-29
    common.writeUInt16LE(name.length, 22);
    local.push(Buffer.from("PK\x03\x04", "latin1"), common, name);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(1, 6);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), common, tail, name);
    offset += 30 + name.length;
    directorySize += 46 + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, ...central, end]));
}

/** A Blob that records the largest part that is read at once. */
export class TrackedBlob extends Blob {
  largest = 0;

  override slice(start = 0, end = this.size, type?: string): Blob {
    this.largest = Math.max(this.largest, Math.min(end, this.size) - start);
    return super.slice(start, end, type);
  }

  override arrayBuffer(): Promise<ArrayBuffer> {
    this.largest = Math.max(this.largest, this.size);
    return super.arrayBuffer();
  }
}
