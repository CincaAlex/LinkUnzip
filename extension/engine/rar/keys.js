// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), the key
// parts of archive50.go (calcKeys50, getKeys) and archive15.go (calcAes30Params).
//
// Turning a password into AES keys. RAR5: PBKDF2-HMAC-SHA256 with 2^n rounds gives the AES-256
// key; 16 and 32 rounds more give the key for keyed checksums and the password check value.
// WebCrypto does the rounds (it exists in pages and in both kinds of worker), so this is async.
// RAR 3.x/4.x: 2^18 rounds of SHA-1 over password (UTF-16LE), salt and a counter.

import { Sha1 } from "../crypto.js";
import { coded, failed } from "../errors.js";
import { sha256 } from "./sha256.js";

const MAX_PBKDF2_SALT = 64;
const PW_CHECK_SIZE = 8;
const MAX_KDF_COUNT = 24;
const HASH_ROUNDS = 0x40000;
const CACHE_SIZE = 8;

const cache = [];

function cached(id, make) {
  const hit = cache.find((c) => c.id === id);
  if (hit) return hit.value;
  const value = make();
  cache.unshift({ id, value });
  if (cache.length > CACHE_SIZE) cache.pop();
  return value;
}

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function pbkdf2(baseKey, salt, iterations) {
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, baseKey, 256);
  return new Uint8Array(bits);
}

/**
 * RAR5 keys for `password`, `salt` (16 bytes) and the stored log2 round count:
 * `{key, hashKey, check}`; `check` is the 12-byte form stored in archives (8 bytes, then 4 of
 * its SHA-256). Results are cached, since every file of an archive usually shares one salt.
 */
export function rar5Keys(password, salt, kdfCount) {
  if (kdfCount > MAX_KDF_COUNT) throw failed(`the RAR encryption record asks for 2^${kdfCount} key rounds (at most 2^${MAX_KDF_COUNT} are allowed)`);
  if (salt.length > MAX_PBKDF2_SALT) salt = salt.subarray(0, MAX_PBKDF2_SALT);
  const id = `5|${kdfCount}|${hex(salt)}|${password}`;
  return cached(id, async () => {
    const pass = new TextEncoder().encode(password);
    const base = await crypto.subtle.importKey("raw", pass, "PBKDF2", false, ["deriveBits"]);
    const n = 2 ** kdfCount;
    const [key, hashKey, v] = await Promise.all([pbkdf2(base, salt, n), pbkdf2(base, salt, n + 16), pbkdf2(base, salt, n + 32)]);
    const check = new Uint8Array(12);
    for (let i = 0; i < v.length; i++) check[i & (PW_CHECK_SIZE - 1)] ^= v[i];
    check.set(sha256(check.subarray(0, PW_CHECK_SIZE)).subarray(0, 4), PW_CHECK_SIZE);
    return { key, hashKey, check };
  });
}

/** True when the stored 12-byte check value matches. */
export function checkMatches(keys, stored) {
  for (let i = 0; i < 12; i++) if (keys.check[i] !== stored[i]) return false;
  return true;
}

/** RAR5 keys, refusing a password whose check value doesn't match the archive's. */
export async function rar5KeysChecked(password, enc, what) {
  if (password == null || password === "") throw coded("password_needed", `${what} is encrypted: a password is needed`);
  const keys = await rar5Keys(password, enc.salt, enc.kdfCount);
  if (enc.check && !checkMatches(keys, enc.check)) throw coded("password_wrong", `wrong password for ${what}`);
  return keys;
}

/** RAR 3.x/4.x AES-128 key and IV for `password` and an 8-byte salt (synchronous, about 0.1 s). */
export function rar3Keys(password, salt) {
  const id = `3|${hex(salt)}|${password}`;
  return cached(id, () => {
    const units = [];
    for (const ch of password) {
      const cp = ch.codePointAt(0);
      if (cp > 0xffff) {
        const v = cp - 0x10000;
        units.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
      } else units.push(cp);
    }
    const p = new Uint8Array(units.length * 2 + salt.length + 3);
    units.forEach((u, i) => {
      p[2 * i] = u & 0xff;
      p[2 * i + 1] = u >> 8;
    });
    p.set(salt, units.length * 2);
    const c = p.length - 3;
    const hash = new Sha1();
    const iv = new Uint8Array(16);
    for (let i = 0; i < HASH_ROUNDS; i++) {
      p[c] = i;
      p[c + 1] = i >> 8;
      p[c + 2] = i >> 16;
      hash.update(p);
      if (i % (HASH_ROUNDS / 16) === 0) iv[i / (HASH_ROUNDS / 16)] = peek(hash)[4 * 4 + 3];
    }
    const s = hash.digest();
    const key = new Uint8Array(16);
    for (let k = 0; k < 16; k += 4) {
      key[k] = s[k + 3];
      key[k + 1] = s[k + 2];
      key[k + 2] = s[k + 1];
      key[k + 3] = s[k];
    }
    return { key, iv };
  });
}

/** The digest so far, leaving `hash` able to go on (Sha1.digest pads in place). */
function peek(hash) {
  const copy = new Sha1();
  copy.h.set(hash.h);
  copy.block.set(hash.block);
  copy.used = hash.used;
  copy.length = hash.length;
  return copy.digest();
}
