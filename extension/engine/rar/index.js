// Reading RAR archives (RAR 1.5 to 4.x and RAR5/RAR7) from byte windows, for archives fetched
// with Range requests. Pure: no network, no chrome.* APIs, no DOM, no eval, no WebAssembly, so
// it runs in a page, a dedicated worker or a service worker. Large parts are ported from
// nwaples/rardecode (BSD-2-Clause, see LICENSE-rardecode in this folder).
//
// Headers
//
//   const r = await parseRarBlocks(bytes, offset, { password, volume, size, state })
//
//   `bytes` is any window of one volume, starting at absolute byte `offset`. The first call (no
//   `state`) looks for the signature in the first 1 MB (self-extracting archives) and checks the
//   format version. It returns every header fully inside the window:
//     { state, version: 4 | 5, blocks, next, needMore, need, end, moreVolumes }
//   `next` is where the next header starts (file data is hopped over, not read). With `needMore`
//   true, fetch a window starting at `next`, at least `need` bytes long, and call again with the
//   same `state`. `end` means the end-of-archive header was read (or `next` reached `size`, the
//   volume's length, when given: RAR 1.5 archives may have no end header); `moreVolumes` says
//   whether another volume follows. Use a fresh state for each volume. `password` is only used
//   for archives with encrypted headers (-hp); without it they give coded("password_needed").
//
// Entries
//
//   collectEntries(blocks) turns the blocks of all volumes (in volume order, each block carrying
//   the `volume` index given to parseRarBlocks) into entry descriptors:
//     { index, name ("/" separators, as stored: the caller sanitises), dir, size, packedSize,
//       dataOffset, volume, pieces: [{ volume, offset, size }], crc32 | null, blake2 (hex) | null,
//       mac (checksums keyed with the password), mtime (ms) | null, attributes, hostOS,
//       solid (needs the state of the file before it), arcSolid, method (0 = stored .. 5),
//       dictSize, version ("rar4" | "rar5"), unpVer (20, 26, 29, 50, 70 ...), encrypted,
//       encryption ({ kind: "rar5", kdfCount, salt, iv, check, useMac } | { kind: "rar3", salt }),
//       isLink, linkType, linkTarget, unknownSize, unsupported (a reason) | null }
//
// Decoding
//
//   const key = entry.encrypted ? await deriveRarKey(entry, password) : null;
//   const u = createRarUnpacker(entry, { solidState, key });
//   for each packed chunk (all pieces, in order): outputs = u.push(chunk, isLast)
//   then u.solidState goes to the next file of a solid archive.
//
//   Links: RAR5 keeps the target in the header (linkTarget) and its unpacker gives no output;
//   RAR 1.5-4.x stores a Unix symlink's target as the file's data.
//
//   push is synchronous and streaming; output never goes past the declared size (that is an
//   error: failed("... expands beyond the N bytes declared ...")). At the end the CRC-32 or
//   BLAKE2sp is checked. A wrong password gives coded("password_wrong"); archives without a
//   password check value only find out at that final check. Files of a solid archive must be
//   decoded in order, each one completely (discard the output of files not wanted).

import { crc32 } from "../crc32.js";
import { Coded, coded, failed } from "../errors.js";
import { AesCbcDecryptor } from "./aes.js";
import { readBlock15 } from "./archive15.js";
import { readBlock50, startHeaderEncryption } from "./archive50.js";
import { Blake2sp } from "./blake2sp.js";
import { DECODE_20, DECODE_29, DECODE_50, DECODE_70, DecodeReader } from "./decode_reader.js";
import { EOF, explain, Input, NEED_MORE, OUT_OF_DATA } from "./input.js";
import { rar3Keys, rar5KeysChecked } from "./keys.js";
import { hmacSha256 } from "./sha256.js";

/** RAR5 archives may hide behind up to this much of a self-extractor. */
export const MAX_SFX_SIZE = 0x100000;
/** Dictionaries above this are refused (RAR7 allows up to 64 GB). */
export const MAX_DICT_SIZE = 4 * 1024 * 1024 * 1024;

const SIG = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]; // "Rar!\x1a\x07"

function newState(password) {
  return { version: 0, password: password ?? null, next: 0, sfxOffset: 0, sawMain: false, blockKey: null, encrypted: false, multi: false, solid: false };
}

/** Find the signature; `{at, version, length}`, `{need}` or null. */
function findSig(bytes, startOffset) {
  for (let i = bytes.indexOf(SIG[0]); i >= 0 && startOffset + i <= MAX_SFX_SIZE; i = bytes.indexOf(SIG[0], i + 1)) {
    if (i + 8 > bytes.length) return { need: i };
    let k = 1;
    while (k < SIG.length && bytes[i + k] === SIG[k]) k++;
    if (k < SIG.length) continue;
    const ver = bytes[i + 6];
    if (ver === 0) return { at: i, version: 4, length: 7 };
    if (bytes[i + 7] !== 0) continue;
    if (ver === 1) return { at: i, version: 5, length: 8 };
    throw failed(`this is a RAR archive of an unknown format version (${ver + 1})`);
  }
  return null;
}

/** Parse the headers in `bytes` (absolute `startOffset`); see the notes at the top. */
export async function parseRarBlocks(bytes, startOffset, opts = {}) {
  const st = opts.state || newState(opts.password);
  if (opts.password != null && st.password == null) st.password = opts.password;
  const volume = opts.volume ?? 0;
  const res = { state: st, version: st.version, blocks: [], next: st.next, needMore: false, need: 0, end: false, moreVolumes: false };

  let pos;
  if (!st.version) {
    const s = findSig(bytes, startOffset);
    if (!s || s.need !== undefined) {
      if (startOffset + bytes.length > MAX_SFX_SIZE + 8 || (opts.size != null && startOffset + bytes.length >= opts.size)) {
        throw coded("not_rar", "no RAR signature found: this does not look like a RAR archive");
      }
      const keep = s ? s.need : Math.max(0, bytes.length - 7);
      res.next = st.next = startOffset + keep;
      res.needMore = true;
      res.need = 8;
      return res;
    }
    st.version = res.version = s.version;
    st.sfxOffset = startOffset + s.at;
    pos = s.at + s.length;
    st.next = startOffset + pos;
  } else {
    pos = st.next - startOffset;
    if (pos < 0 || pos > bytes.length) throw new RangeError(`the window at ${startOffset} does not hold the next RAR header at ${st.next}`);
  }

  for (;;) {
    const abs = startOffset + pos;
    if (opts.size != null && abs >= opts.size) {
      if (st.version === 5 || !st.sawMain) throw failed(`the RAR archive ends at byte ${abs} before its end header`);
      res.end = true; // RAR 1.5 to 4.x archives may stop without an end header
      break;
    }
    if (pos >= bytes.length) {
      res.needMore = true;
      res.need = 7;
      break;
    }
    const r = st.version === 5 ? await readBlock50(st, bytes, pos, abs) : readBlock15(st, bytes, pos, abs);
    if (r.need) {
      if (opts.size != null && abs + r.need > opts.size && st.version !== 5 && st.encrypted) {
        // RAR 3.x headers have no password check: a wrong one turns the size into noise
        throw coded("password_wrong", `wrong password for the RAR headers (the header at byte ${abs} does not decrypt)`);
      }
      if (opts.size != null && abs + r.need > opts.size) throw failed(`the RAR header at byte ${abs} is cut off by the end of the archive`);
      res.needMore = true;
      res.need = r.need;
      break;
    }
    const b = r.block;
    b.volume = volume;
    b.format = st.version;
    if (!st.sawMain) {
      if (b.kind === "crypt" && st.version === 5) {
        await startHeaderEncryption(st, b);
      } else if (b.kind !== "main") {
        throw failed(`the RAR archive has no main header (found a ${b.kind} header at byte ${abs})`);
      } else {
        st.sawMain = true;
        if (b.needsPassword) throw coded("password_needed", "the RAR archive's file list is encrypted: a password is needed");
      }
    }
    if (b.kind === "file" || b.kind === "service") b.arcSolid = st.solid;
    res.blocks.push(b);
    if (b.dataOffset + b.dataSize > Number.MAX_SAFE_INTEGER) throw failed(`the RAR header at byte ${abs} is corrupt (data size too large)`);
    st.next = b.dataOffset + b.dataSize;
    pos = st.next - startOffset;
    if (b.kind === "end") {
      res.end = true;
      res.moreVolumes = b.moreVolumes && st.multi;
      break;
    }
  }
  res.next = st.next;
  res.version = st.version;
  return res;
}

function unsupportedReason(e) {
  if (e.dir) return null;
  if (e.unknownSize) return "the unpacked size is not stored";
  if (e.encryption && e.encryption.unknown) return `encrypted with an unknown method (${e.encryption.unknown})`;
  if (e.encryption && e.encryption.kind === "rar2") return "encrypted with the RAR 2.x cipher";
  if (e.isLink && e.version === "rar5") return null;
  if (e.method === 0) return null;
  if (e.method > 5) return `unknown compression method ${e.method}`;
  if (e.version === "rar5") {
    if (e.unpVer < 0) return "an unknown RAR5 compression version";
  } else if (e.unpVer === 15) {
    return "RAR 1.5 compression";
  } else if (e.unpVer !== 20 && e.unpVer !== 26 && e.unpVer !== 29) {
    return `an unknown compression version (${e.unpVer})`;
  }
  if (e.dictSize > MAX_DICT_SIZE) return `a ${Math.round(e.dictSize / 2 ** 30)} GB dictionary (more than the 4 GB LinkUnzip allows)`;
  return null;
}

/** Entry descriptors from the blocks of all volumes, in order (see the notes at the top). */
export function collectEntries(blocks) {
  const entries = [];
  let open = null;
  const finish = (e, b) => {
    e.crc32 = b.crc32 ?? null;
    e.blake2 = b.blake2 ?? null;
    e.complete = true;
  };
  for (const b of blocks) {
    if (b.kind !== "file") continue;
    const piece = { volume: b.volume, offset: b.dataOffset, size: b.dataSize };
    if (!b.first) {
      if (open && open.name === b.name) {
        open.pieces.push(piece);
        open.packedSize += b.dataSize;
        if (b.last) {
          finish(open, b);
          open = null;
        }
      }
      // a continuation without its start (a set read from the middle) is left out
      continue;
    }
    if (open) open.unsupported = "it continues in a volume that was not read";
    const enc = b.encryption || null;
    const e = {
      index: entries.length,
      name: b.name,
      dir: b.dir,
      size: b.size,
      packedSize: b.dataSize,
      dataOffset: b.dataOffset,
      volume: b.volume,
      pieces: [piece],
      crc32: null,
      blake2: null,
      mac: !!(enc && enc.useMac),
      mtime: b.mtime ?? null,
      attributes: b.attributes,
      hostOS: b.hostOS,
      solid: b.solid,
      arcSolid: !!b.arcSolid,
      method: b.method,
      dictSize: b.dictSize,
      version: b.format === 5 ? "rar5" : "rar4",
      unpVer: b.unpVer,
      encrypted: !!enc,
      encryption: enc,
      isLink: b.isLink,
      linkType: b.linkType ?? null,
      linkTarget: b.linkTarget ?? null,
      unknownSize: b.unknownSize,
      complete: false,
      unsupported: null,
    };
    e.unsupported = unsupportedReason(e);
    entries.push(e);
    if (b.last) finish(e, b);
    else open = e;
  }
  if (open) open.unsupported = "it continues in a volume that was not read";
  return entries;
}

/** The AES key (and IV) for an encrypted entry; checks the password when the archive allows. */
export async function deriveRarKey(entry, password) {
  const enc = entry.encryption;
  if (!enc) return null;
  if (enc.kind === "rar5") {
    const keys = await rar5KeysChecked(password, enc, entry.name);
    return { key: keys.key, iv: enc.iv, hashKey: keys.hashKey };
  }
  if (enc.kind === "rar3") {
    if (password == null || password === "") throw coded("password_needed", `${entry.name} is encrypted: a password is needed`);
    const k = rar3Keys(password, enc.salt);
    return { key: k.key, iv: k.iv, hashKey: null };
  }
  throw failed(`${entry.name} is encrypted in a way LinkUnzip can't read`);
}

/** Input bytes a decoding step may need at most (see input.js). */
function marginFor(ver) {
  return ver === DECODE_29 ? 1 << 20 : 1 << 16;
}

function decoderVersion(entry) {
  if (entry.version === "rar5") return entry.unpVer === 70 ? DECODE_70 : DECODE_50;
  return entry.unpVer === 29 ? DECODE_29 : DECODE_20;
}

const le32 = (n) => new Uint8Array([n, n >>> 8, n >>> 16, n >>> 24]);
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** A streaming decoder for one entry (see the notes at the top). */
export function createRarUnpacker(entry, { solidState = null, key = null } = {}) {
  if (entry.unsupported) throw failed(`${entry.name} can't be extracted: ${entry.unsupported}`);
  const name = entry.name;
  const size = entry.size;
  if (entry.encrypted && !key) throw coded("password_needed", `${name} is encrypted: a password is needed`);
  const decrypt = entry.encrypted ? new AesCbcDecryptor(key.key, key.iv) : null;
  const stored = entry.method === 0 || entry.dir || (entry.isLink && entry.version === "rar5");

  let dr = null;
  let input = null;
  let written = solidState ? solidState.written : 0;
  if (!stored) {
    const ver = decoderVersion(entry);
    if (entry.solid) {
      if (!solidState || !solidState.dr) throw failed(`${name} is part of a solid stream: the files before it must be decoded first`);
      dr = solidState.dr;
    } else {
      dr = new DecodeReader();
      written = 0;
    }
    // The window only needs to reach back as far as the data written so far.
    let win = entry.dictSize;
    win = Math.min(win, entry.solid ? written + size : size);
    input = new Input(marginFor(ver));
    try {
      dr.init(input, ver, win, !entry.solid, entry.arcSolid, size, entry.packedSize);
    } catch (e) {
      throw explain(e, name);
    }
  }

  const hash = entry.blake2 ? new Blake2sp() : null;
  let crc = 0;
  let produced = 0;
  let finished = false;
  const u = { solidState: null, produced: 0 };

  const take = (b, out) => {
    if (produced + b.length > size) throw failed(`${name} expands beyond the ${size} bytes declared in its header`);
    produced += b.length;
    if (hash) hash.update(b);
    else crc = crc32(crc, b);
    out.push(b);
  };

  // RAR5 links have no data: the target is in the header (linkTarget), the size is not data's
  const isLink5 = entry.isLink && entry.version === "rar5";

  // Without a password check value (RAR 2.x to 4.x, RAR5 without one) a wrong password only
  // shows up as garbage: any decode or checksum failure then reads as a wrong password.
  const noCheckValue = entry.encrypted && !(entry.encryption.kind === "rar5" && entry.encryption.check);
  const blame = (e) =>
    noCheckValue && e instanceof Coded && e.code === "failed"
      ? coded("password_wrong", `wrong password for ${name} (or the file is corrupt: ${e.message})`)
      : e;

  const check = () => {
    if (isLink5) return;
    if (produced < size) throw failed(`${name} is corrupt: it ends after ${produced} of its ${size} bytes`);
    const mismatch = (what) =>
      noCheckValue
        ? coded("password_wrong", `wrong password for ${name} (or the file is corrupt: ${what} mismatch)`)
        : failed(`${name} is corrupt (${what} mismatch)`);
    if (hash) {
      let sum = hash.digest();
      if (entry.mac) sum = hmacSha256(key.hashKey, sum);
      if (hex(sum) !== entry.blake2) throw mismatch("BLAKE2sp");
    } else if (entry.crc32 != null) {
      let got = crc >>> 0;
      if (entry.mac) {
        const m = hmacSha256(key.hashKey, le32(got));
        for (let i = 4; i < m.length; i++) m[i & 3] ^= m[i];
        got = (m[0] | (m[1] << 8) | (m[2] << 16) | (m[3] << 24)) >>> 0;
      }
      if (got !== entry.crc32) throw mismatch("CRC-32");
    }
  };

  u.push = (chunk, final = false) => {
    try {
      return push(chunk, final);
    } catch (e) {
      finished = true;
      throw blame(e);
    }
  };

  const push = (chunk, final) => {
    if (finished) throw new Error("this RAR unpacker has already finished");
    const out = [];
    let data = decrypt ? decrypt.update(chunk) : chunk;
    if (stored) {
      // stored data: encrypted files are padded to 16 bytes, which is cut off here
      if (decrypt && produced + data.length > size) data = data.subarray(0, size - produced);
      if (data.length) take(data.slice(), out);
    } else {
      input.append(data);
      input.final = final;
      try {
        while (input.ready()) {
          const b = dr.step(input);
          if (b === null) break;
          if (b.length) take(b, out);
        }
      } catch (e) {
        // The Go reader stops at the declared size: running out of data after it is fine.
        if (!(e === OUT_OF_DATA && final && produced === size)) {
          finished = true;
          throw explain(e === EOF ? OUT_OF_DATA : e, name);
        }
      }
    }
    if (final) {
      finished = true;
      check();
      written += size;
      u.solidState = stored ? solidState : { dr, written };
    }
    u.produced = produced;
    return out;
  };
  return u;
}

export { NEED_MORE };
