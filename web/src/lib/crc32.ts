// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

let table: Uint32Array | undefined;

function crcTable(): Uint32Array {
  if (table) return table;
  // Slicing-by-4 tables.
  const t = new Uint32Array(1024);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    t[i] = c;
  }
  for (let i = 256; i < 1024; i++) t[i] = (t[i - 256] >>> 8) ^ t[t[i - 256] & 255];
  return (table = t);
}

/** zlib.crc32(data, value). */
export function crc32(data: Uint8Array, value = 0): number {
  const t = crcTable();
  let c = ~value;
  let i = 0;
  const end = data.length - 3;
  for (; i < end; i += 4) {
    c ^= data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    c = t[768 + (c & 255)] ^ t[512 + ((c >>> 8) & 255)] ^ t[256 + ((c >>> 16) & 255)] ^ t[c >>> 24];
  }
  for (; i < data.length; i++) c = t[(c ^ data[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
