// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), archive15.go.
//
// RAR 1.5 to 4.x block headers (the format WinRAR calls RAR4). Each block: HEAD_CRC (low 16 bits
// of a CRC-32), HEAD_TYPE, HEAD_FLAGS, HEAD_SIZE, and for blocks with data a 32-bit data size.
// With encrypted headers (-hp) each header after the main one comes after an 8-byte salt and is
// AES-128 encrypted, padded to 16 bytes. `readBlock15` works on a window of bytes.

import { crc32 } from "../crc32.js";
import { coded, failed } from "../errors.js";
import { AesCbcDecryptor } from "./aes.js";
import { rar3Keys } from "./keys.js";
import { HeaderEnd, ReadBuf } from "./read_buf.js";

// block types
const BLOCK_ARC = 0x73;
const BLOCK_FILE = 0x74;
const BLOCK_COMMENT = 0x75;
const BLOCK_AV = 0x76;
const BLOCK_OLD_SERVICE = 0x77;
const BLOCK_SIGN = 0x79;
const BLOCK_SERVICE = 0x7a;
const BLOCK_END = 0x7b;

// old service subtypes
const SUBTYPE_UNIX_OWNER = 0x101;

// block flags
const BLOCK_HAS_DATA = 0x8000;

// archive block flags
const ARC_VOLUME = 0x0001;
const ARC_COMMENT = 0x0002;
const ARC_LOCK = 0x0004;
const ARC_SOLID = 0x0008;
const ARC_NEW_NAMING = 0x0010;
const ARC_PROTECT = 0x0040;
const ARC_ENCRYPTED = 0x0080;
const ARC_FIRST_VOLUME = 0x0100;

// file block flags
const FILE_SPLIT_BEFORE = 0x0001;
const FILE_SPLIT_AFTER = 0x0002;
const FILE_ENCRYPTED = 0x0004;
const FILE_COMMENT = 0x0008;
const FILE_SOLID = 0x0010;
const FILE_WINDOW_MASK = 0x00e0;
const FILE_LARGE_DATA = 0x0100;
const FILE_UNICODE = 0x0200;
const FILE_SALT = 0x0400;
const FILE_VERSION = 0x0800;
const FILE_EXT_TIME = 0x1000;

// end block flags
const END_ARC_NOT_LAST = 0x0001;

const SALT_SIZE = 8;

export const HOST_OS_NAMES = ["MS-DOS", "OS/2", "Windows", "Unix", "Mac OS", "BeOS"];
const HOST_UNIX = 3;

const corrupt = (abs, why) => failed(`the RAR header at byte ${abs} is corrupt (${why})`);

/** A DOS date and time (local time) in milliseconds since 1970. */
export function parseDosTime(t) {
  const sec = (t & 0x1f) << 1;
  const min = (t >>> 5) & 0x3f;
  const hr = (t >>> 11) & 0x1f;
  const day = (t >>> 16) & 0x1f;
  const mon = (t >>> 21) & 0x0f;
  const yr = ((t >>> 25) & 0x7f) + 1980;
  return new Date(yr, mon - 1, day, hr, min, sec).getTime();
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const latin1 = new TextDecoder("latin1");

/** Bytes as UTF-8 when they are valid UTF-8, else one character per byte. */
function plainName(b) {
  try {
    return utf8.decode(b);
  } catch {
    return latin1.decode(b);
  }
}

function utf16String(w) {
  let s = "";
  for (let i = 0; i < w.length; i += 8192) s += String.fromCharCode(...w.slice(i, i + 8192));
  return s;
}

/** The RAR 3.x Unicode name: an 8-bit name, a zero, then a compact UTF-16 form of it. */
export function decodeName(buf) {
  const zero = buf.indexOf(0);
  if (zero < 0) return plainName(buf); // no Unicode part: the name is UTF-8
  const name = buf.subarray(0, zero);
  const enc = new ReadBuf(buf, zero + 1);
  if (enc.len() < 2) return ""; // invalid encoding
  const highByte = enc.byte() << 8;
  let flags = enc.byte();
  let flagBits = 8;
  const wchars = [];
  while (wchars.length < name.length && enc.len() > 0) {
    if (flagBits === 0) {
      flags = enc.byte();
      flagBits = 8;
      if (enc.len() === 0) break;
    }
    switch (flags >> 6) {
      case 0:
        wchars.push(enc.byte());
        break;
      case 1:
        wchars.push(enc.byte() | highByte);
        break;
      case 2:
        if (enc.len() < 2) break;
        wchars.push(enc.uint16());
        break;
      case 3: {
        const n = enc.byte();
        let b = name.subarray(wchars.length);
        const l = (n & 0x7f) + 2;
        if (l < b.length) b = b.subarray(0, l);
        if (n & 0x80) {
          if (enc.len() < 1) break;
          const ec = enc.byte();
          for (const c of b) wchars.push(((c + ec) & 0xff) | highByte);
        } else {
          for (const c of b) wchars.push(c);
        }
        break;
      }
    }
    flags = (flags << 2) & 0xff;
    flagBits -= 2;
  }
  return utf16String(wchars);
}

/** The optional extended times; modification time first, then creation and access. */
function readExtTimes(f, b) {
  if (b.len() < 2) return;
  const flags = b.uint16();
  const names = ["mtime", "ctime", "atime"];
  for (let i = 0; i < 3; i++) {
    let n = flags >> ((3 - i) * 4);
    if ((n & 0x8) === 0) continue;
    if (i !== 0) {
      // the modification time was already read
      if (b.len() < 4) return;
      f[names[i]] = parseDosTime(b.uint32());
    }
    if (n & 0x4) f[names[i]] += 1000;
    n &= 0x3;
    if (n === 0) continue;
    if (b.len() < n) return;
    // extra time in 100 ns steps
    let d = 0;
    for (let j = 3 - n; j < 3; j++) d += b.byte() * 2 ** (j * 8);
    f[names[i]] += d / 10000;
  }
}

/** CRC of the header after its CRC field, with the Go code's exceptions. */
function checkCRC(htype, hb, start, dataStart, end, crc) {
  const data = new ReadBuf(hb, dataStart, end);
  let crcEnd = end;
  switch (htype) {
    case BLOCK_COMMENT:
      if (data.len() < 6) return false;
      crcEnd = dataStart + 6;
      break;
    case BLOCK_OLD_SERVICE:
      if (data.len() >= 2 && data.uint16() === SUBTYPE_UNIX_OWNER) return true;
      break;
    case BLOCK_AV:
    case BLOCK_SIGN:
      return true;
  }
  return (crc32(0, hb.subarray(start + 2, crcEnd)) & 0xffff) === crc;
}

function parseFileHeader(st, flags, b, dataSize, kind) {
  const f = {
    kind,
    first: (flags & FILE_SPLIT_BEFORE) === 0,
    last: (flags & FILE_SPLIT_AFTER) === 0,
    solid: (flags & FILE_SOLID) !== 0,
    encrypted: (flags & FILE_ENCRYPTED) !== 0,
    dir: (flags & FILE_WINDOW_MASK) === FILE_WINDOW_MASK,
  };
  f.dictSize = f.dir ? 0 : 0x10000 << ((flags & FILE_WINDOW_MASK) >> 5);
  if (b.len() < 21) throw new HeaderEnd("file header too short");
  f.packedSize = dataSize;
  f.size = b.uint32();
  f.hostOS = b.byte();
  f.crc32 = b.uint32();
  f.mtime = parseDosTime(b.uint32());
  f.unpVer = b.byte(); // decoder version
  f.method = b.byte() - 0x30;
  const namesize = b.uint16();
  f.attributes = b.uint32();
  f.unknownSize = false;
  if (flags & FILE_LARGE_DATA) {
    if (b.len() < 8) throw new HeaderEnd("large file header too short");
    f.packedSize += b.uint32() * 0x100000000;
    const hi = b.uint32();
    if (hi === 0xffffffff && f.size === 0xffffffff) f.unknownSize = true;
    f.size += hi * 0x100000000;
  } else if (f.size === 0xffffffff) {
    f.unknownSize = true;
  }
  if (b.len() < namesize) throw new HeaderEnd("name longer than the header");
  const raw = b.bytes(namesize);
  f.name = flags & FILE_UNICODE ? decodeName(raw) : plainName(raw);
  // RAR 4.x uses '\' as the path separator
  f.name = f.name.replace(/\\/g, "/");

  if (flags & FILE_VERSION) {
    // a file version is stored as ';n' at the end of the name
    const i = f.name.lastIndexOf(";");
    if (i > 0 && /^\d+$/.test(f.name.slice(i + 1))) {
      f.fileVersion = Number(f.name.slice(i + 1));
      f.name = f.name.slice(0, i);
    }
  }

  let salt = null;
  if (flags & FILE_SALT) {
    if (b.len() < SALT_SIZE) throw new HeaderEnd("salt past the end of the header");
    salt = b.bytes(SALT_SIZE).slice();
  }
  if (flags & FILE_EXT_TIME) readExtTimes(f, b);
  f.encryption = f.encrypted ? (salt ? { kind: "rar3", salt } : { kind: "rar2" }) : null;
  f.isLink = f.hostOS === HOST_UNIX && (f.attributes & 0xf000) === 0xa000;
  if (f.isLink) f.linkType = 1;
  f.blake2 = null;
  return f;
}

/**
 * Read the header at `b[pos]` (absolute offset `abs`): `{need}` when the window ends first,
 * else `{block, end}` with `end` the index just past the header.
 */
export function readBlock15(st, b, pos, abs) {
  let hb = b;
  let start = pos;
  let consumed;
  let saltKey = null;
  if (st.encrypted) {
    if (st.password == null || st.password === "") throw coded("password_needed", "the RAR archive's file list is encrypted: a password is needed");
    if (b.length - pos < SALT_SIZE + 16) return { need: SALT_SIZE + 16 };
    const salt = b.subarray(pos, pos + SALT_SIZE);
    saltKey = rar3Keys(st.password, salt);
    const first = new AesCbcDecryptor(saltKey.key, saltKey.iv).update(b.subarray(pos + SALT_SIZE, pos + SALT_SIZE + 16));
    const size = first[5] | (first[6] << 8);
    // RAR 3.x keeps no password check value: a header type out of range is the first sign
    if (size < 7 || first[2] < 0x72 || first[2] > BLOCK_END) throw coded("password_wrong", `wrong password for the RAR headers (the header at byte ${abs} does not decrypt)`);
    const enc = Math.ceil(size / 16) * 16;
    if (b.length - pos < SALT_SIZE + enc) return { need: SALT_SIZE + enc };
    hb = new AesCbcDecryptor(saltKey.key, saltKey.iv).update(b.subarray(pos + SALT_SIZE, pos + SALT_SIZE + enc));
    start = 0;
    consumed = SALT_SIZE + enc;
  } else if (b.length - pos < 7) {
    return { need: 7 };
  }

  const crc = hb[start] | (hb[start + 1] << 8);
  const htype = hb[start + 2];
  const flags = hb[start + 3] | (hb[start + 4] << 8);
  let size = hb[start + 5] | (hb[start + 6] << 8);
  if (htype === BLOCK_ARC && flags & ARC_COMMENT) {
    // comment block embedded into the archive block
    if (size < 13) throw corrupt(abs, "main header too short");
    size = 13;
  } else if (size < 7) {
    throw st.encrypted ? coded("password_wrong", `wrong password for the RAR headers (the header at byte ${abs} does not decrypt)`) : corrupt(abs, "header too short");
  }
  if (!st.encrypted) {
    if (b.length - pos < size) return { need: size };
    consumed = size;
  } else if (size > hb.length) {
    throw corrupt(abs, "header size");
  }
  const end = start + size;

  try {
    let dataStart = start + 7;
    let dataSize = 0;
    if (flags & BLOCK_HAS_DATA) {
      if (size < 11) throw new HeaderEnd("header too short for its data size");
      dataSize = (hb[dataStart] | (hb[dataStart + 1] << 8) | (hb[dataStart + 2] << 16) | (hb[dataStart + 3] << 24)) >>> 0;
      dataStart += 4;
    }

    let block;
    let crcEnd = end;
    switch (htype) {
      case BLOCK_FILE:
      case BLOCK_SERVICE: {
        const r = new ReadBuf(hb, dataStart, end);
        block = parseFileHeader(st, flags, r, dataSize, htype === BLOCK_FILE ? "file" : "service");
        block.arcSolid = st.solid;
        dataSize = block.packedSize;
        // a file comment after the fields is outside the CRC
        if (flags & FILE_COMMENT) crcEnd = r.i;
        break;
      }
      case BLOCK_ARC:
        st.encrypted = (flags & ARC_ENCRYPTED) !== 0;
        st.multi = (flags & ARC_VOLUME) !== 0;
        st.solid = (flags & ARC_SOLID) !== 0;
        block = {
          kind: "main",
          volume: st.multi,
          solid: st.solid,
          locked: (flags & ARC_LOCK) !== 0,
          recovery: (flags & ARC_PROTECT) !== 0,
          headersEncrypted: st.encrypted,
          newNaming: (flags & ARC_NEW_NAMING) !== 0,
          firstVolume: (flags & ARC_FIRST_VOLUME) !== 0,
        };
        break;
      case BLOCK_END:
        block = { kind: "end", moreVolumes: (flags & END_ARC_NOT_LAST) !== 0 && st.multi };
        break;
      default:
        block = { kind: "other", type: htype };
    }
    if (!checkCRC(htype, hb, start, dataStart, crcEnd, crc)) {
      if (st.encrypted && htype !== BLOCK_ARC) throw coded("password_wrong", `wrong password for the RAR headers (the header at byte ${abs} does not decrypt)`);
      throw corrupt(abs, "header CRC mismatch");
    }
    if (htype === BLOCK_ARC && st.encrypted && (st.password == null || st.password === "")) {
      // the main header is plain; everything after it needs the password
      block.needsPassword = true;
    }
    block.headerOffset = abs;
    block.headerSize = consumed;
    block.dataOffset = abs + consumed;
    block.dataSize = dataSize;
    return { block, end: pos + consumed };
  } catch (e) {
    if (e instanceof HeaderEnd && st.encrypted && htype !== BLOCK_ARC) {
      throw coded("password_wrong", `wrong password for the RAR headers (the header at byte ${abs} does not decrypt)`);
    }
    if (e instanceof HeaderEnd) throw corrupt(abs, e.message);
    throw e;
  }
}
