// Reading gzip data (RFC 1952) in one pass: the member header (FEXTRA, FNAME, FCOMMENT, FHCRC),
// the deflate data through pako's raw inflater, and the trailer (CRC-32 and ISIZE, both checked).
// A file may hold several members one after the other (`cat a.gz b.gz`, pigz, bgzip blocks):
// pako says where each deflate stream ends, so the next member is found right after its trailer.
// Zero bytes after the last member (some tools pad) are accepted.
//
// The browser's DecompressionStream isn't used: Chrome's stops after the first member.
//
// The decoder pulls compressed chunks from a source and yields uncompressed chunks; it counts the
// compressed bytes it has used, so a caller knows how much of the file was needed to produce the
// output so far (the .tar.gz file list says where each file ends in the compressed stream).

import { Inflate } from "../vendor/pako-inflate.js";
import { crc32 } from "./crc32.js";
import { coded, failed, transient } from "./errors.js";
import { looksLikeHtml } from "./zip.js";

/** More than this much output per input byte, past 1 GB, is a bomb (the same rule as stream.js). */
export const MAX_RATIO = 1000;
export const RATIO_FROM = 1 << 30;
/** Input handed to the inflater at a time. */
const INFLATE_IN = 64 * 1024;
const OUT_CHUNK = 256 * 1024;
/** FNAME and FCOMMENT longer than this are refused. */
const MAX_TEXT = 64 * 1024;

const FTEXT = 1;
const FHCRC = 2;
const FEXTRA = 4;
const FNAME = 8;
const FCOMMENT = 16;

const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Do these bytes start a gzip member? */
export const isGzip = (head) => head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;

function text(bytes) {
  // RFC 1952 says ISO 8859-1; many tools write UTF-8.
  try {
    return utf8.decode(bytes);
  } catch {
    return latin1.decode(bytes);
  }
}

/**
 * The member header at the start of `b`: `{len, flags, mtime, os, name, comment, extra}`, or null
 * when `b` doesn't hold all of it yet. Throws for something that isn't a gzip header, a
 * compression method other than deflate, reserved flags, or a wrong header CRC.
 */
export function parseGzipHeader(b) {
  if (b.length < 10) return null;
  if (!isGzip(b)) throw failed("this is not gzip data");
  if (b[2] !== 8) throw failed(`gzip compression method ${b[2]} (only deflate exists)`);
  const flags = b[3];
  if (flags & 0xe0) throw failed("the gzip header has reserved flags set (corrupt file)");
  const mtime = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0;
  let at = 10;
  let extra = null;
  if (flags & FEXTRA) {
    if (b.length < at + 2) return null;
    const xlen = b[at] | (b[at + 1] << 8);
    if (b.length < at + 2 + xlen) return null;
    extra = b.slice(at + 2, at + 2 + xlen);
    at += 2 + xlen;
  }
  const zeroTerminated = () => {
    const end = b.indexOf(0, at);
    if (end < 0) {
      if (b.length - at > MAX_TEXT) throw failed("the gzip header's file name or comment is too long (corrupt file)");
      return null;
    }
    if (end - at > MAX_TEXT) throw failed("the gzip header's file name or comment is too long (corrupt file)");
    const s = text(b.subarray(at, end));
    at = end + 1;
    return s;
  };
  let name = null;
  let comment = null;
  if (flags & FNAME) {
    name = zeroTerminated();
    if (name == null) return null;
  }
  if (flags & FCOMMENT) {
    comment = zeroTerminated();
    if (comment == null) return null;
  }
  if (flags & FHCRC) {
    if (b.length < at + 2) return null;
    const want = b[at] | (b[at + 1] << 8);
    if ((crc32(0, b.subarray(0, at)) & 0xffff) !== want) throw failed("the gzip header's checksum is wrong (corrupt file)");
    at += 2;
  }
  return { len: at, flags, text: Boolean(flags & FTEXT), mtime: mtime ? mtime * 1000 : null, os: b[9], name, comment, extra };
}

/**
 * The name of the file inside: the header's FNAME (its last path part), else the link's file name
 * without `.gz` (`.tgz` becomes `.tar`), else "download".
 */
export function gzipName(header, url) {
  const own = header?.name ? header.name.split(/[\\/]/).pop() : "";
  if (own && own !== "." && own !== "..") return own;
  let base = "";
  try {
    base = decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
  } catch {
    base = String(url || "").split(/[?#]/)[0].split("/").pop() || "";
  }
  if (/\.tgz$/i.test(base)) return `${base.slice(0, -4)}.tar`;
  if (/\.gz$/i.test(base)) base = base.slice(0, -3);
  else if (/\.gzip$/i.test(base)) base = base.slice(0, -5);
  return base && base !== "." && base !== ".." ? base : "download";
}

const hex = (n) => n.toString(16).padStart(8, "0");

/**
 * A gzip decoder over `pull()`, which gives the next chunk of compressed bytes (a Uint8Array) or
 * null at the end of the input. `chunks()` yields the uncompressed bytes; while it runs:
 *   consumed   compressed bytes used so far (everything yielded came from these)
 *   produced   uncompressed bytes yielded so far
 *   members    members finished (trailer checked)
 *   header     the first member's header (after start())
 *   crc, isize the last finished member's CRC-32 and length
 * Errors: not gzip at the start (coded not_zip / html_page), corrupt data or a wrong trailer
 * (failed), the input ending inside a member (transient: a dropped connection looks the same).
 */
export class Gunzip {
  constructor(pull, { signal, contentType = null } = {}) {
    this.pull = pull;
    this.signal = signal;
    this.contentType = contentType;
    this.buf = new Uint8Array(0);
    this.off = 0;
    this.eof = false;
    this.consumed = 0;
    this.produced = 0;
    this.members = 0;
    this.header = null;
    this.crc = null;
    this.isize = null;
  }

  get available() {
    return this.buf.length - this.off;
  }

  /** Pull one more chunk into the buffer; false at the end of the input. */
  async more() {
    if (this.eof) return false;
    for (;;) {
      const c = await this.pull();
      if (c == null) {
        this.eof = true;
        return false;
      }
      if (!c.length) continue;
      const rest = this.buf.subarray(this.off);
      if (!rest.length) this.buf = c;
      else {
        const joined = new Uint8Array(rest.length + c.length);
        joined.set(rest);
        joined.set(c, rest.length);
        this.buf = joined;
      }
      this.off = 0;
      return true;
    }
  }

  take(n) {
    this.off += n;
    this.consumed += n;
  }

  /** A member header at the current position, read whole. */
  async readHeader() {
    for (;;) {
      const h = parseGzipHeader(this.buf.subarray(this.off));
      if (h) {
        this.take(h.len);
        return h;
      }
      if (!(await this.more())) throw transient("the download ended inside a gzip header");
    }
  }

  /** Read the first member's header: is this gzip at all? */
  async start() {
    if (this.header) return this.header;
    while (this.available < 10 && (await this.more()));
    const head = this.buf.subarray(this.off);
    if (!isGzip(head)) {
      if (!head.length) throw coded("not_zip", "the server sent an empty response");
      if (looksLikeHtml(this.contentType, head)) throw coded("html_page", "the server sent a web page (HTML), not a gzip file");
      const shown = [...head.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
      throw coded("not_zip", `the file is not gzip data (it starts with ${shown})`);
    }
    this.header = await this.readHeader();
    return this.header;
  }

  /** After the last member: nothing, or only zero bytes. */
  async atEnd() {
    for (;;) {
      while (this.available) {
        if (this.buf[this.off] !== 0) return false;
        this.take(1);
      }
      if (!(await this.more())) return true;
    }
  }

  /** The uncompressed bytes of every member, in order. */
  async *chunks() {
    await this.start();
    for (;;) {
      const inflater = new Inflate({ raw: true, chunkSize: OUT_CHUNK });
      let out = [];
      inflater.onData = (c) => out.push(c);
      inflater.onEnd = () => {};
      let crc = 0;
      let size = 0;
      while (!inflater.ended) {
        if (this.signal?.aborted) throw this.signal.reason;
        if (!this.available && !(await this.more())) throw transient("the download ended before the end of the gzip data");
        const window = this.buf.subarray(this.off, this.off + Math.min(INFLATE_IN, this.available));
        inflater.push(window, false);
        if (inflater.err) throw failed(`the gzip data is corrupt (${inflater.msg || inflater.err})`);
        const strm = inflater.strm;
        // pako keeps a part-filled output buffer until it is full: take it now, so the output
        // keeps pace with the input. The next push starts a new buffer.
        if (!inflater.ended && strm.next_out > 0 && strm.avail_out > 0) {
          out.push(strm.output.subarray(0, strm.next_out));
          strm.avail_out = 0;
        }
        this.take(inflater.ended ? window.length - strm.avail_in : window.length);
        for (const c of out) {
          crc = crc32(crc, c);
          size += c.length;
          this.produced += c.length;
          if (this.produced > RATIO_FROM && this.produced > MAX_RATIO * this.consumed) {
            throw failed(`the gzip data expands more than ${MAX_RATIO} times (a decompression bomb or a corrupt file)`);
          }
          yield c;
        }
        out = [];
      }
      while (this.available < 8) if (!(await this.more())) throw transient("the download ended before the end of the gzip data");
      const t = this.buf.subarray(this.off, this.off + 8);
      const wantCrc = (t[0] | (t[1] << 8) | (t[2] << 16) | (t[3] << 24)) >>> 0;
      const isize = (t[4] | (t[5] << 8) | (t[6] << 16) | (t[7] << 24)) >>> 0;
      if (wantCrc !== crc) throw failed(`CRC-32 mismatch in the gzip data (expected ${hex(wantCrc)}, got ${hex(crc)}): the data is corrupt`);
      if (isize !== size % 0x100000000) throw failed(`the gzip trailer says ${isize} bytes (modulo 4 GB), the data gave ${size}: the data is corrupt`);
      this.take(8);
      this.members += 1;
      this.crc = crc;
      this.isize = isize;
      while (this.available < 2 && (await this.more()));
      if (!this.available) return;
      if (isGzip(this.buf.subarray(this.off, this.off + 2))) {
        await this.readHeader();
        continue;
      }
      if (await this.atEnd()) return;
      throw failed(`unexpected data after the end of the gzip data, at byte ${this.consumed} (corrupt file)`);
    }
  }
}
