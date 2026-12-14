// One pass over an archive, from its first byte to its last, for servers that can't send parts of
// a file and for formats that can only be read in order (.tar.gz). The format reads its own
// headers (stream.js for zips); this file does the rest, the same for every format:
//
// * one connection; no file list, total size or preview before it starts;
// * unsafe names are noticed when they arrive, so files before them may already be written;
// * a dropped connection starts the download again from the first byte and skips what is done;
// * Resume skips files already in the folder whose size and checksum match.

import { crc32 } from "./crc32.js";
import { Coded, coded, failed, isTransient, transient } from "./errors.js";
import { Safety, sameFolder, sanitizeEntryName, topOf, withoutTop } from "./plan.js";
import { ByteReader, RETRY, delayAfter, openWhole, sleep } from "./source.js";

const PROGRESS_MS = 250;

/**
 * The response body with look-ahead: ByteReader (so entryChunks reads from it) plus `peek`
 * without consuming and `consume` to move on. The end of the body is noticed, not an error,
 * until something asks for bytes past it.
 */
export class Input extends ByteReader {
  constructor(body, onBytes) {
    super(body, 0, onBytes);
    this.buf = new Uint8Array(0);
    this.eof = false;
  }

  get available() {
    return this.buf.length - this.off;
  }

  async fill() {
    let r;
    try {
      r = await this.reader.read();
    } catch (e) {
      if (e?.name === "AbortError" || e instanceof Coded) throw e;
      throw transient(`the connection dropped: ${e?.message || e}`);
    }
    if (r.done) {
      this.eof = true;
      return;
    }
    this.count(r.value.length);
    const rest = this.buf.subarray(this.off);
    if (!rest.length) this.buf = r.value;
    else {
      // A new array: views handed out earlier keep their bytes.
      const joined = new Uint8Array(rest.length + r.value.length);
      joined.set(rest);
      joined.set(r.value, rest.length);
      this.buf = joined;
    }
    this.off = 0;
  }

  /** Up to `n` upcoming bytes without consuming them (fewer only at the end of the body). */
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
}

/** Does the folder already hold this file, checked (Resume, entries whose CRC-32 comes first)? */
async function alreadyThere(sink, parts, entry, signal) {
  if (sink.isDone) return sink.isDone(parts, entry);
  if (entry.crc == null) return false; // no checksum: nothing proves the file is the same
  if ((await sink.stat?.(parts)) !== entry.usize) return false;
  let crc = 0;
  for await (const chunk of sink.read(parts)) {
    if (signal.aborted) throw signal.reason;
    crc = crc32(crc, chunk);
  }
  return crc === entry.crc;
}

/**
 * Extract the archive `open()` sends from its first byte (`{body, length, etag, lastModified,
 * contentType}`, see openWhole) into `sink`. `read(input, contentType, ctx)` is the format's own
 * pass over it: it hands every entry to `passEntry(ctx, ...)`. `finish(result, state)` adds the
 * format's own fields to the summary. Only entries `filter` selects are written.
 */
export async function onePass({ url, credentials = "omit", open, sink, filter, resume = false, password = null, signal, onProgress = () => {}, read, finish = () => ({}) }) {
  open ??= () => openWhole(url, { credentials, signal });
  const started = Date.now();
  const stats = { downloaded: 0, extracted: 0, filesDone: 0, retries: 0, requests: 0, length: null, active: "", samples: [] };
  const state = { done: new Set(), dirs: new Set(), renames: [], skipped: 0, skippedBytes: 0, extractedNames: new Map(), safety: new Safety() };
  const progress = () => {
    const now = Date.now();
    stats.samples.push([now, stats.downloaded]);
    while (stats.samples.length > 2 && now - stats.samples[0][0] > 4000) stats.samples.shift();
    const [t0, d0] = stats.samples[0];
    const rate = now > t0 ? ((stats.downloaded - d0) * 1000) / (now - t0) : 0;
    const total = stats.length || 0;
    return {
      type: "progress",
      downloaded: stats.downloaded,
      total_compressed: total,
      extracted: stats.extracted,
      total_extracted: 0,
      files_done: stats.filesDone,
      total_files: 0,
      skipped_files: state.skipped,
      skipped_compressed: 0,
      skipped_extracted: state.skippedBytes,
      rate: Math.round(rate),
      eta_secs: total && rate >= 1 ? Math.round(Math.max(0, total - stats.downloaded) / rate) : null,
      active: stats.active ? [stats.active] : [],
      active_count: stats.active ? 1 : 0,
      retries: stats.retries,
      requests: stats.requests,
      zip_on_disk: 0,
      free: null,
      elapsed_ms: now - started,
      stream: true,
    };
  };

  let first = null;
  const timer = setInterval(() => onProgress(progress()), PROGRESS_MS);
  let result = null;
  let ok = false;
  try {
    for (let attempt = 1; ; attempt++) {
      stats.requests += 1;
      let input = null;
      try {
        const d = await open();
        if (!first) {
          first = d;
          stats.length = d.length;
          const etag = d.etag ? d.etag.trim().replace(/^W\//, "") : null;
          const key = d.etag || d.lastModified ? [url, d.length ?? "", etag ?? "", d.lastModified ?? ""].join("\n") : null;
          await sink.begin?.({ key, identity: { v: 1, size: d.length, etag, last_modified: d.lastModified || null }, resume });
        } else if (changed(first, d)) {
          d.body?.cancel().catch(() => {});
          throw failed("the file changed on the server while it was being downloaded");
        }
        stats.downloaded = 0; // the file starts over
        input = new Input(d.body, (n) => (stats.downloaded += n));
        result = await read(input, d.contentType, { sink, filter, resume: resume && attempt === 1, password, signal, stats, state, taken: new Map() });
        break;
      } catch (e) {
        input?.cancel();
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException("cancelled", "AbortError");
        if (isTransient(e) && attempt < RETRY.attempts) {
          stats.retries += 1;
          await sleep(delayAfter(attempt), signal);
          continue;
        }
        if (e instanceof Coded && isTransient(e)) e.detail = `extracting failed after ${attempt} attempts: ${e.detail || e.message}`;
        throw e;
      }
    }
    // One zip as the output: its central directory, without which it is no zip.
    if (sink.finish) {
      try {
        await sink.finish();
      } catch (e) {
        await sink.abortAll?.();
        throw e;
      }
    }
    ok = true;
  } finally {
    clearInterval(timer);
    await sink.end?.(ok).catch(() => {});
  }
  if (!stats.filesDone && !state.skipped && !state.dirs.size) throw failed(filter.nothingSelected());
  onProgress(progress());

  return {
    files: stats.filesDone,
    dirs: state.dirs.size,
    extracted_bytes: stats.extracted,
    downloaded_bytes: stats.downloaded,
    index_bytes: 0,
    verified_files: stats.filesDone + state.skipped,
    skipped_existing: state.skipped,
    skipped_bytes: state.skippedBytes,
    archive_size: stats.length ?? stats.downloaded,
    normal_needs: (stats.length ?? stats.downloaded) + stats.extracted + state.skippedBytes,
    elapsed_ms: Date.now() - started,
    retries: stats.retries,
    requests: stats.requests,
    zip_bytes_on_disk: 0,
    ...(sink.finish ? { output_zip_bytes: sink.bytesOnDisk } : {}),
    renamed: state.renames.length + sink.renames.length,
    renamed_sample: [...state.renames, ...sink.renames].slice(0, 3),
    held: sink.held?.length || 0,
    held_sample: (sink.held || []).slice(0, 5),
    held_ids: (sink.held || []).slice(0, 1000).map((f) => f.id),
    stream: true,
    ...state.safety.summary(),
    ...finish(result, state),
  };
}

/** A restarted download must be the same file, or skipping "finished" entries would mix two versions. */
function changed(a, b) {
  const strip = (e) => e.trim().replace(/^W\//, "");
  if (a.etag && b.etag) return strip(a.etag) !== strip(b.etag);
  if (a.lastModified && b.lastModified) return a.lastModified !== b.lastModified;
  return a.length != null && b.length != null && a.length !== b.length;
}

/**
 * One entry as it goes by: written when `filter` picks it, else read past. `read(write)` reads
 * the entry's data, giving the uncompressed bytes to `write` (null: just get past them), and
 * returns `{written, crc}`. `dir`: a folder. `why`: the reason it can't be extracted, or null.
 * `checkable`: its size and checksum are known before its data, so Resume can skip it when the
 * file is already there.
 */
export async function passEntry(ctx, e, { dir, why, checkable, read }) {
  const { sink, filter, stats, state, signal } = ctx;
  const taken = ctx.taken;
  // The zip's own top folder (see wrappingFolder), decided on the first entry: the rest hasn't
  // come yet. An entry that turns out to be outside it keeps its whole path.
  if (state.top === undefined) {
    const top = topOf(e.name, dir);
    state.top = sameFolder(top, sink.folder) && !(await sink.holdsOnly?.(top).catch(() => false)) ? top : null;
  }
  if (!filter.matches(e.name)) return read(null);

  if (why) {
    throw coded("unsupported_entries", `1 of the selected files can't be extracted by LinkUnzip: ${e.name} (${why}). Leave it out and try again.`, { detail: `${e.name}: ${why}` });
  }
  let safe;
  try {
    safe = sanitizeEntryName(e.name);
  } catch (err) {
    throw failed(`${JSON.stringify(e.name)}: unsafe path, ${err.message}`);
  }
  if (state.top && topOf(e.name, dir) === state.top) {
    if (safe.parts.length === 1) return read(null); // the top folder itself
    const parts = withoutTop(safe.parts);
    safe = { parts: [...parts], path: parts.join("/"), changed: safe.changed || parts.renamed };
  }
  const key = safe.path.toLowerCase();
  if (safe.changed && !state.renames.some(([from]) => from === e.name)) state.renames.push([e.name, safe.path]);
  for (const k of dir ? [key] : [key, `${key}.part`]) {
    const other = taken.get(k);
    if (other != null) throw failed(`${JSON.stringify(e.name)} and ${JSON.stringify(other)} would be written to the same file`);
    taken.set(k, e.name);
  }

  if (dir) {
    if (!state.dirs.has(key)) await sink.mkdir(safe.parts);
    state.dirs.add(key);
    return read(null);
  }
  if (state.done.has(key)) return read(null); // finished before the connection dropped
  if (ctx.resume && checkable && (await alreadyThere(sink, safe.parts, e, signal).catch(() => false))) {
    state.done.add(key);
    state.skipped += 1;
    state.skippedBytes += e.usize;
    return read(null);
  }

  stats.active = e.name;
  const out = await sink.create(safe.parts, e);
  let written = 0;
  try {
    const r = await read(async (chunk) => {
      await out.write(chunk);
      written += chunk.length;
      stats.extracted += chunk.length;
    });
    // The size and CRC-32 may only have come after the data: the record for Resume gets them.
    const finished = { parts: safe.parts, path: safe.path, entry: { ...e, usize: r.written, crc: r.crc } };
    await out.close();
    sink.finished?.(finished);
    stats.filesDone += 1;
    state.safety.add(e.name, r.crc != null);
    state.done.add(key);
    state.extractedNames.set(e.name, { usize: r.written, crc: r.crc });
  } catch (err) {
    stats.extracted -= written;
    await out.abort();
    throw err;
  } finally {
    stats.active = "";
  }
}
