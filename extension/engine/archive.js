// The archive formats the engine reads, behind one interface. Everything after the index (the
// file list, search, sample, share links, the cost screen, the extraction, the sinks, resume)
// works on an entry list and asks the format object only what differs between formats.
//
// A format object has:
//   kind                          short name, kept in the index cache and the report
//   readIndex(src, opts)          the index: {kind, entries, raw, ...}; raw is what gets cached
//   indexFromRaw(raw)             a cached index parsed again
//   isDir(e), isLocked(e)         a folder; a file that needs the password
//   unsupported(e)                why LinkUnzip can't extract it, or null
//   unsupportedShort(e)           the same, short, for the file list
//   leftOut(e)                    optional: why e is listed but never written (a link), or null;
//                                 such entries don't stop an extraction
//   encryption(e)                 the kind of encryption the password opens, or null
//   storedAsIs(e)                 its bytes are a plain range of the archive (an inner archive)
//   carriesOn(e)                  a dropped connection can go on from the next byte
//   regionEnd(index, e)           where the bytes to fetch for e end
//   checkFile(index, e)           {problem} for a corrupt or hostile entry, else {regionEnd}
//   checkFiles(files)             throws for problems across the picked files
//   units(files, jobs, index)     the picked files as byte ranges to fetch: [{files, start, end}],
//                                 plus `from` when every request must start at the span's start
//   checkPassword(src, e, pw)     throws password_needed / password_wrong
//   openUnit(reader, unit, pw)    optional: a span read as one compressed block (7z solid);
//                                 its state goes to openEntry, which decodes and drops the bytes
//                                 before e. A new request (after a drop) opens the unit again.
//   openEntry(reader, e, pw, u)   reader at the region: moves to the data, returns a decryptor
//   chunks(reader, e, onData, from, dec)   the uncompressed bytes
//   checkEnd(e, size, crc)        size and, where the format has one, the checksum
//   body(src, e, pw, opts)        one entry as a ReadableStream (viewer, preview worker)
//   dataStart(src, e)             where a stored entry's data starts
//   previewEntry(index, e)        optional: e with what body() needs from the rest of the index

import { Coded, failed } from "./errors.js";
import { gzipName, parseGzipHeader } from "./gzip.js";
import { sevenZipFormat } from "./7z/format.js";
import { isoFormat } from "./iso.js";
import { rarFormat } from "./rar-format.js";
import { checksumOk, indexFromDaliIdx, isZeroBlock, tarFormat } from "./tar.js";
import { zipFormat } from "./zip-format.js";

const FORMATS = [zipFormat, rarFormat, sevenZipFormat, isoFormat, tarFormat];
const BY_KIND = new Map(FORMATS.map((f) => [f.kind, f]));

/** The format called `kind`; an index cached before formats had names is a zip. */
export function formatOf(kind) {
  const f = BY_KIND.get(kind || "zip");
  if (!f) throw failed(`unknown archive format ${JSON.stringify(kind)}`);
  return f;
}

/** The index's own format. */
export const formatOfIndex = (index) => formatOf(index.kind);

// Which format a file is: its first bytes decide; the link's name only breaks ties (a RAR or 7z
// self-extractor starts with an .exe). Zips are read from their end, so a link that says .zip
// is read as a zip straight away, without the extra request, and sniffed only if that fails.

const HEAD = 512;
const ISO_ID = 32769;
/** `bytes` read from offset `at`, as if read from 0 (zeros before), for a sniff by position. */
const padTo = (bytes, at) => {
  const b = new Uint8Array(at + bytes.length);
  b.set(bytes, at);
  return b;
};
const starts = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);

/** The link's file name, lower case, without query or fragment. */
function nameOf(src) {
  if (src.path) return src.path.split("/").pop().toLowerCase(); // an archive inside an archive
  const url = src.url || src.parts?.[0]?.url || "";
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop()).toLowerCase();
  } catch {
    return "";
  }
}

/** The format the first bytes show, or null. */
export function sniff(head) {
  if (starts(head, [0x50, 0x4b])) return "zip";
  if (starts(head, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return "rar";
  if (starts(head, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "7z";
  if (starts(head, [0x1f, 0x8b])) return "gzip";
  // tar: "ustar" at 257, or (old v7 tars) a first header whose checksum adds up.
  if (head.length >= 512 && (starts(head, [0x75, 0x73, 0x74, 0x61, 0x72], 257) || (!isZeroBlock(head.subarray(0, 512)) && checksumOk(head.subarray(0, 512))))) return "tar";
  return null;
}

/** The format the link's name suggests, or null. */
export function kindFromName(name) {
  if (/\.(zip|z\d\d+)$/.test(name) || /\.zip\.\d{3,}$/.test(name)) return "zip";
  if (/\.(rar|r\d\d+)$/.test(name) || /\.rar\.\d{3,}$/.test(name)) return "rar";
  if (/\.7z(\.\d{3,})?$/.test(name)) return "7z";
  if (/\.iso(\.\d{3,})?$/.test(name)) return "iso";
  if (/\.(tgz|gz)$/.test(name)) return "gzip";
  if (/\.tar(\.\d{3,})?$/.test(name)) return "tar";
  return null;
}

/** Read the index of `src` with the format its bytes (or, failing that, its name) show. */
export async function readArchiveIndex(src, opts) {
  const byName = kindFromName(nameOf(src));
  let kind = byName === "zip" ? "zip" : null;
  let guessed = false;
  if (!kind && src.size > 0) {
    const head = await src.getBytes(0, Math.min(src.size, HEAD) - 1);
    kind = sniff(head) || byName;
    // An ISO says what it is at byte 32,769, after 32 KB its own format leaves to the system.
    if (!kind && src.size > ISO_ID + 8) {
      const id = await src.getBytes(ISO_ID - 1, ISO_ID + 7);
      if (isoFormat.sniff(padTo(id, ISO_ID - 1), "")) kind = "iso";
    }
  }
  if (!kind) {
    kind = "zip";
    guessed = true;
  }
  if (kind === "gzip") throw await onePassOnly(src);
  let index;
  try {
    index = kind === "tar" ? (await daliIndex(src, opts)) || (await tarFormat.readIndex(src, opts)) : await formatOf(kind).readIndex(src, opts);
  } catch (e) {
    // Neither the bytes nor the name said: a self-extracting archive (an .exe) may hold a RAR
    // after its program. The zip's error stands when that isn't one either.
    if (!guessed || e?.code !== "not_zip") throw e;
    index = await rarFormat.readIndex(src, opts).catch((err) => {
      throw err?.code === "not_rar" ? e : err;
    });
  }
  index.raw.format = index.kind;
  return index;
}

/**
 * A .gz or .tar.gz: no index anywhere, so no file list from Range requests. The error carries what
 * the popup needs to offer its choices: `{format: "tar.gz" | "gz", size, name}`.
 */
async function onePassOnly(src) {
  const name = nameOf(src);
  let header = null;
  try {
    header = parseGzipHeader(await src.getBytes(0, Math.min(src.size, 4096) - 1));
  } catch {
    // A header longer than 4 KB (a long comment) or a broken one: the one pass will tell.
  }
  const inner = gzipName(header, src.url || "");
  const isTar = /\.(tgz|tar\.gz)$/.test(name) || /\.tar$/i.test(inner);
  const format = isTar ? "tar.gz" : "gz";
  const message = isTar
    ? "A .tar.gz has no file list at its start, so it can only be read from its first byte."
    : "A .gz holds one file and can only be read from its first byte.";
  return Object.assign(new Coded("one_pass", message, { detail: `${format}, ${src.size} bytes` }), { info: { format, size: src.size, name: inner } });
}

/**
 * NVIDIA DALI's index next to a .tar (x.tar and x.idx): the whole list in one request instead of
 * hopping from header to header. Each file is still checked against its own header when it is
 * extracted. null when there is none.
 */
async function daliIndex(src, opts) {
  if (src.parts || src.path || !/\.tar$/i.test(new URL(src.url).pathname)) return null;
  const url = new URL(src.url);
  url.pathname = url.pathname.replace(/\.tar$/i, ".idx");
  let text;
  try {
    const resp = await fetch(url.href, { credentials: src.credentials || "omit", cache: "no-store", signal: opts?.signal });
    if (!resp.ok) return null;
    const size = Number(resp.headers.get("content-length"));
    if (size > 64 << 20) return null;
    text = await resp.text();
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    return null;
  }
  if (!text.startsWith("v1.2 ")) return null;
  return indexFromDaliIdx(text, src.size);
}

/** A cached index parsed again, with its own format. */
export function indexFromCache(raw) {
  return formatOf(raw.format).indexFromRaw(raw);
}
