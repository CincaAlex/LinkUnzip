// The key and IV of a 7z AES-256 coder (method 06F10701), as 7-Zip's CPP/7zip/Crypto/7zAes.cpp
// makes them. The coder's properties hold the work factor, the salt and the IV:
//
//   byte 0   bits 0-5 NumCyclesPower, bit 7 "has salt", bit 6 "has IV"
//   byte 1   (only when bit 6 or 7 is set) high nibble salt size - 1, low nibble IV size - 1
//   then the salt, then the IV (shorter than 16 bytes: the rest is zeros)
//
// The key is SHA-256 over 2^NumCyclesPower rounds of salt + password (UTF-16LE) + an 8-byte
// little-endian round counter. 7-Zip writes 19 (524,288 rounds); it reads up to 24. The special
// value 0x3F means no hashing at all: the key is the salt and the password bytes, padded with
// zeros to 32 bytes.
//
// The rounds are written into one buffer and hashed with one WebCrypto digest (about 23 MB for a
// ten-character password at 19). A buffer that would be larger than MAX_DIGEST_BUFFER is hashed
// with the small streaming SHA-256 below instead, a block of rounds at a time.

import { failed } from "../errors.js";

const NUM_CYCLES_MAX = 24;
const NO_HASH = 0x3f;
const KEY_SIZE = 32;
const MAX_DIGEST_BUFFER = 64 << 20;
/** Keys already derived: the same password and properties come back for every folder. */
const cache = new Map();
const CACHE_SIZE = 16;

/** `{power, salt, iv}` from the coder's properties. */
export function aesProps(props) {
  const p = props || new Uint8Array(0);
  const iv = new Uint8Array(16);
  if (p.length === 0) return { power: 0, salt: new Uint8Array(0), iv };
  const b0 = p[0];
  const power = b0 & 0x3f;
  if ((b0 & 0xc0) === 0) {
    if (p.length !== 1) throw failed("bad AES properties in the 7z header");
    return { power, salt: new Uint8Array(0), iv };
  }
  if (p.length < 2) throw failed("bad AES properties in the 7z header");
  const b1 = p[1];
  const saltSize = ((b0 >> 7) & 1) + (b1 >> 4);
  const ivSize = ((b0 >> 6) & 1) + (b1 & 0x0f);
  if (p.length !== 2 + saltSize + ivSize) throw failed("bad AES properties in the 7z header");
  const salt = p.slice(2, 2 + saltSize);
  iv.set(p.subarray(2 + saltSize, 2 + saltSize + ivSize));
  if (power > NUM_CYCLES_MAX && power !== NO_HASH) throw failed(`this archive's AES key needs 2^${power} rounds, more than 7-Zip itself allows`);
  return { power, salt, iv };
}

/** The password as 7-Zip hashes it: UTF-16LE, no terminator. */
export function passwordBytes(password) {
  const out = new Uint8Array(password.length * 2);
  for (let i = 0; i < password.length; i++) {
    const c = password.charCodeAt(i);
    out[2 * i] = c & 0xff;
    out[2 * i + 1] = c >>> 8;
  }
  return out;
}

const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The 32-byte AES key for `password` and the coder's `props`, plus its 16-byte IV. */
export async function sevenZipKey(props, password) {
  const { power, salt, iv } = aesProps(props);
  const name = `${power}:${hexOf(salt)}:${password}`;
  let key = cache.get(name);
  if (!key) {
    key = await deriveKey(power, salt, passwordBytes(password));
    if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value);
    cache.set(name, key);
  }
  return { key, iv };
}

async function deriveKey(power, salt, pw) {
  if (power === NO_HASH) {
    const key = new Uint8Array(KEY_SIZE);
    const both = new Uint8Array(salt.length + pw.length);
    both.set(salt);
    both.set(pw, salt.length);
    key.set(both.subarray(0, KEY_SIZE));
    return key;
  }
  const unit = salt.length + pw.length + 8;
  const rounds = 2 ** power;
  if (unit * rounds <= MAX_DIGEST_BUFFER) {
    const buf = new Uint8Array(unit * rounds);
    fillRounds(buf, unit, salt, pw, 0, rounds);
    return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  }
  // Too big for one buffer: the same bytes, a block of rounds at a time.
  const per = Math.max(1, Math.floor((4 << 20) / unit));
  const buf = new Uint8Array(unit * per);
  const sha = new Sha256();
  for (let r = 0; r < rounds; r += per) {
    const n = Math.min(per, rounds - r);
    fillRounds(buf, unit, salt, pw, r, n);
    sha.update(buf.subarray(0, unit * n));
  }
  return sha.digest();
}

/** Rounds `first`..`first + n - 1`, each salt + password + counter, into `buf`. */
function fillRounds(buf, unit, salt, pw, first, n) {
  for (let i = 0; i < n; i++) {
    const at = i * unit;
    buf.set(salt, at);
    buf.set(pw, at + salt.length);
    let c = first + i;
    for (let k = 0; k < 8; k++) {
      buf[at + unit - 8 + k] = c % 256;
      c = Math.floor(c / 256);
    }
  }
}

// ------------------------------------------------------------------------------------------
// Streaming SHA-256 (FIPS 180-4), only for work factors whose rounds don't fit one buffer
// ------------------------------------------------------------------------------------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256 {
  constructor() {
    this.h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    this.w = new Uint32Array(64);
    this.block = new Uint8Array(64);
    this.used = 0;
    this.length = 0;
  }

  update(data) {
    let i = 0;
    this.length += data.length;
    if (this.used) {
      const n = Math.min(64 - this.used, data.length);
      this.block.set(data.subarray(0, n), this.used);
      this.used += n;
      i = n;
      if (this.used < 64) return;
      this.compress(this.block, 0);
      this.used = 0;
    }
    for (; i + 64 <= data.length; i += 64) this.compress(data, i);
    if (i < data.length) {
      this.block.set(data.subarray(i));
      this.used = data.length - i;
    }
  }

  digest() {
    const bits = this.length * 8;
    const pad = new Uint8Array((this.used < 56 ? 56 : 120) - this.used + 8);
    pad[0] = 0x80;
    const end = pad.length - 8;
    for (let k = 0; k < 8; k++) pad[end + 7 - k] = Math.floor(bits / 2 ** (8 * k)) & 0xff;
    this.update(pad);
    const out = new Uint8Array(32);
    for (let k = 0; k < 8; k++) {
      out[4 * k] = this.h[k] >>> 24;
      out[4 * k + 1] = this.h[k] >>> 16;
      out[4 * k + 2] = this.h[k] >>> 8;
      out[4 * k + 3] = this.h[k];
    }
    return out;
  }

  compress(b, at) {
    const w = this.w;
    for (let t = 0; t < 16; t++) w[t] = (b[at + 4 * t] << 24) | (b[at + 4 * t + 1] << 16) | (b[at + 4 * t + 2] << 8) | b[at + 4 * t + 3];
    for (let t = 16; t < 64; t++) {
      const x = w[t - 15];
      const y = w[t - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    const h = this.h;
    let [a, bb, c, d, e, f, g, hh] = h;
    for (let t = 0; t < 64; t++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[t] + w[t]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & bb) ^ (a & c) ^ (bb & c);
      const t2 = (S0 + maj) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = bb;
      bb = a;
      a = (t1 + t2) | 0;
    }
    h[0] += a;
    h[1] += bb;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
}
