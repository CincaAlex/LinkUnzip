// Reading tar archives: the header parser (shared with the one-pass reader in tar-pass.js) and
// the tar format object, which reads the index with Range requests by hopping from header to
// header. A tar has no index of its own: every file is a 512-byte header followed by its data,
// rounded up to 512 bytes. The windows read for the index start at 256 KB and grow (up to 8 MB)
// while they keep holding several headers, so many small files cost few requests; when the
// files are big the windows shrink again, so a header costs a small request.
//
// Handled: ustar and old v7 headers (the header checksum is checked), GNU base-256 sizes, GNU
// long names and link names (L/K), PAX extended headers (x) and global ones (g) for path,
// linkpath, size and mtime, GNU and PAX sparse files (listed, not extracted), symbolic and hard
// links, device files and FIFOs (listed and left out: never written, but they don't stop an
// extraction). The archive ends at two zero blocks or at the end of the file.
//
// A tar has no checksum for its files: only the size is checked after extraction.
//
// NVIDIA DALI's sidecar index (x.idx next to x.tar) gives the whole list in one request; each
// file is then checked against its real header when it is extracted (checkHeaderAt).

import { coded, failed } from "./errors.js";
import { splitSpans } from "./plan.js";
import { ByteReader } from "./source.js";
import { looksLikeHtml } from "./zip.js";

export const BLOCK = 512;
const START_WINDOW = 256 * 1024;
const MAX_WINDOW = 8 * 1024 * 1024;
const MIN_WINDOW = 8 * 1024;
/** A window holding at least this many headers grows; one holding at most one shrinks. */
const DENSE = 8;
/** Long names, link names and PAX headers bigger than this are refused. */
const MAX_EXTENSION = 1024 * 1024;
/** Old GNU sparse files: more extension blocks than this is a hostile archive. */
const MAX_SPARSE_BLOCKS = 100_000;
/** A browser tab can hold a big file list, but not an unlimited one. */
const MAX_ENTRIES = 3_000_000;
const CHUNK = 1 << 20;

const utf8 = new TextDecoder("utf-8", { fatal: true });
const latin1 = new TextDecoder("latin1");

/** The data of `size` bytes rounded up to whole blocks. */
export const padded = (size) => Math.ceil(size / BLOCK) * BLOCK;

/** Every byte of `b` is zero. */
export function isZeroBlock(b) {
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false;
  return true;
}

function decodeText(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    return latin1.decode(bytes);
  }
}

/** A NUL-terminated field as text. */
function field(b, at, len) {
  let end = at;
  while (end < at + len && b[end] !== 0) end++;
  return decodeText(b.subarray(at, end));
}

/**
 * A numeric field: octal digits (with spaces or NULs around them), or GNU's base-256 form when
 * the first byte has its top bit set. A negative base-256 number is refused.
 */
export function parseNumber(b, at, len, what) {
  const first = b[at];
  if (first & 0x80) {
    if (first === 0xff) throw failed(`a tar header has a negative ${what} (corrupt or hostile archive)`);
    let v = BigInt(first & 0x7f);
    for (let i = 1; i < len; i++) v = (v << 8n) | BigInt(b[at + i]);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw failed(`a tar header has a ${what} too large to handle`);
    return Number(v);
  }
  let i = at;
  const end = at + len;
  while (i < end && (b[i] === 0x20 || b[i] === 0)) i++;
  let v = 0;
  let digits = 0;
  for (; i < end; i++) {
    const c = b[i];
    if (c === 0 || c === 0x20) break;
    if (c < 0x30 || c > 0x37) throw failed(`a tar header has a ${what} that isn't a number (corrupt archive)`);
    v = v * 8 + (c - 0x30);
    digits += 1;
  }
  for (; i < end; i++) if (b[i] !== 0 && b[i] !== 0x20) throw failed(`a tar header has a ${what} that isn't a number (corrupt archive)`);
  return digits ? v : 0;
}

/** Does the header's checksum match (as unsigned bytes, or as signed bytes like some old tars)? */
export function checksumOk(b) {
  let stored;
  try {
    stored = parseNumber(b, 148, 8, "checksum");
  } catch {
    return false;
  }
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const c = i >= 148 && i < 156 ? 0x20 : b[i];
    unsigned += c;
    signed += c > 127 ? c - 256 : c;
  }
  return stored === unsigned || stored === signed;
}

/**
 * PAX records (`<length> <key>=<value>\n`) as a Map. A record whose length runs past the data,
 * or that isn't shaped like one, makes the archive corrupt.
 */
export function parsePax(data) {
  const out = new Map();
  let at = 0;
  while (at < data.length) {
    if (data[at] === 0) break; // padding some writers leave
    let len = 0;
    let i = at;
    while (i < data.length && data[i] >= 0x30 && data[i] <= 0x39 && i - at < 16) len = len * 10 + (data[i++] - 0x30);
    if (i === at || data[i] !== 0x20) throw failed("a PAX header record is malformed (corrupt archive)");
    if (len <= i - at + 1 || at + len > data.length) throw failed("a PAX header record runs past the end of its header (corrupt or hostile archive)");
    if (data[at + len - 1] !== 0x0a) throw failed("a PAX header record doesn't end with a newline (corrupt archive)");
    const rec = data.subarray(i + 1, at + len - 1);
    const eq = rec.indexOf(0x3d);
    if (eq <= 0) throw failed("a PAX header record has no key (corrupt archive)");
    out.set(decodeText(rec.subarray(0, eq)), decodeText(rec.subarray(eq + 1)));
    at += len;
  }
  return out;
}

function paxSize(v, what) {
  if (!/^\d{1,16}$/.test(v) || Number(v) > Number.MAX_SAFE_INTEGER) throw failed(`a PAX header has an invalid ${what} (corrupt or hostile archive)`);
  return Number(v);
}

function paxTime(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) : null;
}

/** `./a/b` -> `a/b`; a folder's name ends with `/`. Unsafe names stay as they are (plan.js refuses them). */
function cleanName(name, dir) {
  while (name.startsWith("./")) name = name.slice(2);
  if (name === "." || name === "") return "";
  if (dir && !name.endsWith("/")) name += "/";
  return name;
}

const TYPE_NAMES = { M: "continues from another tar volume" };

/**
 * Tar headers read one block at a time, in order. Extension headers (long names, PAX) apply to
 * the header after them; global PAX headers to every header after them. `header(block, at)`
 * returns one of:
 *   {kind: "zero"}                              an all-zero block (the end, when two follow)
 *   {kind: "ext", type, size}                   read `size` bytes of data and give them to extension()
 *   {kind: "entry", entry, dataSize, sparseExt} an entry; `sparseExt`: old GNU sparse blocks follow
 *   {kind: "skip", dataSize}                    a volume label or the archive's own root folder
 */
export class TarHeaders {
  constructor() {
    this.global = new Map();
    this.reset();
  }

  reset() {
    this.longName = null;
    this.longLink = null;
    this.pax = null;
  }

  header(b, at) {
    if (isZeroBlock(b)) return { kind: "zero" };
    if (!checksumOk(b)) throw Object.assign(failed(`the tar header at byte ${at} has a wrong checksum (corrupt archive)`), { notHeader: true });
    const type = String.fromCharCode(b[156] || 0x30);
    const size = parseNumber(b, 124, 12, "size");
    if (type === "L" || type === "K" || type === "x" || type === "g" || type === "X") {
      if (size > MAX_EXTENSION) throw failed(`the tar header at byte ${at} announces ${size} bytes of names or attributes (corrupt or hostile archive)`);
      return { kind: "ext", type, size };
    }
    const magic = latin1.decode(b.subarray(257, 263));
    const posix = magic === "ustar\0";
    let name = field(b, 0, 100);
    if (posix) {
      const prefix = field(b, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const pax = this.pax || new Map();
    const has = (k) => pax.has(k);
    name = has("GNU.sparse.name") ? pax.get("GNU.sparse.name") : has("path") ? pax.get("path") : (this.longName ?? name);
    const link = has("linkpath") ? pax.get("linkpath") : (this.longLink ?? field(b, 157, 100));
    const dataSize = has("size") ? paxSize(pax.get("size"), "size") : size;
    let mtime = has("mtime") ? paxTime(pax.get("mtime")) : this.global.has("mtime") ? paxTime(this.global.get("mtime")) : null;
    if (mtime == null) mtime = parseNumber(b, 136, 12, "time") * 1000;
    const sparsePax = [...pax.keys()].some((k) => k.startsWith("GNU.sparse."));
    const sparseExt = type === "S" && b[482] !== 0;
    this.reset();

    if (type === "V") return { kind: "skip", dataSize };
    let kind = "file";
    let why = null;
    if (type === "5" || type === "D") kind = "dir";
    else if (type === "1") kind = "hardlink";
    else if (type === "2") kind = "symlink";
    else if (type === "3" || type === "4") kind = "device";
    else if (type === "6") kind = "fifo";
    else if (type === "S" || sparsePax) kind = "sparse";
    else if (type === "0" || type === "7") kind = name.endsWith("/") && dataSize === 0 ? "dir" : "file";
    else {
      kind = "other";
      why = TYPE_NAMES[type] || `tar entry type ${JSON.stringify(type)}`;
    }
    name = cleanName(name, kind === "dir");
    if (!name) return { kind: "skip", dataSize }; // the archive's own root folder ("./")
    const entry = { name, type: kind, csize: dataSize, usize: kind === "file" ? dataSize : 0, crc: null, mtime };
    if (kind === "sparse") {
      const real = pax.get("GNU.sparse.realsize") ?? pax.get("GNU.sparse.size");
      entry.usize = real != null ? paxSize(real, "sparse size") : type === "S" ? parseNumber(b, 483, 12, "sparse size") : dataSize;
    }
    if (kind === "symlink" || kind === "hardlink") entry.link = link;
    if (why) entry.why = why;
    return { kind: "entry", entry, dataSize, sparseExt };
  }

  /** The data of an extension header that `header` announced. */
  extension(type, data) {
    if (type === "L") this.longName = field(data, 0, data.length);
    else if (type === "K") this.longLink = field(data, 0, data.length);
    else if (type === "g") for (const [k, v] of parsePax(data)) this.global.set(k, v);
    else {
      const pax = parsePax(data);
      this.pax = this.pax ? new Map([...this.pax, ...pax]) : pax;
    }
  }
}

/** Is there another old-GNU sparse block after this one? */
export const sparseContinues = (block) => block[504] !== 0;

// ------------------------------------------------------------------------------------------
// The index, with Range requests
// ------------------------------------------------------------------------------------------

function notTar(head, at, e) {
  if (at > 0 || !e.notHeader) return e;
  if (looksLikeHtml(null, head)) return coded("html_page", "the server sent a web page (HTML), not a tar file", { status: 206 });
  const hex = [...head.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  return coded("not_zip", `the file is not a tar archive (it starts with ${hex})`);
}

/** Where an entry's data goes in the index: an empty file keeps its header, so its region isn't empty. */
function place(entry, headerAt, dataStart) {
  if (entry.type === "file" && entry.usize === 0 && dataStart === headerAt + BLOCK) {
    entry.offset = headerAt;
    entry.pre = BLOCK;
  } else entry.offset = dataStart;
  return entry;
}

/**
 * Read the list of a tar archive from `src` by hopping from header to header.
 * `onProgress(scanned, size, count)` hears about the bytes looked through and the files found so far.
 */
export async function readIndex(src, { onProgress, signal } = {}) {
  const size = src.size;
  const parser = new TarHeaders();
  const entries = [];
  let win = START_WINDOW;
  let buf = null;
  let bufStart = 0;
  let headersInWindow = 0;

  /** The `len` bytes at `at`, from the current window or a new one starting there (null past the end). */
  const get = async (at, len) => {
    if (buf && at >= bufStart && at + len <= bufStart + buf.length) return buf.subarray(at - bufStart, at - bufStart + len);
    if (at + len > size) return null;
    if (signal?.aborted) throw signal.reason;
    if (buf) {
      if (headersInWindow >= DENSE) win = Math.min(MAX_WINDOW, win * 2);
      else if (headersInWindow <= 1) win = Math.max(MIN_WINDOW, win / 4);
    }
    headersInWindow = 0;
    const end = Math.min(size, at + Math.max(len, win));
    buf = await src.getBytes(at, end - 1);
    bufStart = at;
    return buf.subarray(0, len);
  };

  let pos = 0;
  while (pos + BLOCK <= size) {
    const block = await get(pos, BLOCK);
    let h;
    try {
      h = parser.header(block, pos);
    } catch (e) {
      throw notTar(block, pos, e);
    }
    headersInWindow += 1;
    if (h.kind === "zero") {
      const after = await get(pos + BLOCK, BLOCK);
      if (!after || isZeroBlock(after)) break;
      pos += BLOCK; // a lone zero block: some writers leave one
      continue;
    }
    if (h.kind === "ext") {
      const data = await get(pos + BLOCK, h.size);
      if (!data) throw failed(`the tar header at byte ${pos} runs past the end of the archive (truncated or hostile archive)`);
      parser.extension(h.type, data);
      pos += BLOCK + padded(h.size);
      continue;
    }
    let dataStart = pos + BLOCK;
    if (h.sparseExt) {
      for (let n = 0; ; n++) {
        if (n >= MAX_SPARSE_BLOCKS) throw failed("a sparse file has too many map blocks (corrupt or hostile archive)");
        const more = await get(dataStart, BLOCK);
        if (!more) throw failed("a sparse file's map runs past the end of the archive (truncated archive)");
        dataStart += BLOCK;
        if (!sparseContinues(more)) break;
      }
    }
    if (dataStart + h.dataSize > size) {
      const what = h.entry ? JSON.stringify(h.entry.name) : `the entry at byte ${pos}`;
      throw failed(`${what} says it holds ${h.dataSize} bytes, which runs past the end of the archive (truncated or hostile archive)`);
    }
    if (h.kind === "entry") {
      if (entries.length >= MAX_ENTRIES) throw coded("too_big", `the tar holds more than ${MAX_ENTRIES.toLocaleString("en-US")} files, too many to list in the browser. The LinkUnzip command line can handle it.`);
      entries.push(place(h.entry, pos, dataStart));
    }
    pos = dataStart + padded(h.dataSize);
    onProgress?.(Math.min(pos, size), size, entries.length);
  }
  if (pos < size && pos + BLOCK > size && !isZeroBlock((await get(pos, size - pos)) || new Uint8Array(0))) {
    throw failed("the tar ends inside a header (truncated archive)");
  }
  onProgress?.(size, size, entries.length);
  return { kind: "tar", entries, size, raw: { v: 1, size, entries: entries.map(toRaw) } };
}

const toRaw = (e) => [e.name, e.offset, e.csize, e.usize, e.mtime, e.type, e.link ?? null, e.why ?? null, e.pre ?? 0, e.sidecar ? 1 : 0];

function fromRaw(r) {
  const [name, offset, csize, usize, mtime, type, link, why, pre, sidecar] = r;
  const e = { name, offset, csize, usize, crc: null, mtime, type };
  if (link != null) e.link = link;
  if (why != null) e.why = why;
  if (pre) e.pre = pre;
  if (sidecar) e.sidecar = true;
  return e;
}

// ------------------------------------------------------------------------------------------
// NVIDIA DALI's sidecar index
// ------------------------------------------------------------------------------------------

/**
 * The entries of `x.tar` from DALI's `x.idx` (written by DALI's tools/wds2idx.py): a first line
 * `v1.2 <samples>`, then one line per sample of `<ext> <offset> <size> <name>` groups, where the
 * offset is where the file's data starts and the name is its full path in the tar. Every entry
 * keeps its header in its region (`pre`) so the extraction checks it (checkHeaderAt). Throws
 * for anything that doesn't fit the tar of `tarSize` bytes.
 */
export function indexFromDaliIdx(text, tarSize) {
  const lines = String(text).split(/\r?\n/);
  const head = (lines.shift() || "").trim().split(/\s+/);
  if (head[0] !== "v1.2" || head.length !== 2 || !/^\d+$/.test(head[1])) throw failed("the .idx file is not a DALI index (version v1.2)");
  const samples = Number(head[1]);
  const rows = lines.filter((l) => l.trim());
  if (rows.length !== samples) throw failed(`the DALI index says it lists ${samples} samples but has ${rows.length}`);
  const entries = [];
  for (const row of rows) {
    const t = row.trim().split(/\s+/);
    if (t.length % 4) throw failed("a line of the DALI index isn't made of <ext> <offset> <size> <name> groups");
    for (let i = 0; i < t.length; i += 4) {
      const [, off, len, name] = t.slice(i, i + 4);
      if (!/^\d{1,16}$/.test(off) || !/^\d{1,16}$/.test(len)) throw failed("the DALI index has an offset or size that isn't a number");
      const offset = Number(off);
      const usize = Number(len);
      if (offset % BLOCK || offset < BLOCK || offset + usize > tarSize) throw failed(`the DALI index places ${JSON.stringify(name)} outside the tar (it doesn't belong to this file)`);
      entries.push({ name: cleanName(name, false), offset: offset - BLOCK, pre: BLOCK, sidecar: true, csize: usize, usize, crc: null, mtime: null, type: "file" });
    }
  }
  entries.sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1];
    if (entries[i].offset < prev.offset + BLOCK + prev.usize) throw failed(`the DALI index has ${JSON.stringify(prev.name)} and ${JSON.stringify(entries[i].name)} overlapping (corrupt index)`);
  }
  return { kind: "tar", entries, size: tarSize, sidecar: true, raw: { v: 1, size: tarSize, sidecar: true, entries: entries.map(toRaw) } };
}

const asciiOnly = (s) => /^[\x20-\x7e]*$/.test(s);

/**
 * `block` is the header right before `entry`'s data: its checksum must be right, and for an
 * entry from a sidecar index its type, size and name must be the ones the index gives.
 */
export function checkHeaderBlock(block, entry) {
  if (!checksumOk(block)) throw failed(`the tar header of ${JSON.stringify(entry.name)} has a wrong checksum (corrupt archive, or the index doesn't match it)`);
  if (!entry.sidecar) return;
  const type = String.fromCharCode(block[156] || 0x30);
  if (type !== "0" && type !== "7") throw failed(`${JSON.stringify(entry.name)}: the tar has no file there (the index doesn't match the tar)`);
  const size = parseNumber(block, 124, 12, "size");
  // A size over 8 GB or a long name is in an extension header before this one: not checked here.
  const sizeKnown = block[124] & 0x80 || size < 8 ** 11 - 1;
  if (sizeKnown && size !== entry.usize) throw failed(`${JSON.stringify(entry.name)}: the tar says ${size} bytes, the index ${entry.usize} (the index doesn't match the tar)`);
  let name = field(block, 0, 100);
  if (latin1.decode(block.subarray(257, 263)) === "ustar\0") {
    const prefix = field(block, 345, 155);
    if (prefix) name = `${prefix}/${name}`;
  }
  name = cleanName(name, false);
  const fits = asciiOnly(entry.name) && entry.name.length <= 100;
  if (name !== entry.name && fits) throw failed(`the tar has ${JSON.stringify(name)} where the index says ${JSON.stringify(entry.name)} (the index doesn't match the tar)`);
}

/** `reader` is at `entry`'s header (entry.offset, for entries that keep it): read and check it. */
export async function checkHeaderAt(reader, entry) {
  checkHeaderBlock(await reader.readExact(BLOCK), entry);
}

// ------------------------------------------------------------------------------------------
// The format object
// ------------------------------------------------------------------------------------------

const dataStartOf = (e) => e.offset + (e.pre || 0);
const regionEndOf = (e) => dataStartOf(e) + e.usize;

const UNSUPPORTED = { sparse: "sparse file" };
const LEFT_OUT = { symlink: "a symbolic link", hardlink: "a hard link", device: "a device file", fifo: "a FIFO" };
const SHORT = { symlink: "link", hardlink: "link", device: "special", fifo: "special", sparse: "sparse" };

/** Why a tar entry is listed but never written (links, devices, FIFOs), or null. */
export const leftOutReason = (e) => LEFT_OUT[e.type] || null;
/** Why a tar entry can't be extracted (sparse files, unknown types), or null. */
export const unsupportedReason = (e) => UNSUPPORTED[e.type] || e.why || null;

/** The data of a file stored as is, chunk by chunk, starting `from` bytes in (the reader is there). */
async function* storedChunks(reader, entry, onData = () => {}, from = 0) {
  let left = entry.usize - from;
  while (left > 0) {
    const c = await reader.next(Math.min(left, CHUNK));
    left -= c.length;
    onData(c.length);
    yield c;
  }
}

function checkSize(entry, size) {
  if (size !== entry.usize) throw failed(`size mismatch: the tar says ${entry.usize} bytes, the data gave ${size}`);
}

export const tarFormat = {
  kind: "tar",

  readIndex,

  indexFromRaw(raw) {
    const entries = raw.entries.map(fromRaw);
    return { kind: "tar", entries, size: raw.size, sidecar: Boolean(raw.sidecar), raw };
  },

  isDir: (e) => e.type === "dir",
  isLocked: () => false,
  unsupported: unsupportedReason,
  /** Links, devices and FIFOs are listed and left out: making them needs the file system's own. */
  leftOut: leftOutReason,
  unsupportedShort: (e) => SHORT[e.type] || (e.why ? "unsupported" : null),
  encryption: () => null,
  storedAsIs: (e) => e.type === "file",
  carriesOn: () => true,

  regionEnd: (index, e) => regionEndOf(e),

  checkFile(index, e) {
    const end = regionEndOf(e);
    if (index.size != null && end > index.size) return { problem: "its data runs past the end of the archive (truncated or hostile archive)" };
    return { regionEnd: end };
  },

  checkFiles(files) {
    for (let i = 1; i < files.length; i++) {
      const a = files[i - 1];
      if (files[i].entry.offset < a.regionEnd) {
        throw failed(`${JSON.stringify(a.entry.name)} and ${JSON.stringify(files[i].entry.name)} share data in the archive (hostile archive)`);
      }
    }
  },

  units: (files, jobs) => splitSpans(files, jobs),

  async checkPassword() {},

  /** Move to the entry's data; an entry that keeps its header has it checked on the way. */
  async openEntry(reader, entry) {
    await reader.skipTo(entry.offset);
    if (entry.pre) await checkHeaderAt(reader, entry);
    return null;
  },

  chunks: storedChunks,

  checkEnd: (entry, size) => checkSize(entry, size),

  /** The entry's bytes as a stream (viewer, preview worker), checked for size when read to the end. */
  body(src, entry, password, { skip = 0, limit = Infinity, signal, onData = () => {} } = {}) {
    const start = Math.min(skip, entry.usize);
    let reader = null;
    let gen = null;
    let sent = 0;
    let size = start;
    const stop = () => {
      gen?.return();
      reader?.cancel();
    };
    return new ReadableStream({
      async pull(controller) {
        try {
          if (!gen) {
            // A file that keeps its header is read from there, so the header gets checked.
            const from = entry.pre ? entry.offset : entry.offset + start;
            const resp = await src.openRange(from, Math.max(from, regionEndOf(entry) - 1), signal);
            reader = new ByteReader(resp.body, from, onData);
            if (entry.pre) {
              await tarFormat.openEntry(reader, entry);
              await reader.skip(start);
            }
            gen = storedChunks(reader, entry, () => {}, start);
          }
          const r = await gen.next();
          if (r.done) {
            checkSize(entry, size);
            controller.close();
            return stop();
          }
          size += r.value.length;
          if (sent + r.value.length >= limit) {
            controller.enqueue(r.value.subarray(0, limit - sent));
            controller.close();
            return stop();
          }
          sent += r.value.length;
          controller.enqueue(r.value);
        } catch (e) {
          controller.error(e);
        }
      },
      cancel: stop,
    });
  },

  /** Where the entry's data starts; an entry from a sidecar index has its header checked first. */
  async dataStart(src, entry) {
    if (entry.sidecar) checkHeaderBlock(await src.getBytes(entry.offset, entry.offset + BLOCK - 1), entry);
    return dataStartOf(entry);
  },
};
