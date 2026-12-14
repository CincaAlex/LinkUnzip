// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), archive50.go,
// with the BLAKE2sp hash record, the locator record and the service headers added from the RAR5
// technical note (https://www.rarlab.com/technote.htm).
//
// RAR5 block headers. Each one is: CRC-32 (4 bytes), header size (vint), then type, flags,
// optional extra area size and data size, the type's own fields and the extra records. With -hp
// every header is AES-256 encrypted: a 16-byte IV, then the header padded to 16 bytes.
// `readBlock50` works on a window of bytes and says when it needs more.

import { crc32 } from "../crc32.js";
import { coded, failed } from "../errors.js";
import { AesCbcDecryptor } from "./aes.js";
import { rar5KeysChecked } from "./keys.js";
import { HeaderEnd, ReadBuf, vintAt } from "./read_buf.js";

// block types
const BLOCK5_ARC = 1;
const BLOCK5_FILE = 2;
const BLOCK5_SERVICE = 3;
const BLOCK5_ENCRYPT = 4;
const BLOCK5_END = 5;

// block flags
const BLOCK5_HAS_EXTRA = 0x0001;
const BLOCK5_HAS_DATA = 0x0002;
const BLOCK5_DATA_NOT_FIRST = 0x0008;
const BLOCK5_DATA_NOT_LAST = 0x0010;

// end block flags
const END_ARC5_NOT_LAST = 0x0001;

// archive encryption block flags
const ENC5_CHECK_PRESENT = 0x0001;

// main archive block flags
const ARC5_MULTI_VOL = 0x0001;
const ARC5_VOL_NUM = 0x0002;
const ARC5_SOLID = 0x0004;
const ARC5_RECOVERY = 0x0008;
const ARC5_LOCKED = 0x0010;

// main archive extra records
const ARC5_EXTRA_LOCATOR = 1;
const LOCATOR_QUICK_OPEN = 0x0001;
const LOCATOR_RECOVERY = 0x0002;

// file block flags
const FILE5_IS_DIR = 0x0001;
const FILE5_HAS_UNIX_MTIME = 0x0002;
const FILE5_HAS_CRC32 = 0x0004;
const FILE5_UNP_SIZE_UNKNOWN = 0x0008;

// file compression flags
const FILE5_COMP_ALGORITHM = 0x3f;
const FILE5_COMP_SOLID = 0x40;
const FILE5_COMP_V5_COMPAT = 0x100000;

// file header extra types
const FILE5_EXTRA_CRYPT = 1;
const FILE5_EXTRA_HASH = 2;
const FILE5_EXTRA_TIME = 3;
const FILE5_EXTRA_VERSION = 4;
const FILE5_EXTRA_REDIRECT = 5;
const FILE5_EXTRA_OWNER = 6;

// file encryption record flags
const FILE5_EXTRA_CRYPT_CHECK_PRESENT = 0x0001;
const FILE5_EXTRA_CRYPT_USE_MAC = 0x0002;

// precision time flags
const TIME_IS_UNIX = 0x01;
const TIME_HAS_MTIME = 0x02;
const TIME_HAS_CTIME = 0x04;
const TIME_HAS_ATIME = 0x08;
const TIME_HAS_UNIX_NS = 0x10;

const REDIR_DIR = 0x1;

const MAX_PATH_SIZE = 0x10000;
/** The largest header the technical note allows. */
const MAX_HEADER_SIZE = 0x200000;

export const HOST_OS_NAMES = ["Windows", "Unix"];
export const LINK_TYPES = { 1: "unix symlink", 2: "windows symlink", 3: "windows junction", 4: "hard link", 5: "file copy" };

const utf8 = new TextDecoder("utf-8");

/** Milliseconds since 1970 from a Windows FILETIME (100 ns steps since 1601), given as a double. */
const winFiletime = (t) => (t - 116444736000000000) / 10000;

function parseCrypt(b) {
  const ver = b.uvarint();
  if (ver !== 0) return { unknown: `encryption version ${ver}` };
  const flags = b.uvarint();
  const kdfCount = b.byte();
  const salt = b.bytes(16).slice();
  const iv = b.bytes(16).slice();
  const check = flags & FILE5_EXTRA_CRYPT_CHECK_PRESENT ? b.bytes(12).slice() : null;
  return { kind: "rar5", kdfCount, salt, iv, check, useMac: (flags & FILE5_EXTRA_CRYPT_USE_MAC) !== 0 };
}

function parseTimes(b, f) {
  const flags = b.uvarint();
  const unix = (flags & TIME_IS_UNIX) !== 0;
  const read = () => (unix ? b.uint32() * 1000 : winFiletime(b.uint64()));
  const names = [];
  if (flags & TIME_HAS_MTIME) names.push("mtime");
  if (flags & TIME_HAS_CTIME) names.push("ctime");
  if (flags & TIME_HAS_ATIME) names.push("atime");
  for (const n of names) f[n] = read();
  if (unix && flags & TIME_HAS_UNIX_NS) {
    for (const n of names) {
      const ns = b.uint32() & 0x3fffffff;
      if (ns >= 1e9) throw new HeaderEnd("bad nanoseconds in a time record");
      f[n] += ns / 1e6;
    }
  }
}

function parseRedirect(b, f) {
  f.linkType = b.uvarint();
  const flags = b.uvarint();
  f.linkTargetIsDir = (flags & REDIR_DIR) !== 0;
  const nameLen = b.uvarint();
  f.linkTarget = nameLen > 0 && nameLen < MAX_PATH_SIZE ? utf8.decode(b.bytes(Math.min(nameLen, b.len()))) : "";
}

function parseOwner(b, f) {
  const flags = b.uvarint();
  const owner = {};
  if (flags & 0x01) owner.user = utf8.decode(b.bytes(Math.min(b.uvarint(), 255, b.len())));
  if (flags & 0x02) owner.group = utf8.decode(b.bytes(Math.min(b.uvarint(), 255, b.len())));
  if (flags & 0x04) owner.uid = b.uvarint();
  if (flags & 0x08) owner.gid = b.uvarint();
  f.owner = owner;
}

/** A file or service header's own fields and extra records. */
function parseFileHeader(h, kind) {
  const b = h.data;
  const f = {
    kind,
    first: (h.flags & BLOCK5_DATA_NOT_FIRST) === 0,
    last: (h.flags & BLOCK5_DATA_NOT_LAST) === 0,
  };
  const flags = b.uvarint(); // file flags
  f.dir = (flags & FILE5_IS_DIR) !== 0;
  f.unknownSize = (flags & FILE5_UNP_SIZE_UNKNOWN) !== 0;
  f.size = b.uvarint();
  f.attributes = b.uvarint();
  f.mtime = flags & FILE5_HAS_UNIX_MTIME ? b.uint32() * 1000 : null;
  f.crc32 = flags & FILE5_HAS_CRC32 ? b.uint32() : null;

  const comp = b.uvarint(); // compression flags
  f.solid = (comp & FILE5_COMP_SOLID) !== 0;
  f.method = Math.floor(comp / 128) & 7; // compression method (0 is stored)
  const algo = comp & FILE5_COMP_ALGORITHM;
  const dictBits = Math.floor(comp / 1024) & 0x1f;
  const fract = Math.floor(comp / 32768) & 0x1f;
  f.dictSize = 0x20000 * 2 ** dictBits;
  if (algo === 0) {
    f.unpVer = 50;
  } else if (algo === 1) {
    f.unpVer = comp & FILE5_COMP_V5_COMPAT ? 50 : 70;
    f.dictSize += (f.dictSize / 32) * fract;
  } else {
    f.unpVer = -1; // unknown
  }
  f.hostOS = b.uvarint();
  const nlen = b.uvarint();
  f.name = utf8.decode(b.bytes(nlen));
  f.encryption = null;
  f.blake2 = null;
  f.isLink = false;

  for (const e of h.extra) {
    switch (e.ftype) {
      case FILE5_EXTRA_CRYPT:
        f.encryption = parseCrypt(e.data);
        break;
      case FILE5_EXTRA_HASH: {
        const type = e.data.uvarint();
        if (type === 0) f.blake2 = Array.from(e.data.bytes(32), (x) => x.toString(16).padStart(2, "0")).join("");
        break;
      }
      case FILE5_EXTRA_TIME:
        parseTimes(e.data, f);
        break;
      case FILE5_EXTRA_VERSION:
        e.data.uvarint(); // ignore flags field
        f.fileVersion = e.data.uvarint();
        break;
      case FILE5_EXTRA_REDIRECT:
        parseRedirect(e.data, f);
        f.isLink = true;
        break;
      case FILE5_EXTRA_OWNER:
        parseOwner(e.data, f);
        break;
    }
  }
  return f;
}

function parseCryptHeader(b) {
  const ver = b.uvarint();
  if (ver !== 0) throw failed(`the RAR archive uses an unknown header encryption (version ${ver})`);
  const flags = b.uvarint();
  const kdfCount = b.byte();
  const salt = b.bytes(16).slice();
  const check = flags & ENC5_CHECK_PRESENT ? b.bytes(12).slice() : null;
  return { kdfCount, salt, check };
}

function parseMainHeader(h, st) {
  const flags = h.data.uvarint();
  st.multi = (flags & ARC5_MULTI_VOL) !== 0;
  st.solid = (flags & ARC5_SOLID) !== 0;
  const m = {
    kind: "main",
    volume: st.multi,
    solid: st.solid,
    recovery: (flags & ARC5_RECOVERY) !== 0,
    locked: (flags & ARC5_LOCKED) !== 0,
    volumeNumber: flags & ARC5_VOL_NUM ? h.data.uvarint() : 0,
    quickOpenOffset: null,
    recoveryOffset: null,
  };
  for (const e of h.extra) {
    if (e.ftype !== ARC5_EXTRA_LOCATOR) continue;
    const lf = e.data.uvarint();
    // both are distances from the start of this header
    if (lf & LOCATOR_QUICK_OPEN) {
      const v = e.data.uvarint();
      if (v) m.quickOpenOffset = h.offset + v;
    }
    if (lf & LOCATOR_RECOVERY) {
      const v = e.data.uvarint();
      if (v) m.recoveryOffset = h.offset + v;
    }
  }
  return m;
}

/**
 * Read the header at `b[pos]` (absolute offset `abs`). Returns `{need}` (bytes wanted from `pos`)
 * when the window ends first, else `{block, end}` with `end` the index just past the header.
 */
export async function readBlock50(st, b, pos, abs) {
  let hb; // the plain header bytes, starting with the CRC
  let start = 0;
  let consumed; // bytes of the window the header takes, IV and padding included
  if (st.blockKey) {
    if (b.length - pos < 32) return { need: 32 };
    const iv = b.subarray(pos, pos + 16);
    const first = new AesCbcDecryptor(st.blockKey, iv).update(b.subarray(pos + 16, pos + 32));
    const sz = vintAt(first, 4);
    if (!sz || sz.size > 3) throw corrupt(abs, "bad header size");
    const total = 4 + sz.size + sz.value;
    if (sz.value > MAX_HEADER_SIZE) throw corrupt(abs, "bad header size");
    const enc = Math.ceil(total / 16) * 16;
    if (b.length - pos < 16 + enc) return { need: 16 + enc };
    hb = new AesCbcDecryptor(st.blockKey, iv).update(b.subarray(pos + 16, pos + 16 + enc)).subarray(0, total);
    consumed = 16 + enc;
  } else {
    if (b.length - pos < 5) return { need: 7 };
    const sz = vintAt(b, pos + 4);
    if (!sz) return { need: 4 + 10 };
    if (sz.size > 10 || sz.value < 0) throw corrupt(abs, "a number in the header is longer than 10 bytes");
    if (sz.value > MAX_HEADER_SIZE || sz.value < 2) throw corrupt(abs, "bad header size");
    const total = 4 + sz.size + sz.value;
    if (b.length - pos < total) return { need: total };
    hb = b;
    start = pos;
    consumed = total;
  }

  const sizeLen = vintAt(hb, start + 4).size;
  const total = 4 + sizeLen + vintAt(hb, start + 4).value;
  const crc = (hb[start] | (hb[start + 1] << 8) | (hb[start + 2] << 16) | (hb[start + 3] << 24)) >>> 0;
  if (crc32(0, hb.subarray(start + 4, start + total)) !== crc) {
    throw st.blockKey ? coded("password_wrong", `wrong password for the RAR headers (the header at byte ${abs} does not decrypt)`) : corrupt(abs, "header CRC-32 mismatch");
  }

  let h;
  try {
    const r = new ReadBuf(hb, start + 4 + sizeLen, start + total);
    h = { offset: abs, size: consumed, htype: r.uvarint(), flags: r.uvarint(), extra: [], dataSize: 0 };
    let extraSize = 0;
    if (h.flags & BLOCK5_HAS_EXTRA) extraSize = r.uvarint();
    if (h.flags & BLOCK5_HAS_DATA) h.dataSize = r.uvarint();
    if (r.len() < extraSize) throw new HeaderEnd("extra area larger than the header");
    h.data = new ReadBuf(hb, r.i, r.end - extraSize);
    // header extra records
    const x = new ReadBuf(hb, r.end - extraSize, r.end);
    while (x.len() > 0) {
      const size = x.uvarint();
      if (x.len() < size) throw new HeaderEnd("extra record larger than the header");
      const data = new ReadBuf(hb, x.i, x.i + size);
      x.i += size;
      const ftype = data.uvarint();
      h.extra.push({ ftype, data });
    }

    let block;
    switch (h.htype) {
      case BLOCK5_ARC:
        block = parseMainHeader(h, st);
        break;
      case BLOCK5_FILE:
        block = parseFileHeader(h, "file");
        break;
      case BLOCK5_SERVICE:
        block = parseFileHeader(h, "service");
        break;
      case BLOCK5_ENCRYPT:
        block = { kind: "crypt", ...parseCryptHeader(h.data) };
        break;
      case BLOCK5_END: {
        const flags = h.data.uvarint();
        block = { kind: "end", moreVolumes: (flags & END_ARC5_NOT_LAST) !== 0 };
        break;
      }
      default:
        block = { kind: "other", type: h.htype };
    }
    if (h.dataSize > Number.MAX_SAFE_INTEGER) throw new HeaderEnd("data size too large");
    block.headerOffset = abs;
    block.headerSize = consumed;
    block.dataOffset = abs + consumed;
    block.dataSize = h.dataSize;
    return { block, end: pos + consumed };
  } catch (e) {
    if (e instanceof HeaderEnd) throw corrupt(abs, e.message);
    throw e;
  }
}

export const corrupt = (abs, why) => failed(`the RAR header at byte ${abs} is corrupt (${why})`);

/** Turn on header decryption after the archive encryption header. */
export async function startHeaderEncryption(st, block) {
  const keys = await rar5KeysChecked(st.password, block, "the RAR archive's file list");
  st.blockKey = keys.key;
}
