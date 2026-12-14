// The 7z headers, read from bytes already in memory: the 32-byte start header, the header it points
// to (plain, or "encoded": the description of a packed folder holding the real header), and the
// records inside: PackInfo, UnpackInfo (folders: coders, bind pairs, packed streams, unpack sizes,
// CRCs), SubStreamsInfo and FilesInfo. Written from 7-Zip's DOC/7zFormat.txt and checked against
// the LZMA SDK's C/7zArcIn.c (public domain, Igor Pavlov), whose rules it follows: bind pairs and
// packed stream indices may not repeat, a folder holding a single packed stream names none, the
// sizes of a folder's files add up to at most the folder's size, the last one takes the rest.
//
// Every count is checked against the bytes left before anything is allocated for it, so a
// hostile header can't ask for gigabytes. External data ("these names are in additional stream
// 2") and additional streams are refused: no 7-Zip version since 2005 writes them.

import { crc32 } from "../crc32.js";
import { failed } from "../errors.js";

export const SIGNATURE = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c];
export const START_HEADER_SIZE = 32;

// Property ids (7zFormat.txt)
export const ID = {
  end: 0x00,
  header: 0x01,
  archiveProperties: 0x02,
  additionalStreamsInfo: 0x03,
  mainStreamsInfo: 0x04,
  filesInfo: 0x05,
  packInfo: 0x06,
  unpackInfo: 0x07,
  subStreamsInfo: 0x08,
  size: 0x09,
  crc: 0x0a,
  folder: 0x0b,
  codersUnpackSize: 0x0c,
  numUnpackStream: 0x0d,
  emptyStream: 0x0e,
  emptyFile: 0x0f,
  anti: 0x10,
  name: 0x11,
  cTime: 0x12,
  aTime: 0x13,
  mTime: 0x14,
  winAttrib: 0x15,
  comment: 0x16,
  encodedHeader: 0x17,
  startPos: 0x18,
  dummy: 0x19,
};

/** Coders and in-streams per folder: the LZMA SDK's own scan limits. */
export const MAX_CODERS = 64;
export const MAX_IN_STREAMS = 64;
/** More files than this in one archive are refused. */
export const MAX_FILES = 1 << 24;
const MAX_PROPS = 0x80;
const FILETIME_EPOCH_MS = 11644473600000;

const corrupt = (why) => failed(`the 7z header is corrupt (${why})`);

/** Reads 7z numbers, bytes and bit vectors from a header held in memory. */
export class Cursor {
  constructor(buf, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  get left() {
    return this.end - this.pos;
  }

  byte() {
    if (this.pos >= this.end) throw corrupt("it ends early");
    return this.buf[this.pos++];
  }

  bytes(n) {
    if (n > this.left) throw corrupt("it ends early");
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  skip(n) {
    if (n > this.left) throw corrupt("a record is longer than the header");
    this.pos += n;
  }

  /** A sub-cursor over the next `n` bytes. */
  sub(n) {
    if (n > this.left) throw corrupt("a record is longer than the header");
    const c = new Cursor(this.buf, this.pos, this.pos + n);
    this.pos += n;
    return c;
  }

  u32() {
    const b = this.bytes(4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }

  u64() {
    const lo = this.u32();
    const hi = this.u32();
    return hi * 2 ** 32 + lo;
  }

  /** A 7z variable-length number (1 to 9 bytes), refused above 2^53. */
  number() {
    const first = this.byte();
    let mask = 0x80;
    let value = 0;
    for (let i = 0; i < 8; i++) {
      if ((first & mask) === 0) {
        const high = first & (mask - 1);
        value += high * 2 ** (8 * i);
        break;
      }
      value += this.byte() * 2 ** (8 * i);
      mask >>>= 1;
    }
    if (value > Number.MAX_SAFE_INTEGER) throw corrupt("a number is too large");
    return value;
  }

  /** A count that must be at most `max`; `what` names it in the error. */
  count(what, max) {
    const n = this.number();
    if (n > max) throw failed(`the 7z header claims ${n} ${what}, more than the archive can hold (corrupt or hostile archive)`);
    return n;
  }

  /** `n` bits, most significant first in every byte, as an array of booleans. */
  bits(n) {
    if (Math.ceil(n / 8) > this.left) throw corrupt("a bit vector is longer than the header");
    const out = new Array(n);
    let b = 0;
    for (let i = 0; i < n; i++) {
      if ((i & 7) === 0) b = this.byte();
      out[i] = (b & (0x80 >>> (i & 7))) !== 0;
    }
    return out;
  }

  /** "All defined" byte, or a bit vector of which are. */
  defined(n) {
    const all = this.byte();
    return all ? new Array(n).fill(true) : this.bits(n);
  }

  /** CRC-32s of `n` streams: an array of numbers, null where not given. */
  digests(n) {
    const def = this.defined(n);
    const known = def.filter(Boolean).length;
    if (known * 4 > this.left) throw corrupt("the CRC list is longer than the header");
    return def.map((d) => (d ? this.u32() : null));
  }

  /** Skips one property: its size, then that many bytes. */
  skipData() {
    this.skip(this.number());
  }

  /** Reads ids, skipping other properties, until `id`. */
  waitFor(id) {
    for (;;) {
      const type = this.number();
      if (type === id) return;
      if (type === ID.end) throw corrupt(`property ${id} is missing`);
      this.skipData();
    }
  }
}

const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** `{nextOffset, nextSize, nextCrc}` from the 32-byte start header, all checked. */
export function parseStartHeader(head, fileSize) {
  if (head.length < START_HEADER_SIZE || SIGNATURE.some((b, i) => head[i] !== b)) {
    throw failed("this is not a 7z archive (its first bytes are not the 7z signature)");
  }
  if (head[6] !== 0) throw failed(`this 7z archive has format version ${head[6]}.${head[7]}, which LinkUnzip can't read`);
  const c = new Cursor(head, 8);
  const crc = c.u32();
  if (crc32(0, head.subarray(12, 32)) !== crc) throw failed("the 7z start header's CRC-32 doesn't match (corrupt archive)");
  const nextOffset = c.u64();
  const nextSize = c.u64();
  const nextCrc = c.u32();
  if (nextSize === 0) {
    if (nextOffset !== 0 || nextCrc !== 0) throw corrupt("an empty archive with a header offset");
    return { nextOffset, nextSize, nextCrc, empty: true };
  }
  const end = START_HEADER_SIZE + nextOffset + nextSize;
  if (end > fileSize) {
    throw failed(`the 7z header lies outside the file (it ends at byte ${end} of a ${fileSize}-byte file): the archive is cut short or corrupt`);
  }
  return { nextOffset, nextSize, nextCrc, empty: false };
}

// ------------------------------------------------------------------------------------------
// Streams info: packed streams, folders, files inside the folders
// ------------------------------------------------------------------------------------------

/**
 * One folder's coders, bind pairs and packed streams. Coders: `{id (hex), numIn, props (hex)}`;
 * `bonds`: `[inIndex, coderIndex]` (the coder's single output feeds that in-stream); `packed`:
 * the in-stream each of the folder's packed streams feeds; `main`: the coder whose output is
 * the folder's data.
 */
function readFolder(c) {
  const numCoders = c.number();
  if (numCoders === 0 || numCoders > MAX_CODERS) throw failed(`a 7z folder has ${numCoders} coders (corrupt or hostile archive)`);
  const coders = [];
  let numIn = 0;
  for (let i = 0; i < numCoders; i++) {
    const main = c.byte();
    if (main & 0xc0) throw failed("a 7z folder uses alternative coder methods, which no 7-Zip version writes");
    const idSize = main & 0x0f;
    if (idSize > 8) throw corrupt("a coder id longer than 8 bytes");
    const id = hexOf(c.bytes(idSize));
    let ins = 1;
    if (main & 0x10) {
      ins = c.number();
      const outs = c.number();
      if (ins > MAX_IN_STREAMS || outs !== 1) throw failed(`a 7z coder with ${ins} inputs and ${outs} outputs, which LinkUnzip can't read`);
    }
    numIn += ins;
    if (numIn > MAX_IN_STREAMS) throw failed("a 7z folder with more than 64 coder inputs (corrupt or hostile archive)");
    let props = "";
    if (main & 0x20) {
      const n = c.number();
      if (n >= MAX_PROPS) throw corrupt("coder properties too long");
      props = hexOf(c.bytes(n));
    }
    coders.push({ id, numIn: ins, props });
  }
  const numBonds = numCoders - 1;
  if (numIn < numBonds) throw corrupt("more bind pairs than coder inputs");
  const inUsed = new Array(numIn).fill(false);
  const coderUsed = new Array(numCoders).fill(false);
  const bonds = [];
  for (let i = 0; i < numBonds; i++) {
    const inIndex = c.number();
    const outIndex = c.number();
    if (inIndex >= numIn || inUsed[inIndex]) throw corrupt("a bind pair names a coder input twice or one that doesn't exist");
    if (outIndex >= numCoders || coderUsed[outIndex]) throw corrupt("a bind pair names a coder output twice or one that doesn't exist");
    inUsed[inIndex] = true;
    coderUsed[outIndex] = true;
    bonds.push([inIndex, outIndex]);
  }
  const numPacked = numIn - numBonds;
  const packed = [];
  if (numPacked === 1) {
    const free = inUsed.indexOf(false);
    if (free < 0) throw corrupt("no coder input left for the packed stream");
    packed.push(free);
  } else {
    for (let i = 0; i < numPacked; i++) {
      const index = c.number();
      if (index >= numIn || inUsed[index]) throw corrupt("a packed stream names a coder input twice or one that doesn't exist");
      inUsed[index] = true;
      packed.push(index);
    }
  }
  const main = coderUsed.indexOf(false);
  if (main < 0) throw corrupt("every coder's output is bound, so the folder has no output");
  const folder = { coders, bonds, packed, main };
  checkGraph(folder);
  return folder;
}

/**
 * The coder graph must be a tree hanging from the main coder: following inputs from it reaches
 * every coder exactly once (a loop, or a coder nothing reads, is refused).
 */
export function checkGraph(folder) {
  const { coders, bonds, main } = folder;
  const firstIn = [];
  let n = 0;
  for (const cd of coders) {
    firstIn.push(n);
    n += cd.numIn;
  }
  const feeder = new Map(bonds.map(([inIndex, outIndex]) => [inIndex, outIndex]));
  const seen = new Array(coders.length).fill(false);
  const stack = [main];
  let visited = 0;
  while (stack.length) {
    const ci = stack.pop();
    if (seen[ci]) throw failed("the coders of a 7z folder form a loop (corrupt or hostile archive)");
    seen[ci] = true;
    visited += 1;
    for (let k = 0; k < coders[ci].numIn; k++) {
      const from = feeder.get(firstIn[ci] + k);
      if (from !== undefined) stack.push(from);
    }
  }
  if (visited !== coders.length) throw failed("a 7z folder has coders whose output goes nowhere, or that form a loop (corrupt or hostile archive)");
  folder.firstIn = firstIn;
}

function readPackInfo(c, si) {
  si.packPos = c.number();
  const n = c.count("packed streams", c.left);
  c.waitFor(ID.size);
  if (n > c.left) throw corrupt("the packed stream list is longer than the header");
  const sizes = new Array(n);
  for (let i = 0; i < n; i++) sizes[i] = c.number();
  si.packSizes = sizes;
  for (;;) {
    const type = c.number();
    if (type === ID.end) break;
    if (type === ID.crc) c.digests(n);
    else c.skipData();
  }
}

function readUnpackInfo(c, si) {
  c.waitFor(ID.folder);
  const n = c.count("folders", c.left);
  if (c.byte() !== 0) throw failed("this 7z archive keeps its folder list in an additional stream, which LinkUnzip does not read");
  const folders = [];
  for (let i = 0; i < n; i++) folders.push(readFolder(c));
  c.waitFor(ID.codersUnpackSize);
  for (const f of folders) {
    f.unpackSizes = f.coders.map(() => c.number());
    f.size = f.unpackSizes[f.main];
    f.crc = null;
  }
  for (;;) {
    const type = c.number();
    if (type === ID.end) break;
    if (type === ID.crc) c.digests(n).forEach((crc, i) => (folders[i].crc = crc));
    else c.skipData();
  }
  si.folders = folders;
}

/** Per folder, how many files it holds, their sizes and CRC-32s (`si.subs[f] = [{size, crc}]`). */
function readSubStreamsInfo(c, si) {
  const folders = si.folders;
  let counts = folders.map(() => 1);
  let type;
  for (;;) {
    type = c.number();
    if (type === ID.numUnpackStream) {
      let total = 0;
      counts = folders.map(() => {
        const k = c.count("files in one folder", MAX_FILES);
        total += k;
        if (total > MAX_FILES) throw failed(`the 7z header claims more than ${MAX_FILES} files (corrupt or hostile archive)`);
        return k;
      });
      continue;
    }
    if (type === ID.crc || type === ID.size || type === ID.end) break;
    c.skipData();
  }
  const subs = folders.map((f, i) => {
    const k = counts[i];
    return k === 0 ? [] : [{ size: f.size, crc: null }];
  });
  if (type === ID.size) {
    const need = counts.reduce((s, k) => s + Math.max(0, k - 1), 0);
    if (need > c.left) throw corrupt("the size list is longer than the header");
    folders.forEach((f, i) => {
      const k = counts[i];
      if (k === 0) return;
      const list = [];
      let sum = 0;
      for (let j = 0; j < k - 1; j++) {
        const size = c.number();
        sum += size;
        list.push({ size, crc: null });
      }
      if (sum > f.size) throw failed("the files of a 7z folder add up to more than the folder holds (corrupt or hostile archive)");
      list.push({ size: f.size - sum, crc: null });
      subs[i] = list;
    });
    type = c.number();
  } else if (counts.some((k) => k > 1)) {
    throw corrupt("a folder with several files but no sizes for them");
  }
  // CRCs: a folder with one file and its own CRC uses that; the others are listed.
  const wanted = [];
  folders.forEach((f, i) => {
    if (counts[i] === 1 && f.crc != null) subs[i][0].crc = f.crc;
    else for (const s of subs[i]) wanted.push(s);
  });
  for (;;) {
    if (type === ID.end) break;
    if (type === ID.crc) c.digests(wanted.length).forEach((crc, j) => (wanted[j].crc = crc));
    else c.skipData();
    type = c.number();
  }
  si.subs = subs;
}

/**
 * StreamsInfo: `{packPos, packSizes, folders, subs}`. `rangeLimit` is where the packed streams
 * must end (the header's own offset).
 */
export function readStreamsInfo(c, rangeLimit) {
  const si = { packPos: 0, packSizes: [], folders: [], subs: null };
  let type = c.number();
  if (type === ID.packInfo) {
    readPackInfo(c, si);
    type = c.number();
  }
  if (type === ID.unpackInfo) {
    readUnpackInfo(c, si);
    type = c.number();
  }
  if (type === ID.subStreamsInfo) {
    readSubStreamsInfo(c, si);
    type = c.number();
  }
  if (!si.subs) si.subs = si.folders.map((f) => [{ size: f.size, crc: f.crc }]);
  if (type !== ID.end) throw corrupt("unexpected property in the streams info");
  // Packed streams: positions inside the data area, handed out to the folders in order.
  let pos = si.packPos;
  si.packStarts = si.packSizes.map((s) => {
    const at = pos;
    pos += s;
    return at;
  });
  if (pos > rangeLimit) throw failed("the 7z packed streams reach past the header (corrupt or hostile archive)");
  let next = 0;
  for (const f of si.folders) {
    if (next + f.packed.length > si.packSizes.length) throw corrupt("the folders use more packed streams than the archive lists");
    f.packIndex = next;
    f.packStarts = si.packStarts.slice(next, next + f.packed.length);
    f.packSizes = si.packSizes.slice(next, next + f.packed.length);
    next += f.packed.length;
  }
  return si;
}

// ------------------------------------------------------------------------------------------
// Files
// ------------------------------------------------------------------------------------------

function readNames(c, n) {
  if (c.byte() !== 0) throw failed("this 7z archive keeps its file names in an additional stream, which LinkUnzip does not read");
  if (c.left % 2) throw corrupt("odd length of the name list");
  const names = [];
  const dec = new TextDecoder("utf-16le");
  let start = c.pos;
  for (let p = c.pos; p + 1 < c.end && names.length < n; p += 2) {
    if (c.buf[p] === 0 && c.buf[p + 1] === 0) {
      names.push(dec.decode(c.buf.subarray(start, p)));
      start = p + 2;
    }
  }
  if (names.length !== n || start !== c.end) throw corrupt("the name list doesn't match the number of files");
  return names;
}

function readTimes(c, n) {
  const def = c.defined(n);
  if (c.byte() !== 0) throw failed("this 7z archive keeps file times in an additional stream, which LinkUnzip does not read");
  return def.map((d) => {
    if (!d) return null;
    const ft = c.u64();
    return Math.round(ft / 10000 - FILETIME_EPOCH_MS);
  });
}

function readAttributes(c, n) {
  const def = c.defined(n);
  if (c.byte() !== 0) throw failed("this 7z archive keeps file attributes in an additional stream, which LinkUnzip does not read");
  return def.map((d) => (d ? c.u32() : null));
}

/**
 * The header proper (after its kHeader id): `{folders, files}`. Each file: `{name, dir, empty,
 * folder (index or -1), pos (offset in the folder's output), size, crc, mtime, attrib}`. Anti
 * items (deletion markers of an update) are left out.
 */
export function readHeader(c, rangeLimit) {
  let type = c.number();
  if (type === ID.archiveProperties) {
    for (;;) {
      if (c.number() === ID.end) break;
      c.skipData();
    }
    type = c.number();
  }
  if (type === ID.additionalStreamsInfo) throw failed("this 7z archive keeps parts of its header in additional streams, which LinkUnzip does not read");
  let si = { folders: [], subs: [], packSizes: [] };
  if (type === ID.mainStreamsInfo) {
    si = readStreamsInfo(c, rangeLimit);
    type = c.number();
  }
  const totalSubs = si.subs.reduce((s, l) => s + l.length, 0);
  if (type === ID.end) {
    if (totalSubs) throw corrupt("packed files but no file list");
    return { folders: si.folders, files: [] };
  }
  if (type !== ID.filesInfo) throw corrupt("unexpected property in the header");

  const n = c.count("files", Math.min(MAX_FILES, c.left));
  let emptyStream = null;
  let emptyFile = null;
  let anti = null;
  let names = null;
  let mtimes = null;
  let attribs = null;
  let numEmpty = 0;
  for (;;) {
    const prop = c.number();
    if (prop === ID.end) break;
    const size = c.number();
    const d = c.sub(size);
    switch (prop) {
      case ID.emptyStream:
        if (emptyStream) throw corrupt("two empty-stream lists");
        emptyStream = d.bits(n);
        numEmpty = emptyStream.filter(Boolean).length;
        break;
      case ID.emptyFile:
        emptyFile = d.bits(numEmpty);
        break;
      case ID.anti:
        anti = d.bits(numEmpty);
        break;
      case ID.name:
        if (names) throw corrupt("two name lists");
        names = readNames(d, n);
        break;
      case ID.mTime:
        mtimes = readTimes(d, n);
        break;
      case ID.winAttrib:
        attribs = readAttributes(d, n);
        break;
      default:
        // kDummy (alignment), kCTime, kATime, kStartPos, kComment and anything newer: skipped.
        break;
    }
  }
  for (;;) {
    if (c.number() === ID.end) break;
    c.skipData();
  }
  if (n - numEmpty !== totalSubs) throw corrupt(`${n - numEmpty} files with data but ${totalSubs} streams in the folders`);
  if (n && !names) throw failed("the 7z file list has no names");

  const files = [];
  let folder = 0;
  let sub = 0;
  let pos = 0;
  let emptyIndex = 0;
  for (let i = 0; i < n; i++) {
    const attrib = attribs ? attribs[i] : null;
    const mtime = mtimes ? mtimes[i] : null;
    if (emptyStream && emptyStream[i]) {
      const k = emptyIndex++;
      const isFile = emptyFile ? emptyFile[k] : false;
      if (anti && anti[k]) continue;
      const dir = !isFile || (attrib != null && (attrib & 0x10) !== 0);
      files.push({ name: names[i], dir, empty: true, folder: -1, pos: 0, size: 0, crc: null, mtime, attrib });
      continue;
    }
    while (folder < si.folders.length && sub >= si.subs[folder].length) {
      folder += 1;
      sub = 0;
      pos = 0;
    }
    if (folder >= si.folders.length) throw corrupt("more files than streams");
    const s = si.subs[folder][sub++];
    files.push({ name: names[i], dir: false, empty: false, folder, pos, size: s.size, crc: s.crc, mtime, attrib });
    pos += s.size;
  }
  return { folders: si.folders, files };
}
