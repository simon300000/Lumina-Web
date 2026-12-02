// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SHA-256 (FIPS 180-4), like `hashlib.sha256`. Web Crypto cannot hash data in steps, and is asynchronous, so it
 * is not suitable for large files or for proof of work.
 */
const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const INITIAL = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const W = new Int32Array(64);

function compress(state: Int32Array, data: Uint8Array, offset: number): void {
  for (let i = 0, p = offset; i < 16; i++, p += 4) {
    W[i] = (data[p] << 24) | (data[p + 1] << 16) | (data[p + 2] << 8) | data[p + 3];
  }
  for (let i = 16; i < 64; i++) {
    const x = W[i - 15];
    const y = W[i - 2];
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
  }
  let a = state[0], b = state[1], c = state[2], d = state[3];
  let e = state[4], f = state[5], g = state[6], h = state[7];
  for (let i = 0; i < 64; i++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0;
    d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  state[0] += a; state[1] += b; state[2] += c; state[3] += d;
  state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}

export class Sha256 {
  private readonly state = INITIAL.slice();
  private readonly block = new Uint8Array(64);
  private used = 0;
  private length = 0;
  /** Reused by `leadingZeroBits`. */
  private readonly scratch = new Int32Array(8);
  private readonly tail = new Uint8Array(128);

  update(data: Uint8Array): this {
    this.length += data.length;
    let offset = 0;
    if (this.used > 0) {
      const take = Math.min(64 - this.used, data.length);
      this.block.set(data.subarray(0, take), this.used);
      this.used += take;
      offset = take;
      if (this.used < 64) return this;
      compress(this.state, this.block, 0);
      this.used = 0;
    }
    for (; offset + 64 <= data.length; offset += 64) compress(this.state, data, offset);
    this.block.set(data.subarray(offset));
    this.used = data.length - offset;
    return this;
  }

  /** The state after adding `suffix` (at most 55 bytes) and the padding. This object does not change. */
  private finish(suffix: Uint8Array, suffixLength: number): Int32Array {
    const { scratch, tail } = this;
    scratch.set(this.state);
    tail.set(this.used === 0 ? EMPTY : this.block.subarray(0, this.used));
    for (let i = 0; i < suffixLength; i++) tail[this.used + i] = suffix[i];
    const end = this.used + suffixLength;
    const size = end + 9 <= 64 ? 64 : 128;
    tail[end] = 0x80;
    tail.fill(0, end + 1, size);
    const total = this.length + suffixLength;
    const view = new DataView(tail.buffer);
    view.setUint32(size - 8, Math.floor(total / 0x20000000));
    view.setUint32(size - 4, (total * 8) >>> 0);
    compress(scratch, tail, 0);
    if (size === 128) compress(scratch, tail, 64);
    return scratch;
  }

  /** The number of leading zero bits of the digest of this data followed by `suffix`. */
  leadingZeroBits(suffix: Uint8Array, suffixLength: number): number {
    const state = this.finish(suffix, suffixLength);
    let count = 0;
    for (let i = 0; i < 8; i++) {
      count += Math.clz32(state[i]);
      if (state[i] !== 0) break;
    }
    return count;
  }

  hexdigest(): string {
    return [...this.finish(EMPTY, 0)].map((word) => (word >>> 0).toString(16).padStart(8, "0")).join("");
  }
}

const EMPTY = new Uint8Array(0);

export function sha256Hex(text: string): string {
  return new Sha256().update(new TextEncoder().encode(text)).hexdigest();
}
