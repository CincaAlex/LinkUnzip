// A small Parquet writer for the tests (tools/parquet_test.mjs, tools/e2e/extension.mjs): PLAIN
// version 1 data pages, required and optional columns of the basic types, several row groups, and
// a choice of page compression (none, Snappy with literals only, gzip, Brotli, Zstandard). Enough
// to check the preview; it is no general Parquet writer.

import zlib from "node:zlib";

// ------------------------------------------------------------------ Thrift compact protocol

class Thrift {
  constructor() {
    this.out = [];
    this.last = [0];
  }
  byte(b) {
    this.out.push(b & 0xff);
  }
  varint(n) {
    let v = BigInt(n);
    while (v >= 0x80n) {
      this.byte(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.byte(Number(v));
  }
  zigzag(n) {
    const v = BigInt(n);
    this.varint(v >= 0n ? v << 1n : (-v << 1n) - 1n);
  }
  field(id, type) {
    const delta = id - this.last.at(-1);
    if (delta > 0 && delta < 16) this.byte((delta << 4) | type);
    else {
      this.byte(type);
      this.zigzag(id);
    }
    this.last[this.last.length - 1] = id;
  }
  i32(id, v) {
    this.field(id, 5);
    this.zigzag(v);
  }
  i64(id, v) {
    this.field(id, 6);
    this.zigzag(v);
  }
  str(id, s) {
    this.field(id, 8);
    const b = Buffer.from(s);
    this.varint(b.length);
    for (const x of b) this.byte(x);
  }
  struct(id, fill) {
    this.field(id, 12);
    this.last.push(0);
    fill(this);
    this.byte(0);
    this.last.pop();
  }
  list(id, type, items, put) {
    this.field(id, 9);
    if (items.length < 15) this.byte((items.length << 4) | type);
    else {
      this.byte(0xf0 | type);
      this.varint(items.length);
    }
    for (const it of items) put(this, it);
  }
  listOfStructs(id, items, fill) {
    this.list(id, 12, items, (t, it) => {
      t.last.push(0);
      fill(t, it);
      t.byte(0);
      t.last.pop();
    });
  }
  bytes() {
    return Buffer.from(this.out);
  }
}

// ------------------------------------------------------------------ compressions

/** Snappy with literals only: valid, just not smaller. */
function snappy(data) {
  const out = [];
  let n = data.length;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  for (let i = 0; i < data.length; i += 65536) {
    const chunk = data.subarray(i, i + 65536);
    const len = chunk.length - 1;
    if (len < 60) out.push(len << 2);
    else if (len < 256) out.push(60 << 2, len);
    else out.push(61 << 2, len & 0xff, len >> 8);
    out.push(...chunk);
  }
  return Buffer.from(out);
}

/** A Zstandard frame of raw blocks (stored, uncompressed): valid for any reader. */
function zstdRaw(data) {
  const head = Buffer.alloc(13);
  head.writeUInt32LE(0xfd2fb528, 0);
  head[4] = 0xe0; // single segment, 8-byte content size, no checksum
  head.writeBigUInt64LE(BigInt(data.length), 5);
  const parts = [head];
  let i = 0;
  do {
    const chunk = data.subarray(i, i + 131072);
    i += chunk.length;
    const last = i >= data.length ? 1 : 0;
    const h = (chunk.length << 3) | last; // block type 0: raw
    parts.push(Buffer.from([h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff]), chunk);
  } while (i < data.length);
  return Buffer.concat(parts);
}

export const CODECS = { none: [0, (b) => b], snappy: [1, snappy], gzip: [2, (b) => zlib.gzipSync(b)], brotli: [4, (b) => zlib.brotliCompressSync(b)], zstd: [6, (b) => (zlib.zstdCompressSync ? zlib.zstdCompressSync(b) : zstdRaw(b))], "zstd-raw": [6, zstdRaw] };

// ------------------------------------------------------------------ Parquet writer

const TYPES = { BOOLEAN: 0, INT32: 1, INT64: 2, DOUBLE: 5, BYTE_ARRAY: 6 };

/** RLE runs of definition levels (bit width 1), with their 4-byte length in front. */
function defLevels(values) {
  const runs = [];
  for (let i = 0; i < values.length; ) {
    const d = values[i] === null ? 0 : 1;
    let j = i;
    while (j < values.length && (values[j] === null ? 0 : 1) === d) j++;
    let n = (j - i) << 1;
    while (n >= 0x80) {
      runs.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    runs.push(n, d);
    i = j;
  }
  const len = Buffer.alloc(4);
  len.writeUInt32LE(runs.length);
  return Buffer.concat([len, Buffer.from(runs)]);
}

function plainValues(type, values) {
  const vs = values.filter((v) => v !== null);
  if (type === "BOOLEAN") {
    const b = Buffer.alloc(Math.ceil(vs.length / 8));
    vs.forEach((v, i) => v && (b[i >> 3] |= 1 << (i & 7)));
    return b;
  }
  if (type === "BYTE_ARRAY") {
    return Buffer.concat(
      vs.flatMap((v) => {
        const s = Buffer.from(v);
        const l = Buffer.alloc(4);
        l.writeUInt32LE(s.length);
        return [l, s];
      }),
    );
  }
  const size = type === "INT32" ? 4 : 8;
  const b = Buffer.alloc(vs.length * size);
  vs.forEach((v, i) => (type === "INT32" ? b.writeInt32LE(v, i * 4) : type === "INT64" ? b.writeBigInt64LE(BigInt(v), i * 8) : b.writeDoubleLE(v, i * 8)));
  return b;
}

/**
 * A Parquet file. `columns`: [{name, type, optional, converted}] with `converted` 0 for UTF8;
 * `groups`: row groups, each a list of rows (arrays in column order).
 */
export function writeParquet(columns, groups, codec = "none") {
  const [codecId, compress] = CODECS[codec];
  const parts = [Buffer.from("PAR1")];
  let pos = 4;
  const rowGroups = [];
  for (const rows of groups) {
    const chunks = [];
    columns.forEach((col, ci) => {
      const values = rows.map((r) => r[ci]);
      const raw = Buffer.concat([col.optional ? defLevels(values) : Buffer.alloc(0), plainValues(col.type, values)]);
      const body = compress(raw);
      const ph = new Thrift();
      ph.i32(1, 0); // DATA_PAGE
      ph.i32(2, raw.length);
      ph.i32(3, body.length);
      ph.struct(5, (t) => {
        t.i32(1, values.length);
        t.i32(2, 0); // PLAIN
        t.i32(3, 3); // RLE
        t.i32(4, 3);
      });
      ph.byte(0);
      const header = ph.bytes();
      const start = pos;
      parts.push(header, body);
      pos += header.length + body.length;
      chunks.push({ col, start, size: header.length + body.length, usize: header.length + raw.length, count: values.length });
    });
    rowGroups.push({ chunks, rows: rows.length });
  }
  const m = new Thrift();
  m.i32(1, 1);
  m.listOfStructs(2, [null, ...columns], (t, c) => {
    if (!c) {
      t.str(4, "schema");
      t.i32(5, columns.length);
      return;
    }
    t.i32(1, TYPES[c.type]);
    t.i32(3, c.optional ? 1 : 0);
    t.str(4, c.name);
    if (c.converted !== undefined) t.i32(6, c.converted);
  });
  m.i64(3, groups.reduce((n, g) => n + g.length, 0));
  m.listOfStructs(4, rowGroups, (t, g) => {
    t.listOfStructs(1, g.chunks, (u, ch) => {
      u.i64(2, ch.start);
      u.struct(3, (v) => {
        v.i32(1, TYPES[ch.col.type]);
        v.list(2, 5, [0, 3], (w, e) => w.zigzag(e));
        v.list(3, 8, [ch.col.name], (w, s) => {
          const b = Buffer.from(s);
          w.varint(b.length);
          for (const x of b) w.byte(x);
        });
        v.i32(4, codecId);
        v.i64(5, ch.count);
        v.i64(6, ch.usize);
        v.i64(7, ch.size);
        v.i64(9, ch.start);
      });
    });
    t.i64(2, g.chunks.reduce((n, c) => n + c.usize, 0));
    t.i64(3, g.rows);
  });
  m.str(6, "linkunzip parquet_test");
  m.byte(0);
  const meta = m.bytes();
  const len = Buffer.alloc(4);
  len.writeUInt32LE(meta.length);
  parts.push(meta, len, Buffer.from("PAR1"));
  return Buffer.concat(parts);
}

// ------------------------------------------------------------------ the test table

/** The test table: six columns, one of them optional (every fifth value is null). */
export const COLUMNS = [
  { name: "id", type: "INT32" },
  { name: "big", type: "INT64" },
  { name: "score", type: "DOUBLE" },
  { name: "name", type: "BYTE_ARRAY", converted: 0 },
  { name: "ok", type: "BOOLEAN" },
  { name: "note", type: "BYTE_ARRAY", converted: 0, optional: true },
];
export const row = (i) => [i, 9007199254740993n + BigInt(i), i / 4, `name ${i} é`, i % 3 === 0, i % 5 === 0 ? null : `note ${i}`];
export const rowsOf = (from, n) => Array.from({ length: n }, (_, k) => row(from + k));
