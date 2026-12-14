// Tests for the ISO reader (extension/engine/iso.js), run under Node with the images that
// tools/make_iso_fixtures.py writes into %LOCALAPPDATA%\zipstream-test\iso:
//
//   %LOCALAPPDATA%\linkunzip-venv\Scripts\python tools\make_iso_fixtures.py
//   node tools/iso_test.mjs
//
// Every image is served by a small local HTTP server with Range support and read through the
// real Source class. Each file is extracted the way extract.js does it (the plan's check, the
// format's units, one Range request per span, a dropped connection carried on where the format
// allows it) and compared with the SHA-256 in the manifest.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { isoFormat } from "../extension/engine/iso.js";
import { Filter, check } from "../extension/engine/plan.js";
import { ByteReader, RETRY, Source } from "../extension/engine/source.js";
import { isTransient } from "../extension/engine/errors.js";

const DIR = path.join(process.env.LOCALAPPDATA || ".", "zipstream-test", "iso");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(DIR, "manifest.json"), "utf8"));
RETRY.baseMs = 5;
let failures = 0;
let passes = 0;

function ok(cond, what, extra = "") {
  if (cond) passes += 1;
  else failures += 1;
  console.log(`${cond ? "PASS" : "FAIL"}  ${what}${!cond && extra ? `\n      ${extra}` : ""}`);
}

// ------------------------------------------------------------------------------------------
// The server
// ------------------------------------------------------------------------------------------

const st = { requests: 0, cut: null };
const server = http.createServer((req, res) => {
  const file = path.join(DIR, decodeURIComponent(req.url.slice(1)));
  if (!file.startsWith(DIR) || !fs.existsSync(file)) {
    res.writeHead(404);
    return res.end();
  }
  st.requests += 1;
  const data = fs.readFileSync(file);
  const headers = { "Content-Type": "application/octet-stream", ETag: `"${data.length}"`, "Accept-Ranges": "bytes" };
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
  if (!m) {
    res.writeHead(200, { ...headers, "Content-Length": data.length });
    return res.end(data);
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
  if (start >= data.length) {
    res.writeHead(416, { "Content-Range": `bytes */${data.length}` });
    return res.end();
  }
  res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${data.length}`, "Content-Length": String(end - start + 1) });
  const body = data.subarray(start, end + 1);
  // A connection cut once at a given byte of a given file.
  const c = st.cut;
  if (c && c.times > 0 && req.url.endsWith(c.name) && start < c.at && end >= c.at) {
    c.times -= 1;
    res.write(body.subarray(0, c.at - start), () => setTimeout(() => res.destroy(), 20));
    return;
  }
  res.end(body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const urlOf = (name) => `${base}/${encodeURIComponent(name)}`;

const sha = (parts) => {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex");
};

async function open(name) {
  const src = await Source.probe(urlOf(name));
  const before = st.requests;
  const index = await isoFormat.readIndex(src);
  return { src, index, requests: st.requests - before };
}

/** Extract what `filter` picks, as extract.js does: `{name: {sha256, size}}`, plus stats. */
async function extractAll(src, index, filter = new Filter(), jobs = 3) {
  const checked = check(index, filter, isoFormat);
  const spans = isoFormat.units(checked.files, jobs, index);
  const out = {};
  let requests = 0;
  let retries = 0;
  for (const span of spans) {
    let reader = null;
    try {
      for (const file of span.files) {
        const e = file.entry;
        const carry = { started: false, written: 0, dataStart: 0, parts: [] };
        for (let attempt = 1; ; attempt++) {
          try {
            if (!reader) {
              const from = carry.started ? carry.dataStart + carry.written : e.offset;
              requests += 1;
              const resp = await src.openRange(from, span.end);
              reader = new ByteReader(resp.body, from);
            }
            if (!carry.started) {
              await isoFormat.openEntry(reader, e, null, null);
              carry.dataStart = reader.pos;
              carry.started = true;
            }
            for await (const c of isoFormat.chunks(reader, e, () => {}, carry.written, null)) {
              carry.parts.push(c.slice());
              carry.written += c.length;
            }
            isoFormat.checkEnd(e, carry.written, null);
            break;
          } catch (err) {
            reader?.cancel();
            reader = null;
            if (!isTransient(err) || attempt >= RETRY.attempts) throw err;
            retries += 1;
            if (!isoFormat.carriesOn(e)) Object.assign(carry, { started: false, written: 0, parts: [] });
          }
        }
        out[e.name] = { sha256: sha(carry.parts), size: carry.written };
      }
    } finally {
      reader?.cancel();
    }
  }
  return { out, requests, retries, spans: spans.length, leftOut: checked.leftOut || [] };
}

async function readBody(src, e, opts) {
  const parts = [];
  const r = isoFormat.body(src, e, null, opts).getReader();
  for (;;) {
    const x = await r.read();
    if (x.done) break;
    parts.push(x.value);
  }
  return Buffer.concat(parts);
}

async function expectError(what, fn, { code, text }) {
  try {
    await fn();
    ok(false, what, "no error");
  } catch (e) {
    ok((!code || e.code === code) && (!text || String(e.message).includes(text)), what, `got ${e.code}: ${e.message}`);
  }
}

// ------------------------------------------------------------------------------------------
// Images that read and extract
// ------------------------------------------------------------------------------------------

const isDir = (e) => e.name.endsWith("/");

async function wholeImage(name, { names } = {}) {
  const want = MANIFEST[name];
  const { src, index, requests } = await open(name);
  const files = index.entries.filter((e) => !isDir(e) && e.link == null).map((e) => e.name).sort();
  const dirs = index.entries.filter(isDir).map((e) => e.name).sort();
  const links = index.entries.filter((e) => e.link != null).map((e) => e.name).sort();
  const wantFiles = Object.keys(want.files).sort();
  ok(JSON.stringify(files) === JSON.stringify(wantFiles), `${name}: lists the ${wantFiles.length} files with their names${names ? ` (${names})` : ""}`, `got ${JSON.stringify(files.slice(0, 8))} want ${JSON.stringify(wantFiles.slice(0, 8))}`);
  ok(JSON.stringify(dirs) === JSON.stringify(want.dirs), `${name}: lists the ${want.dirs.length} folders`, `got ${JSON.stringify(dirs)} want ${JSON.stringify(want.dirs)}`);
  ok(JSON.stringify(links) === JSON.stringify(want.links), `${name}: lists ${want.links.length} symbolic link${want.links.length === 1 ? "" : "s"}`, `got ${JSON.stringify(links)}`);
  const sizes = index.entries.filter((e) => want.files[e.name]).every((e) => e.usize === want.files[e.name].size && e.crc === null);
  ok(sizes, `${name}: sizes as written, no checksum`);
  const r = await extractAll(src, index);
  const bad = wantFiles.filter((n) => r.out[n]?.sha256 !== want.files[n].sha256);
  ok(bad.length === 0, `${name}: all ${wantFiles.length} files extract with the right SHA-256 (${r.spans} spans, ${r.requests} requests; the index took ${requests})`, `differ: ${bad.slice(0, 5).join(", ")}`);
  ok(r.leftOut.length === want.links.length, `${name}: links left out, not refused (${r.leftOut.map((x) => x.join(": ")).join(", ") || "none"})`);
  // The cached form gives the same index.
  const again = isoFormat.indexFromRaw(JSON.parse(JSON.stringify(index.raw)));
  ok(JSON.stringify(again.entries) === JSON.stringify(index.entries), `${name}: the cached index parses back the same`);
  return { src, index };
}

const plain = await wholeImage("plain.iso", { names: "ISO 9660 without ;1 and a trailing dot" });
{
  const { src, index } = plain;
  ok(index.names === "plain", "plain.iso: read as plain ISO 9660");
  const many = index.entries.filter((e) => e.name.startsWith("MANY/") && !isDir(e)).length;
  ok(many === 240, `plain.iso: a folder of 240 records over several sectors (${many})`);
  const big = index.entries.find((e) => e.name === "DIR1/BIG.BIN");
  const same = index.entries.find((e) => e.name === "SAME.BIN");
  ok(big.offset === same.offset, "plain.iso: two names share one extent (a hard link)");
  const r = await extractAll(src, index, new Filter([], { paths: ["DIR1/BIG.BIN", "SAME.BIN"] }), 1);
  ok(r.out["SAME.BIN"]?.sha256 === MANIFEST["plain.iso"].files["SAME.BIN"].sha256 && r.out["DIR1/BIG.BIN"]?.sha256 === r.out["SAME.BIN"]?.sha256 && r.spans === 2, `plain.iso: both names extract together, each in its own span (${r.spans} spans, one job)`);
  const data = fs.readFileSync(path.join(DIR, "plain.iso")).subarray(big.offset, big.offset + big.usize);
  const part = await readBody(src, big, { skip: 1000, limit: 5000 });
  ok(Buffer.compare(part, data.subarray(1000, 6000)) === 0, "plain.iso: body() with skip and limit gives those bytes");
  const whole = await readBody(src, big, {});
  ok(Buffer.compare(whole, data) === 0, "plain.iso: body() gives the whole file");
  ok(isoFormat.storedAsIs(big) && (await isoFormat.dataStart(src, big)) === big.offset, "plain.iso: a file is stored as is, its data starts at its extent");
  const empty = index.entries.find((e) => e.name === "EMPTY.BIN");
  ok(empty.usize === 0 && (await readBody(src, empty, {})).length === 0, "plain.iso: an empty file reads as empty");
  const er = await extractAll(src, index, new Filter([], { paths: ["EMPTY.BIN"] }));
  ok(er.out["EMPTY.BIN"]?.size === 0, `plain.iso: an empty file picked alone extracts (${er.requests} request)`);
  // A connection dropped in the middle of a file carries on from the next byte.
  st.cut = { name: "plain.iso", at: big.offset + 123_457, times: 1 };
  const cut = await extractAll(src, index, new Filter([], { paths: ["DIR1/BIG.BIN"] }));
  ok(cut.out["DIR1/BIG.BIN"]?.sha256 === MANIFEST["plain.iso"].files["DIR1/BIG.BIN"].sha256 && cut.retries === 1 && cut.requests === 2, `plain.iso: a dropped connection, the file carries on from the next byte (${cut.retries} retries, ${cut.requests} requests)`);
  st.cut = null;
}

await wholeImage("blocks512.iso", { names: "512-byte blocks" });
const jol = await wholeImage("joliet.iso", { names: "Joliet, non-ASCII" });
ok(jol.index.names === "joliet", "joliet.iso: read from the Joliet tree");
const rr = await wholeImage("rr.iso", { names: "Rock Ridge, long names in CE areas, 10 levels deep" });
{
  const { index } = rr;
  ok(index.names === "rr", "rr.iso: read with Rock Ridge names");
  ok(!index.entries.some((e) => /rr_moved/i.test(e.name)), "rr.iso: rr_moved is not listed, its folder is back in its place");
  const link = index.entries.find((e) => e.link != null);
  ok(link?.link === "Mixed Case Dir/lower case.txt" && isoFormat.leftOut(link) === "a symbolic link" && !isoFormat.unsupported(link), `rr.iso: the symlink's target is ${JSON.stringify(link?.link)}, left out`);
  const long = index.entries.find((e) => e.name.startsWith("a-very-long"));
  ok(long?.name.length === 232, `rr.iso: a ${long?.name.length}-character Rock Ridge name`);
}
const rj = await wholeImage("rr-joliet.iso", { names: "Rock Ridge wins over Joliet" });
ok(rj.index.names === "rr", "rr-joliet.iso: Rock Ridge names, not Joliet ones");
await wholeImage("udf-both.iso", { names: "UDF bridge with files on both sides" });

{
  const name = "multi.iso";
  const { src, index } = await wholeImage(name, { names: "multi-extent files" });
  const want = MANIFEST[name].files;
  const multi = index.entries.find((e) => e.name === "MULTI.BIN");
  const gap = index.entries.find((e) => e.name === "ZPX.BIN");
  ok(multi?.extents?.length === 3 && isoFormat.carriesOn(multi) && !isoFormat.storedAsIs(multi), "multi.iso: MULTI.BIN is one entry of 3 contiguous extents, carries on, not one plain range");
  ok(gap?.extents?.length === 2 && !isoFormat.carriesOn(gap), "multi.iso: ZPX.BIN is 2 extents with another file's data between them");
  const data = fs.readFileSync(path.join(DIR, name));
  const logical = Buffer.concat(gap.extents.map(([s, l]) => data.subarray(s, s + l)));
  const part = await readBody(src, gap, { skip: 2000, limit: 1000 });
  ok(Buffer.compare(part, logical.subarray(2000, 3000)) === 0, "multi.iso: body() across the gap between two extents");
  ok(sha([await readBody(src, gap, {})]) === want["ZPX.BIN"].sha256, "multi.iso: body() of a whole multi-extent file");
  st.cut = { name, at: multi.extents[1][0] + 100, times: 1 };
  const cut = await extractAll(src, index, new Filter([], { paths: ["MULTI.BIN"] }));
  ok(cut.out["MULTI.BIN"]?.sha256 === want["MULTI.BIN"].sha256 && cut.retries === 1, "multi.iso: a drop inside the second extent carries on");
  st.cut = { name, at: gap.extents[1][0] + 100, times: 1 };
  const cut2 = await extractAll(src, index, new Filter([], { paths: ["ZPX.BIN"] }));
  ok(cut2.out["ZPX.BIN"]?.sha256 === want["ZPX.BIN"].sha256 && cut2.retries === 1, "multi.iso: a drop in a file with a gap starts the file again");
  st.cut = null;
}

// ------------------------------------------------------------------------------------------
// UDF and hostile images
// ------------------------------------------------------------------------------------------

const UDF = { code: "udf", text: "This ISO uses UDF, which LinkUnzip can't read yet." };
await expectError("udf-bridge.iso: only a README in the ISO 9660 tree, UDF next to it: the udf error", () => open("udf-bridge.iso"), UDF);
await expectError("udf-only.iso: a UDF recognition sequence and no ISO 9660 at all: the udf error", () => open("udf-only.iso"), UDF);
await expectError("loop.iso: a folder pointing back at the root is refused", () => open("loop.iso"), { code: "failed", text: "loop" });
await expectError("huge-dir.iso: a 4 GB folder is refused before anything is fetched", () => open("huge-dir.iso"), { code: "failed", text: "past the end of the image" });
await expectError("ce-out.iso: a continuation area outside the image is refused", () => open("ce-out.iso"), { code: "failed", text: "continuation area" });
{
  const before = st.requests;
  await open("huge-dir.iso").catch(() => {});
  ok(st.requests - before <= 6, `huge-dir.iso: refused after ${st.requests - before} small requests`);
}
{
  const { src, index } = await open("past-end.iso");
  ok(index.entries.some((e) => e.name === "README.TXT"), "past-end.iso: lists the file whose extent lies past the end");
  await expectError("past-end.iso: picking it is refused", () => extractAll(src, index), { code: "failed", text: "past the end of the image" });
  const rest = await extractAll(src, index, new Filter([], { exclude: ["README.TXT"] }));
  ok(rest.out["DIR1/BIG.BIN"]?.sha256 === MANIFEST["plain.iso"].files["DIR1/BIG.BIN"].sha256, "past-end.iso: the other files still extract");
}
{
  const { src, index } = await open("rr-names.iso");
  const names = index.entries.map((e) => e.name).sort();
  ok(JSON.stringify(names) === JSON.stringify(MANIFEST["rr-names.iso"].names), `rr-names.iso: names ".." and "a/b" are listed as ${JSON.stringify(names)}`);
  ok(index.entries.filter((e) => e.badName).length === 2, "rr-names.iso: both are marked as hostile");
  await expectError('rr-names.iso: ".." is refused when picked', () => extractAll(src, index, new Filter([], { paths: [".."] })), { code: "failed", text: ".." });
  await expectError('rr-names.iso: "a/b" is refused when picked', () => extractAll(src, index, new Filter([], { paths: ["a_b"] })), { code: "failed", text: '"/"' });
  const fine = await extractAll(src, index, new Filter([], { paths: ["fine.txt"] }));
  ok(fine.out["fine.txt"]?.sha256 === MANIFEST["rr-names.iso"].files["fine.txt"].sha256, "rr-names.iso: the good file still extracts");
}
await expectError("a file without volume descriptors is not an ISO", async () => {
  const src = await Source.probe(urlOf("manifest.json"));
  await isoFormat.readIndex(src);
}, { code: "failed" });

server.close();
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
