// Parquet preview: a .parquet file's columns, row count and first rows, read with hyparquet
// (vendor/hyparquet). Parquet keeps its schema in a footer at the end of the file, so the footer
// is read first and then only the column chunks of the first rows: on a file that can be read
// in parts (stored in the archive) that is a few Range requests, however big the file is.
//
// Snappy is built into hyparquet; gzip pages go through pako and Zstandard pages through fzstd.
// Brotli, LZ4 and LZO pages can't be read: the columns are still shown, without rows.
//
// `file` is hyparquet's AsyncBuffer: { byteLength, slice(start, end) -> ArrayBuffer }.

import { parquetMetadataAsync, parquetReadObjects, parquetSchema } from "./vendor/hyparquet/index.js";
import { decompress as zstd } from "./vendor/fzstd.js";
import { Inflate } from "./vendor/pako-inflate.js";

/** Page compressions the preview reads. */
export const READABLE = new Set(["UNCOMPRESSED", "SNAPPY", "GZIP", "ZSTD"]);
const NAMES = { BROTLI: "Brotli", LZ4: "LZ4", LZ4_RAW: "LZ4", LZO: "LZO" };
const CELL_CHARS = 500;
const BINARY_SHOWN = 16; // bytes of a binary value shown as hex

function gunzip(input) {
  const inf = new Inflate();
  inf.push(input, true);
  if (inf.err) throw new Error(`gzip: ${inf.msg || inf.err}`);
  return inf.result;
}

const compressors = { GZIP: gunzip, ZSTD: (input) => zstd(input) };

/** Thrown for a file without "PAR1" at both ends. */
export class NotParquet extends Error {
  constructor() {
    super("not a Parquet file");
    this.code = "not_parquet";
  }
}

const isPar1 = (buf) => {
  const b = new Uint8Array(buf);
  return b.length === 4 && b[0] === 0x50 && b[1] === 0x41 && b[2] === 0x52 && b[3] === 0x31;
};

/** A column's type as one short word: its logical type when it has one, else the stored type. */
function typeOf(el, children) {
  if (children?.length) return el.converted_type === "LIST" || el.logical_type?.type === "LIST" ? "LIST" : el.converted_type === "MAP" || el.logical_type?.type === "MAP" ? "MAP" : "STRUCT";
  const lt = el.logical_type;
  if (lt?.type === "TIMESTAMP" || lt?.type === "TIME") return `${lt.type} (${String(lt.unit).toLowerCase()})`;
  if (lt?.type === "DECIMAL") return `DECIMAL(${lt.precision}, ${lt.scale})`;
  if (lt?.type === "INTEGER") return `${lt.isSigned ? "INT" : "UINT"}${lt.bitWidth}`;
  if (lt?.type) return lt.type;
  if (el.converted_type) return el.converted_type === "UTF8" ? "STRING" : el.converted_type;
  return el.type ?? "?";
}

/**
 * The footer and the first `rows` rows. Returns { numRows, rowGroups, createdBy, columns:
 * [{name, type, optional}], codecs, blocked, rows }; `blocked` names a compression the preview
 * can't read (then `rows` is null).
 */
export async function parquetPreview(file, { rows = 200 } = {}) {
  if (file.byteLength < 12) throw new NotParquet();
  const [head, tail] = await Promise.all([file.slice(0, 4), file.slice(file.byteLength - 4, file.byteLength)]);
  if (!isPar1(head) || !isPar1(tail)) throw new NotParquet();
  const metadata = await parquetMetadataAsync(file);
  const schema = parquetSchema(metadata);
  const columns = schema.children.map((c) => ({ name: c.element.name, type: typeOf(c.element, c.children), optional: c.element.repetition_type === "OPTIONAL" }));
  const numRows = Number(metadata.num_rows);
  const codecs = [...new Set(metadata.row_groups.flatMap((g) => g.columns.map((c) => c.meta_data?.codec).filter(Boolean)))];
  const bad = codecs.find((c) => !READABLE.has(c));
  const blocked = bad ? NAMES[bad] || bad : null;
  let data = null;
  if (!blocked) data = numRows > 0 ? await parquetReadObjects({ file, metadata, rowStart: 0, rowEnd: Math.min(rows, numRows), compressors }) : [];
  return { numRows, rowGroups: metadata.row_groups.length, createdBy: metadata.created_by || "", columns, codecs, blocked, rows: data };
}

const hex = (b) => Array.from(b.subarray(0, BINARY_SHOWN), (x) => x.toString(16).padStart(2, "0")).join(" ") + (b.length > BINARY_SHOWN ? " ..." : "");

function plain(v) {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (v instanceof Uint8Array) return hex(v);
  return v;
}

/** One value as a table cell: text as it is, numbers and dates written out, the rest as JSON. */
export function parquetCell(v) {
  if (v === null || v === undefined) return "";
  const p = plain(v);
  const s = typeof p === "string" ? p : typeof p === "object" ? JSON.stringify(p, (k, x) => plain(x)) : String(p);
  return s.length > CELL_CHARS ? `${s.slice(0, CELL_CHARS)}...` : s;
}
