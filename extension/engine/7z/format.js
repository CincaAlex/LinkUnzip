// The 7z format as the rest of the engine sees it (archive.js lists the members). The index is
// read from the start header, the header it points to and, usually, the packed ("encoded")
// header inside that (header.js); the data is read folder by folder (folder.js).
//
// A folder is one block of packed data and a chain of coders. Its files sit one after the other
// in its output, so a file of a solid folder is read by decoding the folder from its first byte
// and dropping everything before the file. Every picked folder is one span (one Range request);
// neighbouring single-file folders are grouped like zip entries. A dropped connection opens the
// folder again from its start (files already written stay; Resume skips them).
//
// Entries carry their folder's description (`fd`: coders, properties, packed streams, sizes),
// so a single entry handed to the viewer can be read without the index.

import { crc32 } from "../crc32.js";
import { coded, failed } from "../errors.js";
import { splitSpans } from "../plan.js";
import { ByteReader } from "../source.js";
import { looksLikeHtml } from "../zip.js";
import { sevenZipKey } from "./aes.js";
import { Cursor, ID, START_HEADER_SIZE, parseStartHeader, readHeader, readStreamsInfo } from "./header.js";
import { METHOD, folderProblem, hasAes, methodName, openFolder, packFromBytes, packFromReader, packFromSource } from "./folder.js";

/** The header as stored, and as unpacked: more is refused. */
const MAX_HEADER = 64 << 20;
const MAX_UNPACKED_HEADER = 256 << 20;
/** An encoded header may hold another encoded header this many times. */
const MAX_HEADER_DEPTH = 4;
/** Folders with several packed streams and no way to fetch them apart are read into memory up to this. */
const MAX_BUFFERED_PACKS = 64 << 20;
/** A password is tried on this much of a folder's output, unless its first file is shorter. */
const PASSWORD_PROBE = 64 << 10;
const PASSWORD_PROBE_FILE = 4 << 20;
const CHUNK = 1 << 20;
const RAW_VERSION = 1;

const hex = (n) => n.toString(16).padStart(8, "0");

const needed = () => coded("password_needed", "This archive is password-protected.", { detail: "the 7z folder is encrypted with AES-256" });
const wrong = (detail) => coded("password_wrong", "The password doesn't fit this archive.", { detail });

/** A decoding failure inside an encrypted folder is, almost always, the wrong password. */
function lockedError(err, fd) {
  if (fd?.aes && err?.code === "failed") return wrong(`decoding the encrypted data failed: ${err.message}`);
  return err;
}

// ------------------------------------------------------------------------------------------
// The index
// ------------------------------------------------------------------------------------------

/** AES keys for the folder's AES coders (`password_needed` without a password). */
async function keysFor(folder, password) {
  const keys = new Map();
  for (const cd of folder.coders) {
    if (cd.id !== METHOD.aes) continue;
    if (!password) throw needed();
    const props = new Uint8Array(cd.props.length / 2);
    for (let i = 0; i < props.length; i++) props[i] = parseInt(cd.props.substr(2 * i, 2), 16);
    keys.set(cd, await sevenZipKey(props, password));
  }
  return keys;
}

/** Decode a whole folder into memory (headers only; they're small). */
async function decodeToMemory(folder, packs, keys) {
  const fr = openFolder(folder, packs, keys);
  const parts = [];
  let total = 0;
  for (;;) {
    const c = await fr.read(CHUNK);
    if (c === null) break;
    parts.push(c);
    total += c.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The folders of an encoded header, positioned in the file. */
function placeFolders(folders) {
  for (const f of folders) f.packStarts = f.packStarts.map((p) => p + START_HEADER_SIZE);
}

/**
 * Read the index of a .7z (one file or the parts of a cut one as a MultiSource). `opts.password`
 * opens archives whose file list is encrypted (7-Zip's "Encrypt file names").
 */
async function readIndex(src, { onProgress, password = null } = {}) {
  const size = src.size;
  if (size < START_HEADER_SIZE) throw failed(`the file is only ${size} bytes: too small to be a 7z archive`);
  const head = await src.getBytes(0, START_HEADER_SIZE - 1);
  if (looksLikeHtml(null, head)) throw coded("html_page", "the server sent a web page (HTML), not a 7z file", { status: 206 });
  const sh = parseStartHeader(head, size);
  if (sh.empty) return build({ v: RAW_VERSION, folders: [], files: [] });
  if (sh.nextSize > MAX_HEADER) {
    throw coded("too_big", `the 7z archive's index is ${Math.round(sh.nextSize / 1048576)} MB, too big to read in the browser.`);
  }
  const at = START_HEADER_SIZE + sh.nextOffset;
  let received = 0;
  onProgress?.(0, sh.nextSize);
  let bytes = await src.getBytes(at, at + sh.nextSize - 1, (n) => {
    received += n;
    onProgress?.(received, sh.nextSize);
  });
  if (crc32(0, bytes) !== sh.nextCrc) throw failed("the 7z header's CRC-32 doesn't match (corrupt archive)");

  let encryptedList = false;
  // Data decrypted with the wrong password may still unpack (AES has no check of its own):
  // then the header it gives makes no sense, which is the wrong password too.
  let afterAes = false;
  for (let depth = 0; ; depth++) {
    try {
      const c = new Cursor(bytes);
      const id = c.number();
      if (id === ID.header) {
        const { folders, files } = readHeader(c, sh.nextOffset);
        if (c.left) throw failed("the 7z header is corrupt (bytes after its end)");
        placeFolders(folders);
        return build(toRaw(folders, files, encryptedList));
      }
      if (id !== ID.encodedHeader) throw failed(`the 7z header is corrupt (it starts with property ${id})`);
      if (depth >= MAX_HEADER_DEPTH) throw failed("the 7z header is packed inside itself too many times (corrupt or hostile archive)");
      const si = readStreamsInfo(c, sh.nextOffset);
      if (si.folders.length !== 1) throw failed("the 7z header is corrupt (its packed form has more than one folder)");
      placeFolders(si.folders);
      const f = si.folders[0];
      const problem = folderProblem(f);
      if (problem) throw failed(`the 7z header is packed with ${problem.replace("compression method ", "")}, which LinkUnzip can't read`);
      if (f.size > MAX_UNPACKED_HEADER) throw coded("too_big", `the 7z archive's index unpacks to ${Math.round(f.size / 1048576)} MB, too big to read in the browser.`);
      const packedTotal = f.packSizes.reduce((s, n) => s + n, 0);
      if (packedTotal > MAX_HEADER) throw coded("too_big", "the 7z archive's packed index is too big to read in the browser.");
      const aes = hasAes(f);
      if (aes) encryptedList = true;
      const keys = await keysFor(f, password);
      const packs = [];
      for (let j = 0; j < f.packStarts.length; j++) {
        const n = f.packSizes[j];
        packs.push(packFromBytes(n ? await src.getBytes(f.packStarts[j], f.packStarts[j] + n - 1) : new Uint8Array(0)));
      }
      try {
        bytes = await decodeToMemory(f, packs, keys);
        afterAes = aes;
        if (f.crc != null && crc32(0, bytes) !== f.crc) throw failed("the unpacked 7z header's CRC-32 doesn't match (corrupt archive)");
      } catch (e) {
        if (aes && e?.code === "failed") throw wrong(`the encrypted file list could not be read: ${e.message}`);
        throw e;
      }
    } catch (e) {
      if (afterAes && e?.code === "failed") throw wrong(`the decrypted file list makes no sense: ${e.message}`);
      throw e;
    }
  }
}

/** The parsed header in its cached form: JSON-safe, one array per file. */
function toRaw(folders, files, encryptedList) {
  return {
    v: RAW_VERSION,
    encryptedList,
    folders: folders.map((f) => ({
      coders: f.coders,
      bonds: f.bonds,
      packed: f.packed,
      main: f.main,
      firstIn: f.firstIn,
      unpackSizes: f.unpackSizes,
      size: f.size,
      crc: f.crc,
      packStarts: f.packStarts,
      packSizes: f.packSizes,
    })),
    files: files.map((x) => [x.name, x.dir ? 1 : 0, x.folder, x.pos, x.size, x.crc, x.mtime, x.attrib]),
  };
}

/** Entries and folder descriptions from the cached form. */
function build(raw) {
  if (raw.v !== RAW_VERSION) throw failed("the cached 7z index is from another version");
  const fds = raw.folders.map((f, index) => {
    const start = f.packStarts.length ? f.packStarts[0] : 0;
    const packedSize = f.packSizes.reduce((s, n) => s + n, 0);
    const end = f.packStarts.length ? f.packStarts[f.packStarts.length - 1] + f.packSizes[f.packSizes.length - 1] : start;
    const problem = folderProblem(f);
    const bad = problem ? f.coders.find((cd) => folderProblem({ coders: [cd] })) : null;
    return { ...f, index, start, end, packedSize, files: 0, firstSize: null, firstCrc: null, aes: hasAes(f), problem, problemShort: bad ? `method ${methodName(bad.id)}` : null };
  });
  const entries = [];
  for (const [rawName, dir, folder, pos, usize, crc, mtime, attrib] of raw.files) {
    let name = rawName;
    if (dir && !name.endsWith("/") && !name.endsWith("\\")) name += "/";
    const mode = attrib != null && attrib & 0x8000 ? attrib >>> 16 : null;
    const e = { name, dir: Boolean(dir), offset: 0, csize: 0, usize, crc, mtime, attrib, mode, symlink: mode != null && (mode & 0xf000) === 0xa000, folder, folderPos: pos, solid: false, fd: null };
    if (folder >= 0) {
      const fd = fds[folder];
      if (!fd) throw failed("the cached 7z index is corrupt");
      e.fd = fd;
      e.offset = fd.start;
      if (fd.files === 0) {
        fd.firstSize = usize;
        fd.firstCrc = crc;
      }
      fd.files += 1;
    }
    entries.push(e);
  }
  for (const e of entries) {
    if (!e.fd) continue;
    e.solid = e.fd.files > 1;
    e.csize = e.solid ? (e.fd.size ? Math.round((e.fd.packedSize * e.usize) / e.fd.size) : 0) : e.fd.packedSize;
  }
  return { kind: "7z", entries, folders: fds, raw };
}

// ------------------------------------------------------------------------------------------
// Reading a folder
// ------------------------------------------------------------------------------------------

/**
 * The folder of `e` opened at the reader (which stands at or before the folder's first packed
 * byte). Folders with several packed streams read the first from the reader and the others
 * with their own Range requests on `unit.src`; without a source they are read into memory.
 */
async function openFolderAt(reader, fd, password, unit) {
  const keys = await keysFor(fd, password);
  const count = (n) => (unit.onData ? unit.onData(n) : (unit.uncounted += n));
  const packs = [];
  if (fd.packStarts.length === 1) {
    packs.push(packFromReader(reader, fd.packStarts[0], fd.packSizes[0], count));
  } else if (unit.src) {
    packs.push(packFromReader(reader, fd.packStarts[0], fd.packSizes[0], count));
    for (let j = 1; j < fd.packStarts.length; j++) packs.push(packFromSource(unit.src, fd.packStarts[j], fd.packSizes[j], count, unit.signal));
  } else {
    if (fd.packedSize > MAX_BUFFERED_PACKS) throw failed("this 7z folder has several packed streams and is too big to read without separate requests");
    await reader.skipTo(fd.packStarts[0]);
    for (let j = 0; j < fd.packStarts.length; j++) {
      await reader.skipTo(fd.packStarts[j]);
      const b = await reader.readExact(fd.packSizes[j]);
      count(b.length);
      packs.push(packFromBytes(b));
    }
  }
  return { folder: fd.index, fd, fr: openFolder(fd, packs, keys) };
}

/** A unit's state: the folder open on the current request (opened by the first entry of it). */
const newUnit = (src = null, password = null, signal) => ({ src, password, signal, cur: null, onData: null, uncounted: 0 });

async function openEntry(reader, e, password, unit) {
  if (!e.fd) return { empty: true };
  unit = unit || newUnit();
  let cur = unit.cur;
  if (!cur || cur.folder !== e.folder || cur.fr.pos > e.folderPos) {
    cur?.fr.close();
    unit.cur = null;
    cur = await openFolderAt(reader, e.fd, password, unit);
    unit.cur = cur;
  }
  try {
    await cur.fr.skip(e.folderPos - cur.fr.pos);
  } catch (err) {
    throw lockedError(err, e.fd);
  }
  return { unit, cur };
}

async function* chunks(reader, e, onData = () => {}, from = 0, dec = null) {
  if (!dec || dec.empty) return;
  if (from) throw failed("internal: a 7z file can't go on from the middle");
  const { unit, cur } = dec;
  unit.onData = onData;
  if (unit.uncounted) {
    onData(unit.uncounted);
    unit.uncounted = 0;
  }
  try {
    let left = e.usize;
    while (left > 0) {
      const c = await cur.fr.read(Math.min(left, CHUNK));
      if (c === null) throw failed("the compressed data is corrupt (the folder ends inside a file)");
      left -= c.length;
      yield c;
    }
    // The folder's last file: its decoders have to end here too.
    if (e.folderPos + e.usize === e.fd.size) await cur.fr.finish();
  } catch (err) {
    throw lockedError(err, e.fd);
  } finally {
    unit.onData = null;
  }
}

function checkEnd(e, size, crc) {
  if (size !== e.usize) throw failed(`size mismatch: the entry says ${e.usize} bytes, the data gave ${size}`);
  if (e.crc != null && crc !== e.crc) {
    if (e.fd?.aes) throw wrong(`CRC-32 mismatch for ${JSON.stringify(e.name)} (expected ${hex(e.crc)}, got ${hex(crc)})`);
    throw failed(`CRC-32 mismatch (expected ${hex(e.crc)}, got ${hex(crc)}): the data is corrupt`);
  }
}

/** Where the request for a folder can stop: after its last packed stream, or after the first when the others come apart. */
const firstPackEnd = (fd) => fd.packStarts[0] + fd.packSizes[0];

/** The entry's bytes as a ReadableStream: its folder decoded from the start (viewer, preview). */
function body(src, e, password, { skip = 0, limit = Infinity, signal, onData = () => {} } = {}) {
  let reader = null;
  let unit = null;
  let gen = null;
  let crc = 0;
  let size = 0;
  let sent = 0;
  const stop = () => {
    gen?.return();
    unit?.cur?.fr.close();
    reader?.cancel();
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        if (!gen) {
          if (e.fd) {
            const fd = e.fd;
            const end = fd.packStarts.length > 1 ? firstPackEnd(fd) : fd.end;
            const resp = await src.openRange(fd.start, end - 1, signal);
            reader = new ByteReader(resp.body, fd.start, onData);
          }
          unit = newUnit(src, password, signal);
          gen = chunks(reader, e, () => {}, 0, await openEntry(reader, e, password, unit));
        }
        for (;;) {
          const r = await gen.next();
          if (r.done) {
            checkEnd(e, size, crc);
            controller.close();
            return stop();
          }
          crc = crc32(crc, r.value);
          const at = size;
          size += r.value.length;
          if (size <= skip) continue;
          let part = at < skip ? r.value.subarray(skip - at) : r.value;
          if (sent + part.length >= limit) {
            part = part.subarray(0, limit - sent);
            controller.enqueue(part);
            controller.close();
            return stop();
          }
          sent += part.length;
          controller.enqueue(part);
          return;
        }
      } catch (err) {
        controller.error(err);
        stop();
      }
    },
    cancel: stop,
  });
}

/** Try the password on the start of `e`'s folder before anything is written. */
async function checkPassword(src, e, password) {
  if (!e.fd?.aes) return;
  if (!password) throw needed();
  const fd = e.fd;
  const firstKnown = fd.firstCrc != null && fd.firstSize > 0 && fd.firstSize <= PASSWORD_PROBE_FILE;
  const want = firstKnown ? fd.firstSize : Math.min(fd.size, PASSWORD_PROBE);
  const end = fd.packStarts.length > 1 ? firstPackEnd(fd) : fd.end;
  const resp = await src.openRange(fd.start, end - 1);
  const reader = new ByteReader(resp.body, fd.start);
  const unit = newUnit(src, password);
  try {
    const cur = await openFolderAt(reader, fd, password, unit);
    let crc = 0;
    let left = want;
    while (left > 0) {
      const c = await cur.fr.read(Math.min(left, CHUNK));
      if (c === null) throw failed("the folder ends early");
      crc = crc32(crc, c);
      left -= c.length;
    }
    if (firstKnown && crc !== fd.firstCrc) throw wrong("the first file of the encrypted folder doesn't match its CRC-32");
  } catch (err) {
    throw lockedError(err, fd);
  } finally {
    unit.cur?.fr.close();
    reader.cancel();
  }
}

// ------------------------------------------------------------------------------------------
// Spans and the cost screen
// ------------------------------------------------------------------------------------------

/**
 * One span per folder with picked files (its files in folder order; every request for it starts
 * at the folder's first packed byte, `from`), single-file folders next to each other grouped
 * like zip entries. Empty files and folders need no data: they ride along at
 * the end of a span (or get a one-byte request of their own when nothing else is picked).
 */
function units(files, jobs, index) {
  const byFolder = new Map();
  const empties = [];
  for (const f of files) {
    if (!f.entry.fd) empties.push(f);
    else {
      const list = byFolder.get(f.entry.folder);
      if (list) list.push(f);
      else byFolder.set(f.entry.folder, [f]);
    }
  }
  const spans = [];
  const loose = [];
  for (const list of byFolder.values()) {
    const fd = list[0].entry.fd;
    if (fd.files === 1) {
      loose.push({ ...list[0], regionEnd: fd.end });
      continue;
    }
    list.sort((a, b) => a.entry.folderPos - b.entry.folderPos);
    spans.push({ files: list, start: fd.start, from: fd.start, end: fd.end - 1 });
  }
  loose.sort((a, b) => a.entry.offset - b.entry.offset);
  if (loose.length) spans.push(...splitSpans(loose, jobs));
  spans.sort((a, b) => a.start - b.start);
  if (empties.length) {
    if (spans.length) spans[spans.length - 1].files.push(...empties);
    else spans.push({ files: empties, start: 0, end: 0 });
  }
  return spans;
}

/**
 * The cost of the picked files, per folder: the folder's packed and unpacked size and the packed
 * bytes up to the end of the last picked file (in proportion to its position: LZMA has no index
 * inside a block, so it's an estimate). `files` are entries or `{entry}` records.
 */
export function costOf(index, files) {
  const per = new Map();
  for (const f of files) {
    const e = f.entry || f;
    if (!e.fd) continue;
    const c = per.get(e.folder) || { folder: e.folder, packedSize: e.fd.packedSize, unpackedSize: e.fd.size, needPacked: 0, files: 0, lastEnd: 0 };
    c.files += 1;
    c.lastEnd = Math.max(c.lastEnd, e.folderPos + e.usize);
    per.set(e.folder, c);
  }
  return [...per.values()]
    .sort((a, b) => a.folder - b.folder)
    .map(({ lastEnd, ...c }) => ({ ...c, needPacked: c.unpackedSize ? Math.min(c.packedSize, Math.ceil((c.packedSize * lastEnd) / c.unpackedSize)) : c.packedSize }));
}

const isStoredAsIs = (e) => {
  const fd = e.fd;
  return Boolean(fd && fd.files === 1 && fd.coders.length === 1 && fd.coders[0].id === METHOD.copy && fd.packSizes.length === 1 && fd.packSizes[0] === e.usize);
};

export const sevenZipFormat = {
  kind: "7z",
  readIndex,
  indexFromRaw: build,

  isDir: (e) => e.dir,
  /** Symbolic links (a Unix mode in the attributes' high half) are listed but not written. */
  leftOut: (e) => (e.symlink ? "a symbolic link" : null),
  isLocked: (e) => Boolean(e.fd?.aes),
  unsupported: (e) => (e.dir ? null : e.fd?.problem || null),
  unsupportedShort: (e) => (e.dir ? null : e.fd?.problemShort || null),
  /** "AES-256" for files in an encrypted folder, else null. */
  encryption: (e) => (e.fd?.aes ? "AES-256" : null),
  /** A file stored on its own with the Copy method: its bytes are a plain range of the archive. */
  storedAsIs: isStoredAsIs,
  /** Decoding always starts at the folder's first byte, so a dropped connection starts over. */
  carriesOn: () => false,

  regionEnd: (index, e) => (e.fd ? e.fd.end : 0),
  checkFile: (index, e) => ({ regionEnd: e.fd ? e.fd.end : 0 }),
  /** Files of one folder share their data by design: nothing to check across them. */
  checkFiles() {},
  units,
  checkPassword,

  /** A span's state: the folder decoder of the current request, opened by its first entry. */
  openUnit: (reader, span, password, src = null, signal) => newUnit(src, password, signal),
  openEntry,
  chunks,
  checkEnd,
  body,
  /** Entries already carry their folder's description (`fd`), all body() needs. */
  previewEntry: (index, e) => e,
  /**
   * Folders of more than one file, for the cost screen (see costOf): `picked` is what the
   * picked files' own compressed sizes add up to, which `need` replaces in the download total.
   * `need` is a guess (`guess`): a 7z doesn't say where a file ends in the packed data, and files
   * that are nearly the same cost little after the first one, so the first costs more.
   */
  blocks(index, picked) {
    const solid = picked.filter((e) => e.fd?.files > 1);
    const own = new Map();
    for (const e of solid) own.set(e.folder, (own.get(e.folder) || 0) + e.csize);
    return costOf(index, solid).map((c) => ({ packed: c.packedSize, need: c.needPacked, files: c.files, picked: own.get(c.folder) || 0, guess: true }));
  },
  dataStart: async (src, e) => e.offset,
};
