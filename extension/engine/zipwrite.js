// "Save as one zip": the picked files go into one new zip instead of a folder of files. This is a
// sink (the same members as fsa-sink.js and dl-sink.js) over another sink, which receives one
// file: the zip. Each file comes in after its size and checksum checks, exactly as into a folder.
//
// The zip: a local header with a data descriptor per file (the size is only certain at the end),
// UTF-8 names, ZIP64 where a size or an offset needs it, CRC-32 computed while writing. Files
// already compressed (pictures, video, archives) are stored; the rest is deflated with the
// browser's CompressionStream.
//
// Several connections still work: one file at a time is written into the zip; files arriving on
// other connections wait in memory (MAX_WAITING bytes in all), after which their connections
// wait too. A file that fails its check is cut off again (`truncate` on the zip's own sink)
// before the next one goes in. The zip gets its name when finish() has written the central
// directory. Resume isn't offered in this mode: a stopped job writes the zip again.

import { extensionOf } from "../fmt.js";
import { crc32 } from "./crc32.js";
import { Coded } from "./errors.js";

/** Bytes of files waiting for their turn, all together, before their connections wait as well. */
const MAX_WAITING = 64 << 20;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const VERSION_ZIP64 = 45;
const VERSION_DEFAULT = 20;
const FLAG_DESCRIPTOR = 1 << 3;
const FLAG_UTF8 = 1 << 11;

/** Formats that are already compressed: deflating them again costs time and saves nothing. */
const STORE = new Set(
  "jpg jpeg png gif webp avif heic heif jxl mp4 m4v mov mkv webm avi mp3 m4a aac ogg opus flac wma zip 7z rar gz tgz bz2 xz zst lz4 br jar apk aab ipa whl docx xlsx pptx odt ods odp epub vsix nupkg parquet woff woff2 pdf".split(" "),
);

const encoder = new TextEncoder();

/** A little-endian record built field by field. */
class Bytes {
  constructor(size) {
    this.buf = new Uint8Array(size);
    this.dv = new DataView(this.buf.buffer);
    this.at = 0;
  }
  u16(v) {
    this.dv.setUint16(this.at, v, true);
    this.at += 2;
    return this;
  }
  u32(v) {
    this.dv.setUint32(this.at, v >>> 0, true);
    this.at += 4;
    return this;
  }
  u64(v) {
    this.dv.setUint32(this.at, v % 2 ** 32, true);
    this.dv.setUint32(this.at + 4, Math.floor(v / 2 ** 32), true);
    this.at += 8;
    return this;
  }
  bytes(b) {
    this.buf.set(b, this.at);
    this.at += b.length;
    return this;
  }
}

/** DOS date and time of `ms` (local time, as zip tools show it), or of 1980-01-01. */
function dosTime(ms) {
  const d = new Date(Number.isFinite(ms) && ms > 315532800000 ? ms : 315532800000);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const mtimeOf = (entry) => {
  const m = entry?.mtime;
  if (m instanceof Date) return m.getTime();
  return typeof m === "number" ? m : null;
};

/**
 * A sink that writes every file into one zip called `name` through `base` (a folder or the
 * Downloads sink). `label` is what the popup shows.
 */
export function zipSink(base, name, label = name) {
  let out = null; // the zip's own file in `base`
  let pos = 0; // bytes written into the zip so far
  const records = []; // what the central directory needs, per entry
  const dirs = [];
  let waiting = 0;
  const wakers = [];
  let lock = Promise.resolve();
  let failed = null;

  const opened = async () => {
    if (!out) out = await base.create([name], { name, usize: 0, crc: null });
    return out;
  };
  const put = async (bytes) => {
    if (!bytes.length) return;
    await (await opened()).write(bytes);
    pos += bytes.length;
  };
  const wake = () => {
    while (wakers.length && waiting < MAX_WAITING) wakers.shift()();
  };
  /** One writer at a time: resolves with the function that lets the next one in. */
  const turn = () => {
    let release;
    const mine = new Promise((r) => (release = r));
    const before = lock;
    lock = before.then(() => mine);
    return before.then(() => release);
  };

  function localHeader(r) {
    const extra = r.zip64 ? new Bytes(20).u16(1).u16(16).u64(0).u64(0).buf : new Uint8Array(0);
    return new Bytes(30 + r.name.length + extra.length)
      .u32(0x04034b50)
      .u16(r.zip64 ? VERSION_ZIP64 : VERSION_DEFAULT)
      .u16(FLAG_DESCRIPTOR | FLAG_UTF8)
      .u16(r.method)
      .u16(r.time)
      .u16(r.date)
      .u32(0)
      .u32(r.zip64 ? MAX32 : 0)
      .u32(r.zip64 ? MAX32 : 0)
      .u16(r.name.length)
      .u16(extra.length)
      .bytes(r.name)
      .bytes(extra).buf;
  }

  function descriptor(r) {
    const d = r.zip64 ? new Bytes(24).u32(0x08074b50).u32(r.crc).u64(r.csize).u64(r.usize) : new Bytes(16).u32(0x08074b50).u32(r.crc).u32(r.csize).u32(r.usize);
    return d.buf;
  }

  function centralRecord(r) {
    const big = { usize: r.usize >= MAX32, csize: r.csize >= MAX32, offset: r.offset >= MAX32 };
    const n = (big.usize ? 8 : 0) + (big.csize ? 8 : 0) + (big.offset ? 8 : 0);
    const extra = new Bytes(n ? 4 + n : 0);
    if (n) {
      extra.u16(1).u16(n);
      if (big.usize) extra.u64(r.usize);
      if (big.csize) extra.u64(r.csize);
      if (big.offset) extra.u64(r.offset);
    }
    const zip64 = r.zip64 || n > 0;
    return new Bytes(46 + r.name.length + extra.buf.length)
      .u32(0x02014b50)
      .u16((3 << 8) | (zip64 ? VERSION_ZIP64 : VERSION_DEFAULT)) // made on Unix: the mode below
      .u16(zip64 ? VERSION_ZIP64 : VERSION_DEFAULT)
      .u16(FLAG_DESCRIPTOR | FLAG_UTF8)
      .u16(r.method)
      .u16(r.time)
      .u16(r.date)
      .u32(r.crc)
      .u32(big.csize ? MAX32 : r.csize)
      .u32(big.usize ? MAX32 : r.usize)
      .u16(r.name.length)
      .u16(extra.buf.length)
      .u16(0)
      .u16(0)
      .u16(0)
      .u32((r.dir ? 0o40755 : 0o100644) * 65536 + (r.dir ? 0x10 : 0))
      .u32(big.offset ? MAX32 : r.offset)
      .bytes(r.name)
      .bytes(extra.buf).buf;
  }

  /** Write one entry's header, data (through the compressor) and descriptor; `chunks` is async. */
  async function writeEntry(r, chunks) {
    r.offset = pos;
    await put(localHeader(r));
    const start = pos;
    let crc = 0;
    let usize = 0;
    if (r.method === 0) {
      for await (const c of chunks) {
        crc = crc32(crc, c);
        usize += c.length;
        await put(c);
      }
    } else {
      const cs = new CompressionStream("deflate-raw");
      const writer = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      const drain = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          await put(value);
        }
      })();
      try {
        for await (const c of chunks) {
          crc = crc32(crc, c);
          usize += c.length;
          await writer.write(c);
        }
        await writer.close();
      } catch (e) {
        writer.abort(e).catch(() => {});
        await drain.catch(() => {});
        throw e;
      }
      await drain;
    }
    r.crc = crc >>> 0;
    r.usize = usize;
    r.csize = pos - start;
    await put(descriptor(r));
  }

  /** Cut the zip back to `size` after a file that didn't check out. */
  async function cutTo(size) {
    if (pos === size) return;
    if (!out?.truncate) throw new Coded("failed", "A file failed its check after part of it was written into the zip.", { detail: "the output can't be cut back" });
    await out.truncate(size);
    pos = size;
  }

  function record(parts, entry, dir = false) {
    const path = parts.join("/") + (dir ? "/" : "");
    const usize = entry?.usize ?? 0;
    const { time, date } = dosTime(mtimeOf(entry));
    const store = dir || usize === 0 || STORE.has(extensionOf(parts[parts.length - 1]));
    // Deflate can make incompressible data a little longer than it was.
    return { name: encoder.encode(path), dir, method: store ? 0 : 8, time, date, zip64: usize >= MAX32 - (MAX32 >>> 6), crc: 0, csize: 0, usize: 0, offset: 0 };
  }

  return {
    label,
    folder: null,
    renames: [],
    /** Only this sink's own size is known here: how big the zip became. */
    get bytesOnDisk() {
      return pos;
    },

    async mkdir(parts) {
      if (parts.length) dirs.push(parts);
    },

    /**
     * A file: its chunks wait in memory until it is this file's turn, then it is written into the
     * zip. Its last bytes, the descriptor and the next file's turn come with close().
     */
    async create(parts, entry) {
      const r = record(parts, entry);
      const held = [];
      let heldBytes = 0;
      let release = null; // set once it is this file's turn
      let feed = null; // the running writeEntry's input, once it is this file's turn
      let writing = null;
      let start = 0;
      let beginning = null;

      const begin = () => (beginning ||= takeTurn());
      const takeTurn = async () => {
        release = await turn();
        if (failed) throw failed;
        start = pos;
        const queue = [];
        let more = null;
        let ended = false;
        feed = {
          push(c) {
            queue.push(c);
            more?.();
          },
          end() {
            ended = true;
            more?.();
          },
        };
        const chunks = async function* () {
          for (;;) {
            while (queue.length) yield queue.shift();
            if (ended) return;
            await new Promise((r) => (more = r));
            more = null;
          }
        };
        writing = writeEntry(r, chunks());
        for (const c of held) feed.push(c);
        waiting -= heldBytes;
        held.length = 0;
        heldBytes = 0;
        wake();
      };

      return {
        async write(chunk) {
          if (!feed) {
            const c = chunk.slice();
            held.push(c);
            heldBytes += c.length;
            waiting += c.length;
            // Too much waiting in memory: wait for this file's turn (or for room) here.
            if (waiting >= MAX_WAITING) await Promise.race([begin(), new Promise((go) => wakers.push(go))]);
            return;
          }
          feed.push(chunk.slice());
        },
        async close() {
          try {
            await begin();
            feed.end();
            await writing;
            records.push(r);
          } catch (e) {
            failed ||= e;
            throw e;
          } finally {
            release?.();
          }
        },
        async abort() {
          waiting -= heldBytes;
          held.length = 0;
          heldBytes = 0;
          wake();
          if (beginning) await beginning.catch(() => {});
          if (!release) return;
          feed.end();
          await writing?.catch(() => {});
          try {
            await cutTo(start);
          } catch (e) {
            failed ||= e;
          } finally {
            release();
          }
        },
      };
    },

    /** The folders, the central directory and the end records; then the zip gets its name. */
    async finish() {
      if (failed) throw failed;
      const release = await turn();
      try {
        for (const parts of dirs) {
          const r = record(parts, null, true);
          r.offset = pos;
          await put(localHeader(r));
          await put(descriptor(r));
          records.push(r);
        }
        const cdStart = pos;
        for (const r of records) await put(centralRecord(r));
        const cdSize = pos - cdStart;
        const count = records.length;
        if (count >= MAX16 || cdStart >= MAX32 || cdSize >= MAX32) {
          const eocd64 = pos;
          await put(new Bytes(56).u32(0x06064b50).u64(44).u16(VERSION_ZIP64).u16(VERSION_ZIP64).u32(0).u32(0).u64(count).u64(count).u64(cdSize).u64(cdStart).buf);
          await put(new Bytes(20).u32(0x07064b50).u32(0).u64(eocd64).u32(1).buf);
        }
        await put(
          new Bytes(22)
            .u32(0x06054b50)
            .u16(0)
            .u16(0)
            .u16(Math.min(count, MAX16))
            .u16(Math.min(count, MAX16))
            .u32(Math.min(cdSize, MAX32))
            .u32(Math.min(cdStart, MAX32))
            .u16(0).buf,
        );
        await (await opened()).close();
      } finally {
        release();
      }
    },

    async abortAll() {
      await out?.abort().catch(() => {});
    },

    async begin(info) {
      return base.begin?.({ ...info, resume: false });
    },
    async end(ok) {
      return base.end?.(ok);
    },
    get held() {
      return base.held;
    },
  };
}
