// One pass over a zip, from its first byte to its last, for servers that can't send parts of a
// file: GitHub's "Download ZIP" builds the zip while it sends it, so the index at the end can't be
// read first. Same rules as the helper's src/stream.rs:
//
// * one connection; no file list, total size or preview before it starts;
// * entries are read from their local headers. One written "streaming style" (flag bit 3) has its
//   sizes in a data descriptor after the data: a deflate one is inflated until its own end marker
//   (pako's inflater says where that is; the browser's DecompressionStream can't), a stored one
//   ends where a data descriptor matches the CRC-32 and size of everything read so far;
// * unsafe names are noticed when they arrive, so files before them may already be written;
// * a dropped connection starts the download again from the first byte and skips what is done;
// * at the end the central directory is read as well, and compared with what was extracted.

import { Inflate } from "../vendor/pako-inflate.js";
import { crc32 } from "./crc32.js";
import { checksCrc, parseAesExtra, realMethod } from "./crypto.js";
import { checkEnd, checkGrowth, decryptorFor, entryChunks } from "./entry.js";
import { coded, failed, transient } from "./errors.js";
import { Input, onePass, passEntry } from "./onepass.js";
import { LOCAL_SIG, METHOD_DEFLATE, METHOD_STORED, decodeName, isDir, isEncrypted, looksLikeHtml, parseCentralDirectory, u64, unsupportedReason, view } from "./zip.js";

const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const DESCRIPTOR_SIG = 0x08074b50;
const FLAG_DESCRIPTOR = 1 << 3;
/** A stored entry of unknown length is searched for its data descriptor this much at a time. */
const SCAN = 64 * 1024;
/** Input handed to the inflater at a time (what it doesn't use stays for the next entry). */
const INFLATE_IN = 64 * 1024;
const PROGRESS_MS = 250;
/** With no size to hold an entry to: more than this much output per input byte, past 1 GB, is a bomb. */
const MAX_RATIO = 1000;
const RATIO_FROM = 1 << 30;
/** A central directory bigger than this isn't compared at the end. */
const MAX_LISTING = 64 << 20;

const u32 = (b, o) => view(b).getUint32(o, true);

// ------------------------------------------------------------------------------------------
// Local headers and data descriptors
// ------------------------------------------------------------------------------------------

/** Sizes with ZIP64's 64-bit values where the 32-bit fields say 0xFFFFFFFF. */
function localSizes(extra, comp32, uncomp32) {
  const dv = view(extra);
  for (let pos = 0; pos + 4 <= extra.length; ) {
    const id = dv.getUint16(pos, true);
    const len = dv.getUint16(pos + 2, true);
    if (pos + 4 + len > extra.length) throw failed("extra field block is truncated");
    if (id === 0x0001) {
      let at = pos + 4;
      const end = at + len;
      let usize = uncomp32;
      let csize = comp32;
      if (uncomp32 === 0xffffffff && at + 8 <= end) {
        usize = u64(dv, at);
        at += 8;
      }
      if (comp32 === 0xffffffff && at + 8 <= end) csize = u64(dv, at);
      return { csize, usize, zip64: true };
    }
    pos += 4 + len;
  }
  return { csize: comp32, usize: uncomp32, zip64: false };
}

async function readHeader(input) {
  const offset = input.pos;
  const fixed = await input.readExact(30);
  const dv = view(fixed);
  const flags = dv.getUint16(6, true);
  const method = dv.getUint16(8, true);
  const comp32 = dv.getUint32(18, true);
  const uncomp32 = dv.getUint32(22, true);
  const name = await input.readExact(dv.getUint16(26, true));
  const extra = await input.readExact(dv.getUint16(28, true));
  let { csize, usize, zip64 } = localSizes(extra, comp32, uncomp32);
  const descriptor = (flags & FLAG_DESCRIPTOR) !== 0;
  // "Sizes follow the data" written as 0xFFFFFFFF placeholders: not real sizes.
  if (descriptor && !zip64 && (comp32 === 0xffffffff || uncomp32 === 0xffffffff)) {
    csize = 0;
    usize = 0;
  }
  const entry = {
    name: decodeName(name, flags),
    flags,
    method,
    crc: dv.getUint32(14, true),
    csize,
    usize,
    offset,
    time: dv.getUint16(10, true),
    date: dv.getUint16(12, true),
  };
  if (method === 99) entry.aes = parseAesExtra(extra);
  // Is the data's length known before reading it? A deflate stream says itself where it ends.
  let known = !descriptor;
  if (descriptor && realMethod(entry) === METHOD_STORED) known = csize !== 0;
  return { entry, descriptor, zip64, known };
}

/**
 * The data descriptor at the start of `bytes`, tried in the layouts writers use (with or without
 * its signature, 4- or 8-byte sizes): `{len, crc}` for the one whose sizes match, or null.
 */
function matchDescriptor(bytes, csize, usize, zip64) {
  const start = bytes.length >= 4 && u32(bytes, 0) === DESCRIPTOR_SIG ? 4 : 0;
  const dv = view(bytes);
  for (const width of zip64 ? [8, 4] : [4, 8]) {
    const need = start + 4 + 2 * width;
    if (bytes.length < need) continue;
    const c = width === 8 ? Number(dv.getBigUint64(start + 4, true)) : dv.getUint32(start + 4, true);
    const u = width === 8 ? Number(dv.getBigUint64(start + 12, true)) : dv.getUint32(start + 8, true);
    if (c === csize && u === usize) return { len: need, crc: dv.getUint32(start, true) };
  }
  return null;
}

async function readDescriptor(input, h, csize, usize) {
  const peeked = await input.peek(24);
  const d = matchDescriptor(peeked, csize, usize, h.zip64);
  if (d) {
    input.consume(d.len);
    return d.crc;
  }
  if (input.eof && peeked.length < 24) throw transient("the download ended before the entry's data descriptor");
  throw failed(`${h.entry.name}: the data descriptor does not match its data (corrupt archive)`);
}

// ------------------------------------------------------------------------------------------
// Entry data
// ------------------------------------------------------------------------------------------

/**
 * Read the entry's data from `input`, hand the uncompressed bytes to `write` (null: read past
 * them), check them. Leaves `input` at the next entry's header.
 */
async function readData(input, h, write, { password, signal }) {
  const { entry } = h;
  let crc = 0;
  let written = 0;
  const take = async (chunk) => {
    if (signal.aborted) throw signal.reason;
    written += chunk.length;
    crc = crc32(crc, chunk);
    if (write) await write(chunk);
  };

  let expected;
  if (h.known) {
    if (!write) {
      // Nothing to keep: no need to decrypt or inflate.
      await input.skip(entry.csize);
      if (h.descriptor) await readDescriptor(input, h, entry.csize, entry.usize);
      return { written: entry.usize };
    }
    const dec = await decryptorFor(input, entry, password);
    let consumed = 0;
    try {
      for await (const chunk of entryChunks(input, entry, (n) => (consumed += n), 0, dec)) {
        if (!h.descriptor) checkGrowth(entry, written + chunk.length);
        await take(chunk);
      }
    } catch (e) {
      // Padding after a complete deflate stream: what's left of the data is read past.
      if (!e.junk || dec) throw e;
      await input.skip(entry.csize - consumed);
    }
    expected = h.descriptor ? await readDescriptor(input, h, entry.csize, written) : entry.crc;
  } else if (realMethod(entry) === METHOD_DEFLATE) {
    const dec = await decryptorFor(input, entry, password);
    let consumed = await inflateToEnd(input, entry, take, dec);
    if (dec) {
      await dec.finish();
      consumed += dec.before + dec.after;
    }
    expected = await readDescriptor(input, h, consumed, written);
  } else {
    expected = await scanStored(input, h, take);
  }
  checkEnd(entry, written, crc, { crcWanted: expected, checkSize: !h.descriptor });
  return { written, crc: expected };
}

/**
 * A deflate stream of unknown length, inflated until its end marker. Returns its length. An
 * encrypted one (`dec`) is decrypted ahead of the inflater; what the inflater didn't use is
 * given back to the decryptor.
 */
async function inflateToEnd(input, entry, take, dec = null) {
  const inflater = new Inflate({ raw: true, chunkSize: 256 * 1024 });
  let out = [];
  inflater.onData = (c) => out.push(c);
  inflater.onEnd = () => {};
  let consumed = 0;
  let produced = 0;
  while (!inflater.ended) {
    const window = await input.peek(INFLATE_IN);
    if (!window.length) throw transient(`the download ended inside ${JSON.stringify(entry.name)}`);
    inflater.push(dec ? dec.decrypt(window) : window, false);
    if (inflater.err) throw failed(`the compressed data of this entry is corrupt (${inflater.msg || inflater.err})`);
    const used = inflater.ended ? window.length - inflater.strm.avail_in : window.length;
    if (dec) {
      dec.authenticate(window.subarray(0, used));
      if (used < window.length) dec.rewind(window.length - used);
    }
    input.consume(used);
    consumed += used;
    for (const c of out) {
      produced += c.length;
      if (produced > RATIO_FROM && produced > MAX_RATIO * consumed) {
        throw failed(`${JSON.stringify(entry.name)} expands more than ${MAX_RATIO} times (zip bomb or corrupt archive)`);
      }
      await take(c);
    }
    out = [];
  }
  return consumed;
}

/**
 * A stored entry whose length the header doesn't give: its data ends where a data descriptor
 * appears whose CRC-32 and both sizes match everything read so far (a match by chance is as
 * unlikely as a CRC-32 and two lengths agreeing at random). Returns that CRC-32.
 */
async function scanStored(input, h, take) {
  let total = 0;
  let crc = 0;
  for (;;) {
    const window = await input.peek(SCAN + 24);
    if (!window.length) throw transient(`the download ended inside the stored entry ${JSON.stringify(h.entry.name)}`);
    // A short window means the body ended, so every position has all the bytes it needs.
    const limit = window.length < SCAN + 24 ? window.length : SCAN;
    let found = null;
    for (let i = window.indexOf(0x50); i >= 0 && i < limit; i = window.indexOf(0x50, i + 1)) {
      if (i + 4 > window.length || u32(window, i) !== DESCRIPTOR_SIG) continue;
      const d = matchDescriptor(window.subarray(i), total + i, total + i, h.zip64);
      if (d && d.crc === crc32(crc, window.subarray(0, i))) {
        found = { at: i, len: d.len, crc: d.crc };
        break;
      }
    }
    const part = window.subarray(0, found ? found.at : limit);
    crc = crc32(crc, part);
    total += part.length;
    if (part.length) await take(part);
    if (found) {
      input.consume(found.at + found.len);
      return found.crc;
    }
    input.consume(limit);
    if (input.eof && !input.available) {
      throw transient(`the download ended before the end of the stored entry ${JSON.stringify(h.entry.name)} (or its data descriptor has no signature, which can't be found)`);
    }
  }
}

// ------------------------------------------------------------------------------------------
// The extraction
// ------------------------------------------------------------------------------------------

function notZip(head, contentType, at) {
  if (at > 0) return failed(`unexpected data at byte ${at} of the archive (corrupt archive?)`);
  if (!head.length) return coded("not_zip", "the server sent an empty response");
  if (looksLikeHtml(contentType, head)) return coded("html_page", "the server sent a web page (HTML), not a ZIP file");
  const hex = [...head.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  return coded("not_zip", `the response is not a ZIP file (it starts with ${hex})`);
}

/**
 * Extract the zip `open()` sends from its first byte (`{body, length, etag, lastModified,
 * contentType}`, see openWhole) into `sink`. Only entries `filter` selects are written. At the
 * end the zip's central directory is compared with what was extracted.
 */
export function streamExtract(opts) {
  return onePass({
    ...opts,
    read: pass,
    finish: (listing, state) => {
      const differs = listing ? compareListing(listing, state.extractedNames) : null;
      return { listing_checked: Boolean(differs), listing_differs: differs?.length || 0, listing_differs_sample: (differs || []).slice(0, 5) };
    },
  });
}

/** One pass: entry after entry until the central directory starts; then that directory. */
async function pass(input, contentType, ctx) {
  for (;;) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    const head = await input.peek(4);
    if (head.length < 4) {
      if (input.pos === 0) throw notZip(head, contentType, 0);
      throw transient("the download ended before the end of the archive");
    }
    const sig = u32(head, 0);
    if (sig === LOCAL_SIG) {
      await entry(input, ctx);
      continue;
    }
    if (sig === CENTRAL_SIG || sig === EOCD_SIG || sig === ZIP64_EOCD_SIG) return readListing(input).catch(() => null);
    throw notZip(await input.peek(64), contentType, input.pos);
  }
}

async function entry(input, ctx) {
  const h = await readHeader(input);
  const e = h.entry;
  const opts = { password: ctx.password, signal: ctx.signal };
  // An encrypted stored entry whose size comes after it: its end can't be searched for.
  const why = unsupportedReason(e) || (isEncrypted(e) && !h.known && realMethod(e) === METHOD_STORED ? "encrypted, with its size only after the data" : null);
  return passEntry(ctx, e, { dir: isDir(e), why, checkable: h.known && !h.descriptor, read: (write) => readData(input, h, write, opts) });
}

/** The central directory right after the entries, parsed (null when it's too big to compare). */
async function readListing(input) {
  const records = [];
  let bytes = 0;
  for (;;) {
    const head = await input.peek(46);
    if (head.length < 46 || u32(head, 0) !== CENTRAL_SIG) break;
    const dv = view(head);
    const len = 46 + dv.getUint16(28, true) + dv.getUint16(30, true) + dv.getUint16(32, true);
    bytes += len;
    if (bytes > MAX_LISTING) return null;
    records.push(await input.readExact(len));
  }
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const r of records) {
    all.set(r, at);
    at += r.length;
  }
  return parseCentralDirectory(all, records.length);
}

/**
 * Files whose size or CRC-32 differs from the central directory's, or that it doesn't list at
 * all: a zip that shows other files to tools that read its index.
 */
function compareListing(listing, extracted) {
  const listed = new Map(listing.map((e) => [e.name, e]));
  const differs = [];
  for (const [name, got] of extracted) {
    const l = listed.get(name);
    if (!l || l.usize !== got.usize || (checksCrc(l) && l.crc !== got.crc)) differs.push(name);
  }
  return differs;
}
