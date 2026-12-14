// One entry of an archive read on its own, outside an extraction: the file preview and the
// preview worker's streamed video, audio and PDFs. They get the entry, its source and the
// archive's format from the engine's `entry` reply, and read the bytes themselves.

import { formatOf } from "./archive.js";
import { ByteReader, Source } from "./source.js";

/**
 * The entry's uncompressed bytes as a ReadableStream, checked (size and checksum) when read to
 * its end. `skip` and `limit` as in entryBody; `onData(n)` hears about the bytes downloaded.
 */
export function entryStream(info, password, opts = {}) {
  const src = Source.from(info.source, opts.signal);
  return formatOf(info.format).body(src, info.entry, password, opts);
}

/** Throws `password_needed` or `password_wrong` before anything is shown. */
export function checkEntryPassword(info, password, signal) {
  return formatOf(info.format).checkPassword(Source.from(info.source, signal), info.entry, password);
}

/**
 * The entry's uncompressed chunks as an async generator, for a preview that stops early (a long
 * text file shows its start). `{gen, reader}`; cancel the reader when done with it.
 */
export async function entryChunksOf(info, password, { signal, onData = () => {} } = {}) {
  const fmt = formatOf(info.format);
  const src = Source.from(info.source, signal);
  const e = info.entry;
  // Formats with solid blocks (7z, RAR): a file may need the ones before it decoded first, which
  // body() does; its stream is read chunk by chunk, so a preview can still stop early.
  if (fmt.openUnit) {
    const body = fmt.body(src, e, password, { signal, onData }).getReader();
    async function* gen() {
      for (;;) {
        const r = await body.read();
        if (r.done) return;
        yield r.value;
      }
    }
    return { gen: gen(), reader: { cancel: () => body.cancel().catch(() => {}) } };
  }
  const resp = await src.openRange(e.offset, e.regionEnd - 1, signal);
  const reader = new ByteReader(resp.body, e.offset, onData);
  const dec = await fmt.openEntry(reader, e, password);
  return { gen: fmt.chunks(reader, e, () => {}, 0, dec), reader };
}

/**
 * Where the entry's bytes start in the archive when they are stored as they are (so a player can
 * seek in them with Range requests), else null.
 */
export async function seekableStart(info, signal) {
  const fmt = formatOf(info.format);
  if (!fmt.storedAsIs(info.entry)) return null;
  return fmt.dataStart(Source.from(info.source, signal), info.entry);
}
