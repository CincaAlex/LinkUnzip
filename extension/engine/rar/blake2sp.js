// BLAKE2s and BLAKE2sp (RFC 7693 and the BLAKE2 paper), fed piece by piece. RAR5 stores a
// BLAKE2sp hash instead of a CRC-32 when the archive was made with -htb.
//
// BLAKE2sp runs eight BLAKE2s "leaves" over 64-byte stripes dealt out in turn, then hashes the
// eight leaf results with a root BLAKE2s.

const IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);

const SIGMA = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
  7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
  2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
  13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
  10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
]);

export class Blake2s {
  /** `nodeOffset`, `nodeDepth` and friends are the tree parameters BLAKE2sp sets; plain use needs none. */
  constructor({ fanout = 1, depth = 1, nodeOffset = 0, nodeDepth = 0, innerLength = 0 } = {}) {
    this.h = new Uint32Array(IV);
    // Parameter block words 0..3: digest length 32, no key, then the tree fields.
    this.h[0] ^= 32 | (fanout << 16) | (depth << 24);
    this.h[2] ^= nodeOffset;
    this.h[3] ^= (nodeDepth << 16) | (innerLength << 24);
    this.buf = new Uint8Array(64);
    this.used = 0;
    this.t = 0; // bytes compressed so far (fits a double for any real file)
    this.lastNode = false;
    this.m = new Uint32Array(16);
    this.v = new Uint32Array(16);
  }

  compress(b, at, last) {
    const m = this.m;
    const v = this.v;
    const h = this.h;
    for (let i = 0; i < 16; i++) {
      const j = at + 4 * i;
      m[i] = b[j] | (b[j + 1] << 8) | (b[j + 2] << 16) | (b[j + 3] << 24);
    }
    for (let i = 0; i < 8; i++) {
      v[i] = h[i];
      v[i + 8] = IV[i];
    }
    v[12] ^= this.t >>> 0;
    v[13] ^= Math.floor(this.t / 0x100000000);
    if (last) {
      v[14] = ~v[14];
      if (this.lastNode) v[15] = ~v[15];
    }
    // the state in locals and G written out: several times faster than an array and calls
    let v0 = v[0];
    let v1 = v[1];
    let v2 = v[2];
    let v3 = v[3];
    let v4 = v[4];
    let v5 = v[5];
    let v6 = v[6];
    let v7 = v[7];
    let v8 = v[8];
    let v9 = v[9];
    let v10 = v[10];
    let v11 = v[11];
    let v12 = v[12];
    let v13 = v[13];
    let v14 = v[14];
    let v15 = v[15];
    for (let r = 0; r < 10; r++) {
      const s = r * 16;
      v0 = (v0 + v4 + m[SIGMA[s + 0]]) | 0;
      v12 ^= v0;
      v12 = (v12 >>> 16) | (v12 << 16);
      v8 = (v8 + v12) | 0;
      v4 ^= v8;
      v4 = (v4 >>> 12) | (v4 << 20);
      v0 = (v0 + v4 + m[SIGMA[s + 1]]) | 0;
      v12 ^= v0;
      v12 = (v12 >>> 8) | (v12 << 24);
      v8 = (v8 + v12) | 0;
      v4 ^= v8;
      v4 = (v4 >>> 7) | (v4 << 25);
      v1 = (v1 + v5 + m[SIGMA[s + 2]]) | 0;
      v13 ^= v1;
      v13 = (v13 >>> 16) | (v13 << 16);
      v9 = (v9 + v13) | 0;
      v5 ^= v9;
      v5 = (v5 >>> 12) | (v5 << 20);
      v1 = (v1 + v5 + m[SIGMA[s + 3]]) | 0;
      v13 ^= v1;
      v13 = (v13 >>> 8) | (v13 << 24);
      v9 = (v9 + v13) | 0;
      v5 ^= v9;
      v5 = (v5 >>> 7) | (v5 << 25);
      v2 = (v2 + v6 + m[SIGMA[s + 4]]) | 0;
      v14 ^= v2;
      v14 = (v14 >>> 16) | (v14 << 16);
      v10 = (v10 + v14) | 0;
      v6 ^= v10;
      v6 = (v6 >>> 12) | (v6 << 20);
      v2 = (v2 + v6 + m[SIGMA[s + 5]]) | 0;
      v14 ^= v2;
      v14 = (v14 >>> 8) | (v14 << 24);
      v10 = (v10 + v14) | 0;
      v6 ^= v10;
      v6 = (v6 >>> 7) | (v6 << 25);
      v3 = (v3 + v7 + m[SIGMA[s + 6]]) | 0;
      v15 ^= v3;
      v15 = (v15 >>> 16) | (v15 << 16);
      v11 = (v11 + v15) | 0;
      v7 ^= v11;
      v7 = (v7 >>> 12) | (v7 << 20);
      v3 = (v3 + v7 + m[SIGMA[s + 7]]) | 0;
      v15 ^= v3;
      v15 = (v15 >>> 8) | (v15 << 24);
      v11 = (v11 + v15) | 0;
      v7 ^= v11;
      v7 = (v7 >>> 7) | (v7 << 25);
      v0 = (v0 + v5 + m[SIGMA[s + 8]]) | 0;
      v15 ^= v0;
      v15 = (v15 >>> 16) | (v15 << 16);
      v10 = (v10 + v15) | 0;
      v5 ^= v10;
      v5 = (v5 >>> 12) | (v5 << 20);
      v0 = (v0 + v5 + m[SIGMA[s + 9]]) | 0;
      v15 ^= v0;
      v15 = (v15 >>> 8) | (v15 << 24);
      v10 = (v10 + v15) | 0;
      v5 ^= v10;
      v5 = (v5 >>> 7) | (v5 << 25);
      v1 = (v1 + v6 + m[SIGMA[s + 10]]) | 0;
      v12 ^= v1;
      v12 = (v12 >>> 16) | (v12 << 16);
      v11 = (v11 + v12) | 0;
      v6 ^= v11;
      v6 = (v6 >>> 12) | (v6 << 20);
      v1 = (v1 + v6 + m[SIGMA[s + 11]]) | 0;
      v12 ^= v1;
      v12 = (v12 >>> 8) | (v12 << 24);
      v11 = (v11 + v12) | 0;
      v6 ^= v11;
      v6 = (v6 >>> 7) | (v6 << 25);
      v2 = (v2 + v7 + m[SIGMA[s + 12]]) | 0;
      v13 ^= v2;
      v13 = (v13 >>> 16) | (v13 << 16);
      v8 = (v8 + v13) | 0;
      v7 ^= v8;
      v7 = (v7 >>> 12) | (v7 << 20);
      v2 = (v2 + v7 + m[SIGMA[s + 13]]) | 0;
      v13 ^= v2;
      v13 = (v13 >>> 8) | (v13 << 24);
      v8 = (v8 + v13) | 0;
      v7 ^= v8;
      v7 = (v7 >>> 7) | (v7 << 25);
      v3 = (v3 + v4 + m[SIGMA[s + 14]]) | 0;
      v14 ^= v3;
      v14 = (v14 >>> 16) | (v14 << 16);
      v9 = (v9 + v14) | 0;
      v4 ^= v9;
      v4 = (v4 >>> 12) | (v4 << 20);
      v3 = (v3 + v4 + m[SIGMA[s + 15]]) | 0;
      v14 ^= v3;
      v14 = (v14 >>> 8) | (v14 << 24);
      v9 = (v9 + v14) | 0;
      v4 ^= v9;
      v4 = (v4 >>> 7) | (v4 << 25);
    }
    v[0] = v0;
    v[1] = v1;
    v[2] = v2;
    v[3] = v3;
    v[4] = v4;
    v[5] = v5;
    v[6] = v6;
    v[7] = v7;
    v[8] = v8;
    v[9] = v9;
    v[10] = v10;
    v[11] = v11;
    v[12] = v12;
    v[13] = v13;
    v[14] = v14;
    v[15] = v15;
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  }

  update(data) {
    let i = 0;
    const n = data.length;
    while (i < n) {
      // The last block must wait: it is compressed with the final flag, so keep a full buffer.
      if (this.used === 64) {
        this.t += 64;
        this.compress(this.buf, 0, false);
        this.used = 0;
      }
      if (this.used === 0 && n - i > 64) {
        this.t += 64;
        this.compress(data, i, false);
        i += 64;
        continue;
      }
      const k = Math.min(64 - this.used, n - i);
      this.buf.set(data.subarray(i, i + k), this.used);
      this.used += k;
      i += k;
    }
    return this;
  }

  digest() {
    this.t += this.used;
    this.buf.fill(0, this.used);
    this.compress(this.buf, 0, true);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[4 * i] = this.h[i];
      out[4 * i + 1] = this.h[i] >>> 8;
      out[4 * i + 2] = this.h[i] >>> 16;
      out[4 * i + 3] = this.h[i] >>> 24;
    }
    return out;
  }
}

export class Blake2sp {
  constructor() {
    this.leaves = [];
    for (let i = 0; i < 8; i++) this.leaves.push(new Blake2s({ fanout: 8, depth: 2, nodeOffset: i, innerLength: 32 }));
    this.leaves[7].lastNode = true;
    this.pos = 0; // bytes so far; picks the leaf for the next stripe
  }

  update(data) {
    let i = 0;
    while (i < data.length) {
      const inStripe = this.pos % 64;
      const k = Math.min(64 - inStripe, data.length - i);
      this.leaves[Math.floor(this.pos / 64) % 8].update(data.subarray(i, i + k));
      this.pos += k;
      i += k;
    }
    return this;
  }

  digest() {
    const root = new Blake2s({ fanout: 8, depth: 2, nodeDepth: 1, innerLength: 32 });
    root.lastNode = true;
    for (const leaf of this.leaves) root.update(leaf.digest());
    return root.digest();
  }
}
