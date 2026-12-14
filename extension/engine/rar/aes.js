// AES decryption in CBC mode, for RAR's encrypted file data and headers (AES-256 in RAR5,
// AES-128 in RAR 3.x and 4.x). WebCrypto can't decrypt a stream piece by piece, so this is plain
// JavaScript with the usual four lookup tables. It stands alone so it can later be swapped for a
// shared AES in ../crypto.js: only `AesCbcDecryptor` is used from outside.

const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
const TD0 = new Uint32Array(256);
const TD1 = new Uint32Array(256);
const TD2 = new Uint32Array(256);
const TD3 = new Uint32Array(256);

(() => {
  // Powers of 3 generate the multiplicative group of GF(2^8); logs turn products into sums.
  const exp = new Uint8Array(512);
  const log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0);
    x &= 0xff;
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  const mul = (a, b) => (a && b ? exp[log[a] + log[b]] : 0);
  for (let i = 0; i < 256; i++) {
    let s = i ? exp[255 - log[i]] : 0;
    let y = s;
    for (let k = 0; k < 4; k++) {
      y = ((y << 1) | (y >>> 7)) & 0xff;
      s ^= y;
    }
    s ^= 0x63;
    SBOX[i] = s;
    INV_SBOX[s] = i;
  }
  for (let i = 0; i < 256; i++) {
    const y = INV_SBOX[i];
    const w = ((mul(y, 0x0e) << 24) | (mul(y, 0x09) << 16) | (mul(y, 0x0d) << 8) | mul(y, 0x0b)) >>> 0;
    TD0[i] = w;
    TD1[i] = ((w >>> 8) | (w << 24)) >>> 0;
    TD2[i] = ((w >>> 16) | (w << 16)) >>> 0;
    TD3[i] = ((w >>> 24) | (w << 8)) >>> 0;
  }
})();

const subWord = (w) => ((SBOX[w >>> 24] << 24) | (SBOX[(w >>> 16) & 0xff] << 16) | (SBOX[(w >>> 8) & 0xff] << 8) | SBOX[w & 0xff]) >>> 0;

/** The decryption key schedule: the encryption one reversed, with InvMixColumns on the middle rounds. */
function decryptionKeys(key) {
  const nk = key.length / 4;
  if (nk !== 4 && nk !== 6 && nk !== 8) throw new Error("AES keys are 16, 24 or 32 bytes");
  const rounds = nk + 6;
  const w = new Uint32Array(4 * (rounds + 1));
  for (let i = 0; i < nk; i++) w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0;
  let rcon = 1;
  for (let i = nk; i < w.length; i++) {
    let t = w[i - 1];
    if (i % nk === 0) {
      t = subWord(((t << 8) | (t >>> 24)) >>> 0) ^ (rcon << 24);
      rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x11b : 0)) & 0xff;
    } else if (nk > 6 && i % nk === 4) t = subWord(t);
    w[i] = (w[i - nk] ^ t) >>> 0;
  }
  const dk = new Uint32Array(w.length);
  for (let r = 0; r <= rounds; r++) {
    for (let j = 0; j < 4; j++) {
      const v = w[4 * (rounds - r) + j];
      dk[4 * r + j] =
        r === 0 || r === rounds
          ? v
          : TD0[SBOX[v >>> 24]] ^ TD1[SBOX[(v >>> 16) & 0xff]] ^ TD2[SBOX[(v >>> 8) & 0xff]] ^ TD3[SBOX[v & 0xff]];
    }
  }
  return { dk, rounds };
}

/** AES-CBC decryption fed in pieces of any size; whole 16-byte blocks come out, the rest waits. */
export class AesCbcDecryptor {
  constructor(key, iv) {
    const { dk, rounds } = decryptionKeys(key);
    this.dk = dk;
    this.rounds = rounds;
    const word = (b, j) => ((b[j] << 24) | (b[j + 1] << 16) | (b[j + 2] << 8) | b[j + 3]) >>> 0;
    this.iv = new Uint32Array([word(iv, 0), word(iv, 4), word(iv, 8), word(iv, 12)]);
    this.pending = new Uint8Array(16);
    this.used = 0;
  }

  /** Decrypt whole blocks of `src` (length a multiple of 16) into `dst` at `o`. */
  blocks(src, i, n, dst, o) {
    const dk = this.dk;
    const rounds = this.rounds;
    let v0 = this.iv[0];
    let v1 = this.iv[1];
    let v2 = this.iv[2];
    let v3 = this.iv[3];
    for (const end = i + n; i < end; i += 16, o += 16) {
      const c0 = ((src[i] << 24) | (src[i + 1] << 16) | (src[i + 2] << 8) | src[i + 3]) >>> 0;
      const c1 = ((src[i + 4] << 24) | (src[i + 5] << 16) | (src[i + 6] << 8) | src[i + 7]) >>> 0;
      const c2 = ((src[i + 8] << 24) | (src[i + 9] << 16) | (src[i + 10] << 8) | src[i + 11]) >>> 0;
      const c3 = ((src[i + 12] << 24) | (src[i + 13] << 16) | (src[i + 14] << 8) | src[i + 15]) >>> 0;
      let s0 = c0 ^ dk[0];
      let s1 = c1 ^ dk[1];
      let s2 = c2 ^ dk[2];
      let s3 = c3 ^ dk[3];
      let k = 4;
      for (let r = 1; r < rounds; r++) {
        const t0 = TD0[s0 >>> 24] ^ TD1[(s3 >>> 16) & 0xff] ^ TD2[(s2 >>> 8) & 0xff] ^ TD3[s1 & 0xff] ^ dk[k];
        const t1 = TD0[s1 >>> 24] ^ TD1[(s0 >>> 16) & 0xff] ^ TD2[(s3 >>> 8) & 0xff] ^ TD3[s2 & 0xff] ^ dk[k + 1];
        const t2 = TD0[s2 >>> 24] ^ TD1[(s1 >>> 16) & 0xff] ^ TD2[(s0 >>> 8) & 0xff] ^ TD3[s3 & 0xff] ^ dk[k + 2];
        const t3 = TD0[s3 >>> 24] ^ TD1[(s2 >>> 16) & 0xff] ^ TD2[(s1 >>> 8) & 0xff] ^ TD3[s0 & 0xff] ^ dk[k + 3];
        s0 = t0;
        s1 = t1;
        s2 = t2;
        s3 = t3;
        k += 4;
      }
      const p0 = ((INV_SBOX[s0 >>> 24] << 24) | (INV_SBOX[(s3 >>> 16) & 0xff] << 16) | (INV_SBOX[(s2 >>> 8) & 0xff] << 8) | INV_SBOX[s1 & 0xff]) ^ dk[k] ^ v0;
      const p1 = ((INV_SBOX[s1 >>> 24] << 24) | (INV_SBOX[(s0 >>> 16) & 0xff] << 16) | (INV_SBOX[(s3 >>> 8) & 0xff] << 8) | INV_SBOX[s2 & 0xff]) ^ dk[k + 1] ^ v1;
      const p2 = ((INV_SBOX[s2 >>> 24] << 24) | (INV_SBOX[(s1 >>> 16) & 0xff] << 16) | (INV_SBOX[(s0 >>> 8) & 0xff] << 8) | INV_SBOX[s3 & 0xff]) ^ dk[k + 2] ^ v2;
      const p3 = ((INV_SBOX[s3 >>> 24] << 24) | (INV_SBOX[(s2 >>> 16) & 0xff] << 16) | (INV_SBOX[(s1 >>> 8) & 0xff] << 8) | INV_SBOX[s0 & 0xff]) ^ dk[k + 3] ^ v3;
      dst[o] = p0 >>> 24;
      dst[o + 1] = (p0 >>> 16) & 0xff;
      dst[o + 2] = (p0 >>> 8) & 0xff;
      dst[o + 3] = p0 & 0xff;
      dst[o + 4] = p1 >>> 24;
      dst[o + 5] = (p1 >>> 16) & 0xff;
      dst[o + 6] = (p1 >>> 8) & 0xff;
      dst[o + 7] = p1 & 0xff;
      dst[o + 8] = p2 >>> 24;
      dst[o + 9] = (p2 >>> 16) & 0xff;
      dst[o + 10] = (p2 >>> 8) & 0xff;
      dst[o + 11] = p2 & 0xff;
      dst[o + 12] = p3 >>> 24;
      dst[o + 13] = (p3 >>> 16) & 0xff;
      dst[o + 14] = (p3 >>> 8) & 0xff;
      dst[o + 15] = p3 & 0xff;
      v0 = c0;
      v1 = c1;
      v2 = c2;
      v3 = c3;
    }
    this.iv[0] = v0;
    this.iv[1] = v1;
    this.iv[2] = v2;
    this.iv[3] = v3;
  }

  /** Decrypt what can be decrypted so far; a trailing partial block is kept for the next call. */
  update(data) {
    const total = this.used + data.length;
    const out = new Uint8Array(total - (total % 16));
    let o = 0;
    let i = 0;
    if (this.used) {
      const n = Math.min(16 - this.used, data.length);
      this.pending.set(data.subarray(0, n), this.used);
      this.used += n;
      i = n;
      if (this.used < 16) return out;
      this.blocks(this.pending, 0, 16, out, 0);
      this.used = 0;
      o = 16;
    }
    const whole = (data.length - i) - ((data.length - i) % 16);
    this.blocks(data, i, whole, out, o);
    i += whole;
    if (i < data.length) {
      this.pending.set(data.subarray(i), 0);
      this.used = data.length - i;
    }
    return out;
  }
}
