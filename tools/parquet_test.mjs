// Tests the Parquet preview (extension/parquet.js) under Node. The Parquet files are written by
// tools/parquet_write.mjs as the test runs, so it needs no files from outside and runs the same
// on GitHub's CI:
//
//   node tools/parquet_test.mjs
//
// Checked: every column type the writer makes, null values, rows across row groups, each page
// compression the preview reads (none, Snappy with literals only, gzip, Zstandard), Brotli named
// as unreadable, files that aren't Parquet, and that a big file is previewed from a small part
// of its bytes.

import { NotParquet, parquetCell, parquetPreview } from "../extension/parquet.js";
import { COLUMNS, rowsOf, row, writeParquet } from "./parquet_write.mjs";

let failed = 0;
let passed = 0;
function check(ok, what, extra = "") {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${!ok && extra ? `  (${extra})` : ""}`);
}

/** hyparquet's AsyncBuffer over bytes in memory, counting what is read. */
function bufferOf(bytes) {
  const file = {
    byteLength: bytes.length,
    read: 0,
    slice(start, end = bytes.length) {
      file.read += end - start;
      return Promise.resolve(bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + end));
    },
  };
  return file;
}

// ------------------------------------------------------------------ the tests

const GROUPS = [rowsOf(0, 300), rowsOf(300, 200)];

// Zstandard: Node's own compressor where it has one (Node 22.15 and later), and raw blocks.
for (const codec of ["none", "snappy", "gzip", "zstd", "zstd-raw"]) {
  const file = bufferOf(writeParquet(COLUMNS, GROUPS, codec));
  try {
    const p = await parquetPreview(file, { rows: 200 });
    check(p.numRows === 500 && p.rowGroups === 2 && p.columns.length === 6, `${codec}: 500 rows, 2 row groups, 6 columns`, JSON.stringify({ n: p.numRows, g: p.rowGroups, c: p.columns.length }));
    check(p.blocked === null && p.rows.length === 200, `${codec}: first 200 rows read`, `${p.blocked} ${p.rows?.length}`);
    const types = p.columns.map((c) => c.type).join(",");
    check(types === "INT32,INT64,DOUBLE,STRING,BOOLEAN,STRING", `${codec}: column types ${types}`);
    check(p.columns[5].optional && !p.columns[0].optional, `${codec}: optional column marked`);
    const r = p.rows[199];
    const want = row(199);
    check(r.id === 199 && r.big === want[1] && r.score === 49.75 && r.name === want[3] && r.ok === false && r.note === "note 199", `${codec}: row 200 has the values written`, JSON.stringify(r, (k, v) => (typeof v === "bigint" ? String(v) : v)));
    check(p.rows[195].note === null && p.rows[0].note === null && p.rows[1].note === "note 1", `${codec}: nulls in the optional column`);
    if (codec === "none") {
      const all = await parquetPreview(file, { rows: 1000 });
      check(all.rows.length === 500 && all.rows[450].id === 450 && all.rows[299].id === 299 && all.rows[300].id === 300, "rows across both row groups, all 500");
    }
  } catch (e) {
    check(false, `${codec}: preview`, e.stack);
  }
}

// Brotli: the columns, no rows, and the compression named.
{
  const p = await parquetPreview(bufferOf(writeParquet(COLUMNS, GROUPS, "brotli")));
  check(p.blocked === "Brotli" && p.rows === null && p.columns.length === 6, `brotli: columns shown, rows not read (blocked: ${p.blocked})`);
}

// Not Parquet: a zip, an empty file, PAR1 at the start only.
for (const [what, bytes] of [
  ["a zip", Buffer.from("PK\x03\x04 this is not parquet at all")],
  ["an empty file", Buffer.alloc(0)],
  ["PAR1 at the start only", Buffer.concat([Buffer.from("PAR1"), Buffer.alloc(64)])],
]) {
  try {
    await parquetPreview(bufferOf(bytes));
    check(false, `not parquet: ${what} refused`);
  } catch (e) {
    check(e instanceof NotParquet && e.code === "not_parquet", `not parquet: ${what} refused`, e.message);
  }
}

// A broken footer gives an error, not a hang.
{
  const good = writeParquet(COLUMNS, GROUPS);
  const bad = Buffer.from(good);
  bad.fill(0x5a, bad.length - 200, bad.length - 8);
  try {
    await parquetPreview(bufferOf(bad));
    check(false, "broken footer: an error");
  } catch (e) {
    check(!(e instanceof NotParquet), `broken footer: an error (${String(e.message).slice(0, 60)})`);
  }
}

// A big file: 40 row groups of 25,000 rows. The preview reads the footer and the first row group's
// pages, not the whole file.
{
  const groups = Array.from({ length: 40 }, (_, g) => rowsOf(g * 25000, 25000));
  const bytes = writeParquet(COLUMNS, groups, "none");
  const file = bufferOf(bytes);
  const p = await parquetPreview(file, { rows: 200 });
  const share = file.read / bytes.length;
  check(p.numRows === 1_000_000 && p.rows.length === 200 && p.rows[199].id === 199, `big: 1,000,000 rows listed, first 200 read`);
  check(share < 0.1, `big: ${(file.read / 1048576).toFixed(1)} MB read of ${(bytes.length / 1048576).toFixed(1)} MB (${(share * 100).toFixed(1)}%)`);
}

// Cells.
{
  const cells = [
    [null, ""],
    [12n, "12"],
    [new Date(Date.UTC(2026, 11, 8, 10, 0, 0)), "2026-12-08T10:00:00.000Z"],
    [new Uint8Array([1, 2, 255]), "01 02 ff"],
    [{ a: 1n, b: [1, 2] }, '{"a":"1","b":[1,2]}'],
    ["x".repeat(600), `${"x".repeat(500)}...`],
  ];
  for (const [v, want] of cells) check(parquetCell(v) === want, `cell: ${String(want).slice(0, 30)}`, parquetCell(v));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
