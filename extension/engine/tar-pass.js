// One pass over a .tar, .tar.gz/.tgz or .gz, from the first byte to the last, on top of
// onepass.js: for servers that can't send parts of a file, and for gzip, which can't be started
// in the middle. The tar headers are the ones tar.js reads; gzip goes through gzip.js in front of
// them, so another decoder can take its place later (.tar.xz, .tar.zst).
//
// * Extract: every entry the filter picks is written as it goes by; the rest is read past.
// * A .gz holds one file: it is written under the gzip header's name (or the link's).
// * List (tarGzList): a .tar.gz read once to show its files; each file says how much of the
//   compressed file has to be downloaded to reach the end of its data (`zEnd`), so picking files
//   later downloads the start of the file up to the last one picked, not all of it.

import { crc32 } from "./crc32.js";
import { Coded, coded, failed, isTransient, transient } from "./errors.js";
import { Gunzip, gzipName, isGzip } from "./gzip.js";
import { Input, onePass, passEntry } from "./onepass.js";
import { RETRY, delayAfter, openWhole, sleep } from "./source.js";
import { BLOCK, TarHeaders, checksumOk, isZeroBlock, leftOutReason, padded, sparseContinues, unsupportedReason } from "./tar.js";
import { looksLikeHtml } from "./zip.js";

const CHUNK = 1 << 20;
const PULL = 256 * 1024;
/** Old GNU sparse files: more map blocks than this is a hostile archive (as in tar.js). */
const MAX_SPARSE_BLOCKS = 100_000;

/**
 * A ByteReader-like reader over a stream of chunks that `pull()` gives (a Uint8Array, or null at
 * the end): `pos`, `peek`, `consume`, `next`, `readExact`, `skip`, `eof`, `available`, like
 * onepass.js's Input. `zPos()` is the compressed position the newest chunk came from (for gzip).
 */
export class PullInput {
  constructor(pull, zPos = () => 0) {
    this.pull = pull;
    this.zPos = zPos;
    this.buf = new Uint8Array(0);
    this.off = 0;
    this.pos = 0;
    this.eof = false;
  }

  get available() {
    return this.buf.length - this.off;
  }

  async fill() {
    const c = await this.pull();
    if (c == null) {
      this.eof = true;
      return;
    }
    const rest = this.buf.subarray(this.off);
    if (!rest.length) this.buf = c;
    else {
      const joined = new Uint8Array(rest.length + c.length);
      joined.set(rest);
      joined.set(c, rest.length);
      this.buf = joined;
    }
    this.off = 0;
  }

  async peek(n) {
    while (this.available < n && !this.eof) await this.fill();
    return this.buf.subarray(this.off, this.off + Math.min(n, this.available));
  }

  consume(n) {
    this.off += n;
    this.pos += n;
  }

  async next(max) {
    while (!this.available) {
      if (this.eof) throw transient("the download ended before the end of the archive");
      await this.fill();
    }
    const n = Math.min(max, this.available);
    const out = this.buf.subarray(this.off, this.off + n);
    this.consume(n);
    return out;
  }

  async readExact(n) {
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const part = await this.next(n - got);
      out.set(part, got);
      got += part.length;
    }
    return out;
  }

  async skip(n) {
    while (n > 0) n -= (await this.next(Math.min(n, CHUNK))).length;
  }

  cancel() {}
}

/** The response's bytes as `pull()` chunks for a decoder (null at the end). */
const pullFrom = (input) => async () => {
  const b = await input.peek(1);
  if (!b.length) return null;
  return input.next(PULL);
};

/** A reader over the uncompressed bytes of the gzip data `input` holds. */
function gunzipInput(input, contentType, signal) {
  const gz = new Gunzip(pullFrom(input), { signal, contentType });
  const gen = gz.chunks();
  let z = 0;
  const reader = new PullInput(
    async () => {
      const r = await gen.next();
      if (r.done) return null;
      z = gz.consumed;
      return r.value;
    },
    () => z,
  );
  const finish = async () => {
    for await (const _ of gen) void _;
  };
  return { gz, reader, finish };
}

// ------------------------------------------------------------------------------------------
// Tar entries as they go by
// ------------------------------------------------------------------------------------------

function notTar(head, contentType, inside) {
  if (inside) return coded("not_zip", `the ${inside} doesn't hold a tar archive`);
  if (!head.length) return coded("not_zip", "the server sent an empty response");
  if (looksLikeHtml(contentType, head)) return coded("html_page", "the server sent a web page (HTML), not a tar file");
  const hex = [...head.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  return coded("not_zip", `the response is not a tar archive (it starts with ${hex})`);
}

/** Skip the padding after `size` bytes of data; the very end of the file may leave it out. */
async function skipPadding(input, size) {
  const pad = padded(size) - size;
  if (!pad) return;
  const there = await input.peek(pad);
  input.consume(there.length);
}

/**
 * Walk the tar in `input`, header after header, until its end. `onEntry(entry, read)` gets every
 * listed entry; `read(write)` reads its data (write null: just get past it) and returns
 * `{written}`, leaving `input` at the next header. Entries left out (devices, FIFOs) and data
 * nobody read are skipped. `inside` names the wrapper ("gzip file") for messages.
 */
export async function walkTar(input, { contentType = null, inside = null, signal, onEntry }) {
  const parser = new TarHeaders();
  for (;;) {
    if (signal?.aborted) throw signal.reason;
    const at = input.pos;
    const block = await input.peek(BLOCK);
    if (!block.length) {
      if (at === 0) throw notTar(block, contentType, inside);
      return; // the end of the file without end blocks: some writers stop there
    }
    if (block.length < BLOCK) {
      if (at === 0) throw notTar(block, contentType, inside);
      if (isZeroBlock(block)) return;
      throw transient("the download ended inside a tar header");
    }
    let h;
    try {
      h = parser.header(block, at);
    } catch (e) {
      if (at === 0 && e.notHeader) throw notTar(block, contentType, inside);
      throw e;
    }
    input.consume(BLOCK);
    if (h.kind === "zero") {
      const after = await input.peek(BLOCK);
      if (after.length < BLOCK || isZeroBlock(after)) {
        input.consume(after.length);
        return;
      }
      continue; // a lone zero block
    }
    if (h.kind === "ext") {
      const data = await input.readExact(h.size);
      await skipPadding(input, h.size);
      parser.extension(h.type, data);
      continue;
    }
    if (h.sparseExt) {
      for (let n = 0; ; n++) {
        if (n >= MAX_SPARSE_BLOCKS) throw failed("a sparse file has too many map blocks (corrupt or hostile archive)");
        if (!sparseContinues(await input.readExact(BLOCK))) break;
      }
    }
    const size = h.dataSize;
    const dataStart = input.pos;
    let done = false;
    const read = async (write) => {
      if (done) throw failed("internal: a tar entry's data was read twice");
      done = true;
      if (!write) {
        await input.skip(size);
        await skipPadding(input, size);
        return { written: size, crc: null };
      }
      let left = size;
      while (left > 0) {
        if (signal?.aborted) throw signal.reason;
        const c = await input.next(Math.min(left, CHUNK));
        left -= c.length;
        await write(c);
      }
      await skipPadding(input, size);
      return { written: size, crc: null };
    };
    if (h.kind === "entry") {
      h.entry.offset = dataStart;
      await onEntry(h.entry, read);
    }
    if (!done) await read(null);
  }
}

/**
 * The tar pass inside onePass: every entry handed to passEntry, except links, devices and FIFOs
 * (left out, counted in `leftOut`); `stopAfter` ends it early.
 */
async function tarEntries(input, ctx, { contentType, inside, stopAfter, signal }) {
  const stop = new Error("stop");
  const leftOut = [];
  try {
    await walkTar(input, {
      contentType,
      inside,
      signal,
      onEntry: async (e, read) => {
        const skip = leftOutReason(e);
        if (skip) {
          if (ctx.filter.matches(e.name)) leftOut.push([e.name, skip]);
          return;
        }
        await passEntry(ctx, e, {
          dir: e.type === "dir",
          why: unsupportedReason(e),
          checkable: true,
          read: async (write) => {
            const r = await read(write);
            if (write && r.written !== e.usize) throw failed(`size mismatch: the tar says ${e.usize} bytes, the data gave ${r.written}`);
            return r;
          },
        });
        if (stopAfter != null && e.name === stopAfter) throw stop;
      },
    });
  } catch (e) {
    if (e !== stop) throw e;
    return { stopped: true, leftOut };
  }
  return { stopped: false, leftOut };
}

/** The left-out entries in the summary, as extract.js gives them. */
const leftOutSummary = (r) => ({ left_out: r?.leftOut?.length || 0, left_out_sample: (r?.leftOut || []).slice(0, 5).map(([name, why]) => `${name} (${why})`) });

// ------------------------------------------------------------------------------------------
// Extraction
// ------------------------------------------------------------------------------------------

/**
 * Extract a plain .tar read from its first byte (a server without Range). Options as onePass
 * (onepass.js); `stopAfter`: the name of the last entry needed, the download stops after it.
 */
export function tarStreamExtract(opts) {
  return onePass({
    ...opts,
    read: async (input, contentType, ctx) => {
      const r = await tarEntries(input, ctx, { contentType, stopAfter: opts.stopAfter, signal: ctx.signal });
      input.cancel(); // what follows the end blocks is padding
      return r;
    },
    finish: (r) => ({ format: "tar", stopped_early: Boolean(r?.stopped), ...leftOutSummary(r) }),
  });
}

/** Does a block look like a tar header (a body the server already decompressed: Content-Encoding)? */
const tarHeaderAhead = async (input) => {
  const b = await input.peek(BLOCK);
  return b.length === BLOCK && !isZeroBlock(b) && checksumOk(b);
};

/**
 * Extract a .tar.gz/.tgz in one pass: gzip, then tar. Every gzip member's CRC-32 and length is
 * checked, also after the tar's end. Options as onePass; `stopAfter` as tarStreamExtract (the
 * gzip trailer is then not reached, so not checked).
 */
export function tarGzStreamExtract(opts) {
  return onePass({
    ...opts,
    read: async (input, contentType, ctx) => {
      const head = await input.peek(2);
      if (!isGzip(head) && (await tarHeaderAhead(input))) {
        // The server sent it with Content-Encoding: gzip and the browser already unpacked it.
        const r = await tarEntries(input, ctx, { contentType, stopAfter: opts.stopAfter, signal: ctx.signal });
        input.cancel();
        return { ...r, members: 0 };
      }
      const g = gunzipInput(input, contentType, ctx.signal);
      await g.gz.start();
      const r = await tarEntries(g.reader, ctx, { inside: "gzip file", stopAfter: opts.stopAfter, signal: ctx.signal });
      if (!r.stopped) await g.finish(); // the rest of the gzip data: its CRC-32 and length are checked
      else input.cancel();
      return { ...r, members: g.gz.members, unpacked: g.gz.produced };
    },
    finish: (r) => ({ format: "tar.gz", stopped_early: Boolean(r?.stopped), gzip_members: r?.members ?? 0, unpacked_bytes: r?.unpacked ?? null, ...leftOutSummary(r) }),
  });
}

/**
 * Extract a single .gz: the one file inside, named by the gzip header (FNAME) or the link
 * (gzipName). Every member's CRC-32 and length is checked. Options as onePass.
 */
export function gzStreamExtract(opts) {
  return onePass({
    ...opts,
    read: async (input, contentType, ctx) => {
      const gz = new Gunzip(pullFrom(input), { signal: ctx.signal, contentType });
      const header = await gz.start();
      const name = gzipName(header, opts.url);
      const entry = { name, offset: 0, csize: ctx.stats.length ?? 0, usize: 0, crc: null, mtime: header.mtime, type: "file" };
      await passEntry(ctx, entry, {
        dir: false,
        why: null,
        checkable: false,
        read: async (write) => {
          let written = 0;
          let crc = 0;
          for await (const c of gz.chunks()) {
            written += c.length;
            if (write) {
              crc = crc32(crc, c);
              await write(c);
            }
          }
          // One member: its CRC-32 is the file's, and Resume can use it.
          return { written, crc: write && gz.members === 1 ? crc : null };
        },
      });
      return { members: gz.members, unpacked: gz.produced, name };
    },
    finish: (r) => ({ format: "gz", gzip_members: r?.members ?? 0, unpacked_bytes: r?.unpacked ?? null, gz_name: r?.name ?? null }),
  });
}

// ------------------------------------------------------------------------------------------
// The file list of a .tar.gz
// ------------------------------------------------------------------------------------------

/**
 * Read a .tar.gz once to list it. Returns `{entries, members, compressedEnd, unpacked}`: the
 * entries (as tar.js lists them, `offset` being where the data starts in the unpacked tar) each
 * with `zEnd`, the compressed bytes to download from the start to get all of its data;
 * `members` the gzip members; `compressedEnd` the compressed bytes read (the file's size);
 * `unpacked` the tar's size. `open()` as in onePass (default: a plain GET of `url`).
 * `onProgress(downloaded, total, count)`: compressed bytes so far, the file's size if known, and
 * the files found so far. A dropped connection starts again from the first byte.
 */
export async function tarGzList({ url, credentials = "omit", open, signal, onProgress = () => {} }) {
  open ??= () => openWhole(url, { credentials, signal });
  for (let attempt = 1; ; attempt++) {
    let input = null;
    try {
      const d = await open();
      let downloaded = 0;
      input = new Input(d.body, (n) => (downloaded += n));
      const entries = [];
      const head = await input.peek(2);
      let reader = input;
      let gz = null;
      let finish = async () => {};
      if (isGzip(head) || !(await tarHeaderAhead(input))) {
        const g = gunzipInput(input, d.contentType, signal);
        await g.gz.start();
        ({ gz, reader, finish } = g);
      }
      const zNow = () => (gz ? reader.zPos() : reader.pos);
      await walkTar(reader, {
        contentType: d.contentType,
        inside: gz ? "gzip file" : null,
        signal,
        onEntry: async (e, read) => {
          await read(null);
          e.zEnd = zNow();
          entries.push(e);
          onProgress(downloaded, d.length ?? 0, entries.length);
        },
      });
      await finish();
      const end = gz ? gz.consumed : input.pos;
      onProgress(downloaded, d.length ?? 0, entries.length);
      return { entries, members: gz ? gz.members : 0, compressedEnd: end, unpacked: gz ? gz.produced : end };
    } catch (e) {
      input?.cancel();
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException("cancelled", "AbortError");
      if (isTransient(e) && attempt < RETRY.attempts) {
        await sleep(delayAfter(attempt), signal);
        continue;
      }
      if (e instanceof Coded && isTransient(e)) e.detail = `listing failed after ${attempt} attempts: ${e.detail || e.message}`;
      throw e;
    }
  }
}
