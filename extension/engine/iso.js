// ISO images (ISO 9660 / ECMA-119, with Joliet and Rock Ridge) behind the common format interface
// (archive.js). Everything in an ISO is stored as it is: a file is one extent of the image, or a
// few of them for a file over 4 GB, so files are fetched with Range requests and a dropped
// connection carries on from the next byte. There is no checksum: the size is checked, and the
// resume journal does the rest.
//
// The index:
// * Volume descriptors from sector 16 (byte 32,768) to the set terminator, then the volume
//   recognition sequence that may follow (BEA01, NSR02/NSR03, TEA01: ECMA-167, that is UDF).
// * Names come from Rock Ridge when the image has it (SUSP "SP" in the root's "." record, then
//   "ER" or Rock Ridge fields), else from the Joliet tree (UCS-2 big-endian, escape sequences
//   %/@ %/C %/E), else from plain ISO 9660 identifiers without their ";1" and trailing ".".
// * Folders are read breadth-first, a level at a time; neighbouring folder extents come in one
//   request, and so do the SUSP continuation areas ("CE") a level needs.
// * Rock Ridge deep folders moved to rr_moved are put back in their place ("CL" / "RE").
// * Symbolic links ("SL", or a link type in "PX") and device files are listed and left out
//   (leftOut), as zip and RAR links are.
// * Hidden and associated files are listed like any other file, as 7-Zip and libarchive do.
// * A folder extent reached twice (a loop, or two names for one folder) is refused, and so are
//   sizes that don't fit the image, before anything is allocated.
//
// UDF is recognised but not read: an image whose ISO 9660 tree only holds a placeholder (a
// Windows install ISO has a README there) gives the "udf" error instead of a list of one file.

import { Coded, failed } from "./errors.js";
import { splitSpans } from "./plan.js";
import { ByteReader } from "./source.js";

const SECTOR = 2048;
const FIRST_DESCRIPTOR = 16 * SECTOR;
/** Volume descriptors read per request, and how many are looked at in all. */
const DESCRIPTOR_WINDOW = 32;
const MAX_DESCRIPTORS = 512;
/** A browser tab can hold a big index, but not an unlimited one. */
const MAX_ENTRIES = 2_000_000;
const MAX_DIR_BYTES = 256 * 1024 * 1024;
/** 7-Zip stops at the same depth; deeper trees are made to make paths explode. */
const MAX_DEPTH = 256;
/** Continuation areas one directory record may chain through. */
const MAX_CE_HOPS = 32;
/** Folder extents closer than this go into one request, up to GROUP_MAX bytes. */
const GROUP_GAP = 64 * 1024;
const GROUP_MAX = 8 * 1024 * 1024;
const CHUNK = 1 << 20;

const FLAG_DIR = 0x02;
const FLAG_MULTI = 0x80;

const RRIP_IDS = new Set(["RRIP_1991A", "IEEE_P1282", "IEEE_1282"]);
const S_IFMT = 0o170000;
const SPECIAL = { 0o010000: "a named pipe (FIFO)", 0o020000: "a device file", 0o060000: "a device file", 0o140000: "a socket" };
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;

const UDF_MESSAGE = "This ISO uses UDF, which LinkUnzip can't read yet.";
/** An ISO 9660 tree this small next to a UDF one is only a placeholder (see udfOnly). */
const PLACEHOLDER_FILES = 8;
const PLACEHOLDER_SHARE = 0.05;
const PLACEHOLDER_MIN_IMAGE = 4 * 1024 * 1024;

const utf8 = new TextDecoder("utf-8");
const utf16be = new TextDecoder("utf-16be");
const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const le16 = (b, at) => b[at] | (b[at + 1] << 8);
const le32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

// ------------------------------------------------------------------------------------------
// Volume descriptors
// ------------------------------------------------------------------------------------------

/** The Joliet level of a supplementary volume descriptor (escape sequences at BP 89), or 0. */
function jolietLevel(s) {
  if (s[88] !== 0x25 || s[89] !== 0x2f) return 0;
  return { 0x40: 1, 0x43: 2, 0x45: 3 }[s[90]] || 0;
}

/** Block size, volume size and root folder of a primary or supplementary volume descriptor. */
function parseVolume(s, what) {
  const blockSize = le16(s, 128);
  if (blockSize !== 512 && blockSize !== 1024 && blockSize !== 2048) {
    throw failed(`the ${what} volume descriptor gives a block size of ${blockSize} bytes; ISO 9660 allows 512, 1024 or 2048 (corrupt image)`);
  }
  const root = s.subarray(156, 190);
  if (root[0] < 34) throw failed(`the ${what} volume descriptor's root folder record is damaged (corrupt image)`);
  return { blockSize, blocks: le32(s, 80), rootStart: (le32(root, 2) + root[1]) * blockSize, rootSize: le32(root, 10) };
}

/**
 * Read the descriptors from sector 16 to the terminator and the recognition sequence after it.
 * `{primary, joliet, udf}`; primary and joliet as parseVolume gives them, or null.
 */
async function readDescriptors(src) {
  const out = { primary: null, joliet: null, udf: false };
  let buf = null;
  let bufStart = 0;
  let extended = false;
  let terminated = false;
  for (let i = 0; i < MAX_DESCRIPTORS; i++) {
    const at = FIRST_DESCRIPTOR + i * SECTOR;
    if (at + SECTOR > src.size) break;
    if (!buf || at + SECTOR > bufStart + buf.length) {
      bufStart = at;
      buf = await src.getBytes(at, Math.min(src.size, at + DESCRIPTOR_WINDOW * SECTOR) - 1);
    }
    const s = buf.subarray(at - bufStart, at - bufStart + SECTOR);
    const id = ascii(s, 1, 5);
    if (id === "CD001") {
      // The set may end with more than one terminator; anything else after it ends the walk.
      if (s[0] === 255) terminated = true;
      else if (terminated) break;
      else if (s[0] === 1 && !out.primary) out.primary = parseVolume(s, "primary");
      else if (s[0] === 2 && s[6] === 1 && !out.joliet && jolietLevel(s)) out.joliet = parseVolume(s, "Joliet");
      continue;
    }
    // ECMA-167's volume recognition sequence: an extended area from BEA01 to TEA01, in which
    // NSR02 or NSR03 says the volume holds UDF.
    if (id === "BEA01") extended = true;
    else if (id === "TEA01") break;
    else if (id === "NSR02" || id === "NSR03") {
      if (extended) out.udf = true;
    } else if (id !== "BOOT2" && id !== "CDW02") break;
  }
  if (!out.primary) {
    if (out.udf) throw new Coded("udf", UDF_MESSAGE);
    throw failed("this is not an ISO image: there is no ISO 9660 volume descriptor at byte 32,768");
  }
  if (out.joliet && out.joliet.blockSize !== out.primary.blockSize) out.joliet = null;
  return out;
}

// ------------------------------------------------------------------------------------------
// Directory records and System Use (SUSP / Rock Ridge)
// ------------------------------------------------------------------------------------------

/**
 * Every directory record of a folder whose bytes are `buf` (from `base` in the image), in order.
 * Records never cross a sector; a zero length byte means padding up to the next sector.
 */
function parseRecords(buf, base, blockSize) {
  const records = [];
  let p = 0;
  while (p < buf.length) {
    const len = buf[p];
    const abs = base + p;
    if (len === 0) {
      p = Math.ceil((abs + 1) / SECTOR) * SECTOR - base;
      continue;
    }
    if (len < 34 || p + len > buf.length) throw failed(`a folder record at byte ${abs} is damaged (corrupt image)`);
    if ((abs % SECTOR) + len > SECTOR) throw failed(`a folder record at byte ${abs} crosses a sector boundary (corrupt image)`);
    const idLen = buf[p + 32];
    if (idLen === 0 || 33 + idLen > len) throw failed(`a folder record at byte ${abs} has a name longer than itself (corrupt image)`);
    const suStart = 33 + idLen + (idLen & 1 ? 0 : 1);
    const xar = buf[p + 1];
    records.push({
      at: abs,
      start: (le32(buf, p + 2) + xar) * blockSize,
      lba: le32(buf, p + 2),
      size: le32(buf, p + 10),
      date: buf.subarray(p + 18, p + 25),
      flags: buf[p + 25],
      interleaved: buf[p + 26] !== 0 || buf[p + 27] !== 0,
      id: buf.subarray(p + 33, p + 33 + idLen),
      su: suStart < len ? buf.subarray(p + suStart, p + len) : new Uint8Array(0),
    });
    p += len;
  }
  return records;
}

/** The "." and ".." records: one byte, 0 or 1 (even in the Joliet tree). */
const isSelfOrParent = (r) => r.id.length === 1 && r.id[0] <= 1;

/** A recording date (7 bytes: years since 1900, month, day, hour, minute, second, offset) in ms. */
function recordedAt(d) {
  if (!d[1] || d[1] > 12 || !d[2] || d[2] > 31 || d[3] > 23 || d[4] > 59 || d[5] > 59) return null;
  const offset = d[6] > 127 ? d[6] - 256 : d[6];
  return Date.UTC(1900 + d[0], d[1] - 1, d[2], d[3], d[4], d[5]) - offset * 15 * 60 * 1000;
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/**
 * Read the System Use fields of one area (a record's System Use from LEN_SKP on, or a
 * continuation area from its first byte) into `rec.rr`. NM and SL go on across areas.
 */
function parseSusp(area, rec) {
  const rr = (rec.rr ||= { nm: null, nmMore: false, sl: null, slMore: false, slPart: null, mode: null, cl: null, re: false, any: false, sp: null, er: [] });
  rec.ce = null;
  let p = 0;
  while (p + 4 <= area.length) {
    const sig = ascii(area, p, 2);
    const len = area[p + 2];
    if (len < 4 || p + len > area.length) break;
    const d = area.subarray(p + 4, p + len);
    p += len;
    switch (sig) {
      case "ST":
        return;
      case "CE":
        if (len === 28) rec.ce = { block: le32(d, 0), offset: le32(d, 8), length: le32(d, 16) };
        break;
      case "SP":
        if (len === 7 && d[0] === 0xbe && d[1] === 0xef) rr.sp = d[2];
        break;
      case "ER":
        if (d.length >= 4 && 4 + d[0] <= d.length) rr.er.push(ascii(d, 4, d[0]));
        break;
      case "NM": {
        if (!d.length) break;
        rr.any = true;
        const flags = d[0];
        let part = d.subarray(1);
        if (flags & 2) part = new Uint8Array([0x2e]);
        else if (flags & 4) part = new Uint8Array([0x2e, 0x2e]);
        rr.nm = rr.nmMore && rr.nm ? concat(rr.nm, part) : part.slice();
        rr.nmMore = (flags & 1) !== 0;
        break;
      }
      case "SL": {
        if (!d.length) break;
        rr.any = true;
        if (!rr.slMore || !rr.sl) {
          rr.sl = [];
          rr.slPart = null;
        }
        rr.slMore = (d[0] & 1) !== 0;
        let q = 1;
        while (q + 2 <= d.length) {
          const cflags = d[q];
          const clen = d[q + 1];
          if (q + 2 + clen > d.length) break;
          let text = utf8.decode(d.subarray(q + 2, q + 2 + clen));
          if (cflags & 2) text = ".";
          else if (cflags & 4) text = "..";
          else if (cflags & 8) text = "";
          rr.slPart = (rr.slPart ?? "") + text;
          if (!(cflags & 1)) {
            rr.sl.push(rr.slPart);
            rr.slPart = null;
          }
          q += 2 + clen;
        }
        break;
      }
      case "PX":
        if (len >= 36) {
          rr.mode = le32(d, 0);
          rr.any = true;
        }
        break;
      case "CL":
        if (len === 12) {
          rr.cl = le32(d, 0);
          rr.any = true;
        }
        break;
      case "RE":
        rr.re = true;
        rr.any = true;
        break;
      case "TF":
      case "PN":
      case "PL":
      case "RR":
      case "SF":
      case "ZF":
        rr.any = true;
        break;
      default:
        break;
    }
  }
}

/**
 * Follow the continuation areas of `records` (those with `ce` set) until none is left: the
 * areas a round needs are fetched together, then parsed, which may point at further areas.
 */
async function followContinuations(src, records, budget) {
  let pending = records.filter((r) => r.ce);
  for (const r of pending) r.hops = new Set();
  while (pending.length) {
    const want = [];
    for (const r of pending) {
      const { block, offset, length } = r.ce;
      const at = block * budget.blockSize + offset;
      if (offset + length > SECTOR || at + length > src.size || length === 0) {
        throw failed("a Rock Ridge continuation area lies outside the image (corrupt or hostile image)");
      }
      r.hops ||= new Set();
      if (r.hops.has(at) || r.hops.size >= MAX_CE_HOPS) throw failed("Rock Ridge continuation areas loop back on themselves (corrupt or hostile image)");
      r.hops.add(at);
      want.push({ start: at, size: length, rec: r });
    }
    budget.take(want.reduce((n, w) => n + w.size, 0));
    await fetchAll(src, want);
    for (const w of want) parseSusp(w.bytes, w.rec);
    pending = pending.filter((r) => r.ce);
  }
}

/** Fetch every `{start, size}` of `items` (each gets `bytes`), neighbours in one request. */
async function fetchAll(src, items, onBytes = () => {}) {
  const sorted = [...items].sort((a, b) => a.start - b.start);
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    let end = sorted[i].start + sorted[i].size;
    while (j < sorted.length && sorted[j].start - end <= GROUP_GAP && Math.max(end, sorted[j].start + sorted[j].size) - sorted[i].start <= GROUP_MAX) {
      end = Math.max(end, sorted[j].start + sorted[j].size);
      j++;
    }
    const from = sorted[i].start;
    const bytes = await src.getBytes(from, end - 1);
    onBytes(bytes.length);
    for (let k = i; k < j; k++) sorted[k].bytes = bytes.subarray(sorted[k].start - from, sorted[k].start - from + sorted[k].size);
    i = j;
  }
}

// ------------------------------------------------------------------------------------------
// Names
// ------------------------------------------------------------------------------------------

/** The name a record gives in the tree being read (see the header comment for the order). */
function nameOf(rec, names, dir) {
  if (names === "rr" && rec.rr?.nm) return utf8.decode(rec.rr.nm);
  let s = names === "joliet" ? utf16be.decode(rec.id.length & 1 ? rec.id.subarray(0, rec.id.length - 1) : rec.id) : utf8.decode(rec.id);
  if (!dir) {
    s = s.replace(/;\d*$/, "");
    if (s.length > 1 && s.endsWith(".")) s = s.slice(0, -1);
  }
  return s;
}

/**
 * A name as one path component: `{part, bad}`. A name that would change the path ("/", NUL, ".",
 * "..", empty) is kept visible but marked, and the plan refuses the entry (and what's under it).
 */
function component(name) {
  if (name === "" || name === ".") return { part: name || "_", bad: `its name in the image is ${JSON.stringify(name)} (hostile image)` };
  if (name === "..") return { part: name, bad: 'its name in the image is ".." (hostile image)' };
  if (/[/\0]/.test(name)) return { part: name.replace(/[/\0]/g, "_"), bad: `its name in the image holds ${name.includes("\0") ? "a NUL character" : 'a "/"'} (hostile image)` };
  return { part: name, bad: null };
}

// ------------------------------------------------------------------------------------------
// The walk
// ------------------------------------------------------------------------------------------

/** Room left for folder bytes and entries; refuses before anything is allocated. */
function budgetFor(blockSize) {
  return {
    blockSize,
    bytes: 0,
    take(n) {
      this.bytes += n;
      if (this.bytes > MAX_DIR_BYTES) {
        throw new Coded("too_big", `the ISO's folders take more than ${MAX_DIR_BYTES / 1048576} MB, too big to read in the browser.`);
      }
    },
  };
}

/** The Rock Ridge set-up of a tree from its root folder's "." record: `{skip}` or null. */
async function rockRidgeOf(src, rootRecords, budget) {
  const dot = rootRecords[0];
  if (!dot || !isSelfOrParent(dot) || dot.id[0] !== 0) return null;
  // "SP" opens the root's "." record (or follows 14 bytes of CD-ROM XA data).
  let spAt = -1;
  for (const at of [0, 14]) {
    const s = dot.su;
    if (s.length >= at + 7 && s[at] === 0x53 && s[at + 1] === 0x50 && s[at + 2] === 7 && s[at + 4] === 0xbe && s[at + 5] === 0xef) {
      spAt = at;
      break;
    }
  }
  if (spAt < 0) return null;
  const skip = dot.su[spAt + 6];
  parseSusp(dot.su.subarray(spAt), dot);
  await followContinuations(src, [dot], budget);
  const rr = dot.rr;
  if (!rr.any && !rr.er.some((id) => RRIP_IDS.has(id))) return null;
  return { skip };
}

/** Read the folders breadth-first from the root; returns the entries in folder order. */
async function walk(src, vol, names, rr, rootBytes, budget, onProgress) {
  const { blockSize } = vol;
  const entries = [];
  const seen = new Set([vol.rootStart]);
  let level = [{ start: vol.rootStart, size: vol.rootSize, path: "", bad: null, depth: 0, bytes: rootBytes, top: true }];
  let rrMoved = null;
  let read = rootBytes?.length || 0;

  const addEntry = (e) => {
    if (entries.length >= MAX_ENTRIES) throw new Coded("too_big", `the ISO lists more than ${MAX_ENTRIES.toLocaleString("en-US")} files, too many to read in the browser.`);
    entries.push(e);
    return e;
  };

  while (level.length) {
    // Folders whose size isn't known yet (Rock Ridge "CL") are read one sector first.
    const want = level.filter((d) => !d.bytes);
    for (const d of want) {
      d.size ??= Math.min(SECTOR, src.size - d.start);
      if (d.start < 0 || d.size <= 0 || d.start + d.size > src.size) throw failed(`the folder ${JSON.stringify(d.path || "/")} lies past the end of the image (corrupt or hostile image)`);
      budget.take(d.size);
    }
    const queued = want.reduce((n, d) => n + d.size, 0);
    const before = read;
    await fetchAll(src, want, (n) => {
      read += n;
      onProgress?.(read, before + queued);
    });
    const parsed = [];
    for (const d of level) {
      let records = parseRecords(d.bytes, d.start, blockSize);
      const dot = records[0];
      if (d.unsized) {
        if (!dot || !isSelfOrParent(dot) || dot.id[0] !== 0) throw failed(`the moved folder ${JSON.stringify(d.path)} has no "." record (corrupt image)`);
        if (dot.size > SECTOR) {
          // Larger than one sector: fetch the rest of it now.
          if (d.start + dot.size > src.size) throw failed(`the folder ${JSON.stringify(d.path)} lies past the end of the image (corrupt or hostile image)`);
          budget.take(dot.size - SECTOR);
          const bytes = await src.getBytes(d.start, d.start + dot.size - 1);
          records = parseRecords(bytes, d.start, blockSize);
        } else records = parseRecords(d.bytes.subarray(0, dot.size), d.start, blockSize);
      }
      if (rr) {
        for (const r of records) {
          if (d.top && r === records[0]) continue; // the root's "." was read by rockRidgeOf
          if (r.su.length > rr.skip) parseSusp(r.su.subarray(rr.skip), r);
        }
      }
      parsed.push({ dir: d, records });
    }
    if (rr) await followContinuations(src, parsed.flatMap((p) => p.records), budget);

    const next = [];
    for (const { dir, records } of parsed) {
      let chain = null;
      for (const r of records) {
        if (isSelfOrParent(r)) continue;
        // A file over 4 GB: its records follow one another, all but the last flagged.
        if (chain) {
          if (r.id.length !== chain.id.length || r.id.some((b, i) => b !== chain.id[i]) || (r.flags & FLAG_DIR)) {
            throw failed(`a file split into several extents in ${JSON.stringify(dir.path || "/")} is missing its last extent (corrupt image)`);
          }
          chain.parts.push(r);
          if (r.flags & FLAG_MULTI) continue;
          r.parts = chain.parts;
          chain = null;
        } else if (r.flags & FLAG_MULTI) {
          if (r.flags & FLAG_DIR) throw failed(`a folder in ${JSON.stringify(dir.path || "/")} is flagged as split into several extents (corrupt image)`);
          chain = { id: r.id, parts: [r] };
          continue;
        }
        // Fields of the last extent's System Use apply to the whole file (SUSP 1.12, 4.1).
        const rrf = r.rr;
        if (rr && rrf?.re) continue; // a moved folder: it is read from its "CL" record
        const cl = rr && rrf?.cl != null && !(r.flags & FLAG_DIR);
        const isDir = (r.flags & FLAG_DIR) !== 0 || cl;
        const own = component(nameOf(r, rr ? "rr" : names, isDir && !cl));
        const path = dir.path + own.part;
        const bad = dir.bad || own.bad;
        const mtime = recordedAt(r.date);
        if (isDir) {
          const start = cl ? rrf.cl * blockSize : r.start;
          const e = addEntry({ name: `${path}/`, offset: Math.min(start, src.size), csize: 0, usize: 0, crc: null, mtime, ...(bad ? { badName: bad } : {}) });
          if (dir.depth + 1 > MAX_DEPTH) throw failed(`the folders are nested more than ${MAX_DEPTH} deep (corrupt or hostile image)`);
          if (seen.has(start)) throw failed(`the folder ${JSON.stringify(path)} leads back to a folder already read (a loop: corrupt or hostile image)`);
          seen.add(start);
          if (!cl && (r.size === 0 || start + r.size > src.size)) throw failed(`the folder ${JSON.stringify(path)} lies past the end of the image (corrupt or hostile image)`);
          if (!cl && r.size > MAX_DIR_BYTES) throw new Coded("too_big", `the ISO's folder ${JSON.stringify(path)} is too big to read in the browser.`);
          if (rr && dir.top && !rrMoved && !cl && (own.part === "rr_moved" || own.part === ".rr_moved")) rrMoved = e;
          next.push({ start, size: cl ? null : r.size, unsized: cl, path: `${path}/`, bad, depth: dir.depth + 1 });
          continue;
        }
        const parts = r.parts || [r];
        const e = { name: path, offset: 0, csize: 0, usize: 0, crc: null, mtime };
        if (bad) e.badName = bad;
        const type = rrf?.mode != null ? rrf.mode & S_IFMT : null;
        if (rr && (rrf?.sl || type === S_IFLNK)) {
          e.link = (rrf.sl || []).join("/") || "";
        } else if (rr && type != null && SPECIAL[type]) {
          e.special = SPECIAL[type];
        } else if (rr && type === S_IFDIR) {
          e.special = "a folder recorded as a file";
        } else {
          if (parts.some((x) => x.interleaved)) e.interleaved = true;
          const extents = parts.filter((x) => x.size > 0).map((x) => [x.start, x.size]);
          e.usize = e.csize = extents.reduce((n, x) => n + x[1], 0);
          if (extents.length > 1) e.extents = extents;
          e.offset = extents.length ? extents[0][0] : parts[0].start;
        }
        // An empty file (or a link) has no bytes of its own; keep its offset inside the image.
        if (!e.usize) e.offset = Math.max(0, Math.min(e.offset, src.size - 1));
        addEntry(e);
      }
      if (chain) throw failed(`a file split into several extents in ${JSON.stringify(dir.path || "/")} is missing its last extent (corrupt image)`);
    }
    for (const d of level) d.bytes = null;
    level = next;
  }
  // rr_moved holds only the moved folders, which are back in their place: it isn't shown then.
  if (rrMoved && !entries.some((e) => e !== rrMoved && e.name.startsWith(rrMoved.name))) entries.splice(entries.indexOf(rrMoved), 1);
  return entries;
}

/** Only a placeholder in the ISO 9660 tree next to a UDF one (a Windows install ISO). */
function udfOnly(entries, size) {
  const files = entries.filter((e) => !e.name.endsWith("/"));
  const bytes = files.reduce((n, e) => n + e.usize, 0);
  return files.length <= PLACEHOLDER_FILES && size >= PLACEHOLDER_MIN_IMAGE && bytes < size * PLACEHOLDER_SHARE;
}

/** The index of an ISO image read over Range requests. */
async function readIndex(src, { onProgress, signal } = {}) {
  if (src.size < FIRST_DESCRIPTOR + SECTOR) throw failed(`the file is only ${src.size} bytes: too small to be an ISO image`);
  const vds = await readDescriptors(src);
  const pvd = vds.primary;
  const budget = budgetFor(pvd.blockSize);
  if (pvd.rootStart + pvd.rootSize > src.size || pvd.rootSize === 0) throw failed("the root folder lies past the end of the image (corrupt or hostile image)");
  budget.take(pvd.rootSize);
  const rootBytes = await src.getBytes(pvd.rootStart, pvd.rootStart + pvd.rootSize - 1);
  const rr = await rockRidgeOf(src, parseRecords(rootBytes, pvd.rootStart, pvd.blockSize), budget);
  if (signal?.aborted) throw signal.reason;
  let names = "plain";
  let vol = pvd;
  let bytes = rootBytes;
  if (rr) names = "rr";
  else if (vds.joliet) {
    names = "joliet";
    vol = vds.joliet;
    bytes = null;
  }
  const entries = await walk(src, vol, names, rr, bytes, budget, onProgress);
  if (vds.udf && udfOnly(entries, src.size)) throw new Coded("udf", UDF_MESSAGE);
  return isoFormat.indexFromRaw({ entries, size: src.size, names, udf: vds.udf, blockSize: vol.blockSize });
}

// ------------------------------------------------------------------------------------------
// The format object
// ------------------------------------------------------------------------------------------

const isDir = (e) => e.name.endsWith("/");
const extentsOf = (e) => e.extents || [[e.offset, e.usize]];
/** Do the extents follow one another without a gap (then the file is one range after all)? */
const contiguous = (e) => extentsOf(e).every((x, i, a) => i === 0 || a[i - 1][0] + a[i - 1][1] === x[0]);

function regionEnd(index, e) {
  if (!e.usize) return e.offset + 1;
  const ext = extentsOf(e);
  return ext[ext.length - 1][0] + ext[ext.length - 1][1];
}

/** Picked files whose bytes overlap another picked file's (two names for one extent). */
function overlapping(files) {
  const sorted = [...files].sort((a, b) => a.entry.offset - b.entry.offset);
  const alone = new Set();
  let cluster = [];
  let end = -1;
  const close = () => {
    if (cluster.length > 1) for (const f of cluster) alone.add(f);
    cluster = [];
  };
  for (const f of sorted) {
    if (f.entry.offset >= end) close();
    cluster.push(f);
    end = Math.max(end, f.regionEnd);
  }
  close();
  return alone;
}

export const isoFormat = {
  kind: "iso",

  /** Can `head` (the first bytes, up to 64 KB) or the name be an ISO image? */
  sniff(head, name) {
    const id = head.length >= FIRST_DESCRIPTOR + 6 ? ascii(head, FIRST_DESCRIPTOR + 1, 5) : "";
    return id === "CD001" || id === "BEA01" || /\.iso$/i.test(name || "");
  },

  readIndex,

  indexFromRaw(raw) {
    return { kind: "iso", entries: raw.entries, size: raw.size, names: raw.names, udf: raw.udf, raw };
  },

  isDir,
  isLocked: () => false,

  unsupported(e) {
    if (isDir(e) || e.link != null || e.special) return null;
    if (e.interleaved) return "recorded in interleaved mode, which LinkUnzip can't read";
    return null;
  },

  /** Links and device files are listed and left out: making them needs the file system's own. */
  leftOut(e) {
    if (isDir(e)) return null;
    if (e.link != null) return "a symbolic link";
    return e.special || null;
  },

  unsupportedShort(e) {
    if (isDir(e)) return null;
    if (e.link != null) return "link";
    if (e.special) return "special file";
    if (e.interleaved) return "interleaved";
    return null;
  },

  encryption: () => null,

  /** One extent: its bytes are a plain range of the image. */
  storedAsIs: (e) => !isDir(e) && !e.extents && e.link == null && !e.special && !e.interleaved,
  /** A drop carries on from the next byte, as long as the next byte is the next of the image. */
  carriesOn: (e) => contiguous(e),

  regionEnd,

  checkFile(index, e) {
    if (e.badName) return { problem: e.badName };
    const ext = extentsOf(e);
    for (let i = 1; i < ext.length; i++) {
      if (ext[i][0] < ext[i - 1][0] + ext[i - 1][1]) return { problem: "its extents are out of order or overlap (corrupt or hostile image)" };
    }
    const end = regionEnd(index, e);
    if (e.offset < 0 || end > index.size) return { problem: "its data lies past the end of the image (corrupt or hostile image)" };
    return { regionEnd: end };
  },

  /** Two names may share one extent in an ISO (it saves space): nothing to refuse here. */
  checkFiles() {},

  /**
   * Neighbouring files in spans, as zips. A file whose bytes overlap another picked file's (a
   * shared extent) gets a span of its own, since a span reads forward only. Empty files need no
   * bytes and ride along with the first span.
   */
  units(files, jobs) {
    const empty = files.filter((f) => !f.entry.usize);
    const data = files.filter((f) => f.entry.usize);
    const alone = overlapping(data);
    const spans = splitSpans(
      data.filter((f) => !alone.has(f)),
      jobs,
    );
    for (const f of alone) spans.push({ files: [f], start: f.entry.offset, end: f.regionEnd - 1 });
    spans.sort((a, b) => a.start - b.start);
    if (empty.length) {
      if (spans.length) spans[0].files.push(...empty);
      else spans.push({ files: empty, start: empty[0].entry.offset, end: empty[0].entry.offset });
    }
    return spans;
  },

  checkPassword: async () => {},

  /** `reader` is at the entry's region: move to its first byte. Nothing to decrypt. */
  async openEntry(reader, e) {
    if (e.usize) await reader.skipTo(extentsOf(e)[0][0]);
    return null;
  },

  /** The file's bytes, extent after extent, from `from` bytes in (a carry-on after a drop). */
  async *chunks(reader, e, onData = () => {}, from = 0) {
    let done = 0;
    for (const [start, size] of extentsOf(e)) {
      if (from >= done + size) {
        done += size;
        continue;
      }
      const into = Math.max(0, from - done);
      await reader.skipTo(start + into);
      let left = size - into;
      while (left > 0) {
        const c = await reader.next(Math.min(left, CHUNK));
        left -= c.length;
        onData(c.length);
        yield c;
      }
      done += size;
    }
  },

  checkEnd(e, size) {
    if (size !== e.usize) throw failed(`size mismatch: the entry says ${e.usize} bytes, the data gave ${size}`);
  },

  /**
   * The entry's bytes as a stream (viewer, preview worker), fetched from the first byte wanted:
   * `skip` leaves out the first bytes, `limit` stops after that many. Read to its end from the
   * start, the size is checked.
   */
  body(src, e, password, { skip = 0, limit = Infinity, signal, onData = () => {} } = {}) {
    let reader = null;
    let gen = null;
    let size = skip;
    let sent = 0;
    const stop = () => {
      gen?.return();
      reader?.cancel();
    };
    return new ReadableStream({
      async pull(controller) {
        try {
          if (!gen) {
            if (!e.usize || skip >= e.usize || limit <= 0) {
              if (!e.usize) isoFormat.checkEnd(e, 0);
              return controller.close();
            }
            // Start in the extent that holds byte `skip`, and stop where `limit` is reached.
            let done = 0;
            let from = -1;
            let to = 0;
            for (const [start, len] of extentsOf(e)) {
              if (skip < done + len && from < 0) from = start + (skip - done);
              if (skip + limit <= done + len) {
                to = start + (skip + limit - done);
                break;
              }
              to = start + len;
              done += len;
            }
            const resp = await src.openRange(from, to - 1, signal);
            reader = new ByteReader(resp.body, from, onData);
            gen = isoFormat.chunks(reader, e, () => {}, skip);
          }
          const r = await gen.next();
          if (r.done) {
            if (skip === 0) isoFormat.checkEnd(e, size);
            return controller.close();
          }
          size += r.value.length;
          let part = r.value;
          if (sent + part.length >= limit) {
            part = part.subarray(0, limit - sent);
            controller.enqueue(part);
            controller.close();
            return stop();
          }
          sent += part.length;
          controller.enqueue(part);
        } catch (err) {
          stop();
          controller.error(err);
        }
      },
      cancel: stop,
    });
  },

  /** Where a stored entry's data starts in `src`. */
  dataStart: async (src, e) => e.offset,
};
