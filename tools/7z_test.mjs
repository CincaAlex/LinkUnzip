// Tests for the .7z reader (extension/engine/7z), under Node, with the archives that
// tools/make_7z_fixtures.py writes into %LOCALAPPDATA%\zipstream-test\7z:
//
//   node tools/7z_test.mjs
//
// The archives are served by a small local HTTP server with Range support and read through the
// real Source class (MultiSource for the .7z.001 cut). Files are extracted the way
// extension/engine/extract.js runs a job (plan.check, units, one Range request per span,
// openUnit, openEntry, chunks, checkEnd) and compared with the SHA-256 in manifest.json.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { sevenZipFormat as fmt, costOf } from "../extension/engine/7z/format.js";
import { sevenZipKey, Sha256 } from "../extension/engine/7z/aes.js";
import { Filter, check } from "../extension/engine/plan.js";
import { ByteReader, MultiSource, Source } from "../extension/engine/source.js";
import { crc32 } from "../extension/engine/crc32.js";

const DIR = path.join(process.env.LOCALAPPDATA || "", "zipstream-test", "7z");
if (!fs.existsSync(path.join(DIR, "manifest.json"))) {
  console.log(`FAIL  no fixtures in ${DIR}: run tools/make_7z_fixtures.py with the venv's Python first`);
  process.exit(1);
}
const MANIFEST = JSON.parse(fs.readFileSync(path.join(DIR, "manifest.json"), "utf8"));
let failures = 0;

function report(ok, what, extra = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra ? `\n      ${extra}` : ""}`);
}

async function expectError(what, fn, { code, text } = {}) {
  try {
    await fn();
    report(false, what, "no error");
  } catch (e) {
    const msg = `${e?.message || e} ${e?.detail || ""}`;
    report((!code || e?.code === code) && (!text || msg.includes(text)), what, `got ${e?.code}: ${msg}`);
  }
}

const sha256 = (parts) => {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex");
};

// ------------------------------------------------------------------------------------------
// A tiny HTTP server with Range support
// ------------------------------------------------------------------------------------------

function serve() {
  const st = { requests: 0, cutAfter: null };
  const server = http.createServer((req, res) => {
    const file = path.join(DIR, decodeURIComponent(req.url.slice(1)));
    if (!file.startsWith(DIR) || !fs.existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    st.requests += 1;
    const data = fs.readFileSync(file);
    const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    const headers = { "Content-Type": "application/x-7z-compressed", ETag: `"${data.length}"`, "Accept-Ranges": "bytes" };
    if (!r) {
      res.writeHead(200, { ...headers, "Content-Length": data.length });
      return res.end(data);
    }
    const start = Number(r[1]);
    const end = r[2] ? Math.min(Number(r[2]), data.length - 1) : data.length - 1;
    if (start >= data.length) {
      res.writeHead(416, { "Content-Range": `bytes */${data.length}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${data.length}`, "Content-Length": end - start + 1 });
    let body = data.subarray(start, end + 1);
    if (st.cutAfter != null) {
      // one dropped connection: the response stops early
      body = body.subarray(0, st.cutAfter);
      st.cutAfter = null;
      res.write(body);
      return res.destroy();
    }
    res.end(body);
  });
  return new Promise((resolve) => {
    const tryPort = (port) => {
      server.once("error", () => tryPort(port + 1));
      server.listen(port, "127.0.0.1", () => resolve({ st, url: (n) => `http://127.0.0.1:${port}/${encodeURIComponent(n)}`, close: () => new Promise((r) => server.close(r)) }));
    };
    tryPort(8300);
  });
}

// ------------------------------------------------------------------------------------------
// Extraction the way extract.js runs it
// ------------------------------------------------------------------------------------------

/** Every picked file's bytes by name: spans, one request each, openUnit/openEntry/chunks/checkEnd. */
async function extractAll(src, index, { password = null, jobs = 3, passSrc = true, filter = new Filter() } = {}) {
  const checked = check(index, filter, fmt);
  const locked = checked.files.find((f) => fmt.isLocked(f.entry));
  if (locked) await fmt.checkPassword(src, locked.entry, password);
  const spans = fmt.units(checked.files, jobs, index);
  const out = new Map();
  let downloaded = 0;
  for (const span of spans) {
    const from = span.from ?? span.files[0].entry.offset;
    const resp = await src.openRange(from, span.end);
    const reader = new ByteReader(resp.body, from);
    // extract.js passes (reader, span, password); the 7z format also takes `src`, so BCJ2's
    // small packed streams come with their own requests instead of through memory.
    const unit = await fmt.openUnit(reader, span, password, passSrc ? src : null);
    try {
      for (const file of span.files) {
        const dec = await fmt.openEntry(reader, file.entry, password, unit);
        const parts = [];
        let crc = 0;
        let size = 0;
        for await (const c of fmt.chunks(reader, file.entry, (n) => (downloaded += n), 0, dec)) {
          if (size + c.length > file.entry.usize) throw new Error("more data than the entry's size");
          parts.push(c.slice());
          crc = crc32(crc, c);
          size += c.length;
        }
        fmt.checkEnd(file.entry, size, crc);
        out.set(file.entry.name, sha256(parts));
      }
    } finally {
      reader.cancel();
    }
  }
  return { out, spans, dirs: checked.dirs.map((d) => d.join("/")), downloaded };
}

async function bodyBytes(src, e, password, opts) {
  const r = fmt.body(src, e, password, opts).getReader();
  const parts = [];
  for (;;) {
    const x = await r.read();
    if (x.done) break;
    parts.push(x.value);
  }
  return Buffer.concat(parts);
}

async function open(s, name, m) {
  if (m.parts) return MultiSource.probe(m.parts.map((p) => s.url(p)), { credentials: "omit", split: "cut" });
  return Source.probe(s.url(name), { credentials: "omit" });
}

const sameEntries = (a, b) => a.length === b.length && a.every((e, i) => e.name === b[i].name && e.usize === b[i].usize && e.crc === b[i].crc && e.folder === b[i].folder && e.folderPos === b[i].folderPos && e.csize === b[i].csize);

// ------------------------------------------------------------------------------------------
// The checks
// ------------------------------------------------------------------------------------------

async function goodArchive(s, name, m) {
  const src = await open(s, name, m);
  const index = await fmt.readIndex(src, { password: m.password });
  const files = index.entries.filter((e) => !fmt.isDir(e));
  report(index.kind === "7z" && files.length === Object.keys(m.files).length, `${name}: index lists ${files.length} files`, JSON.stringify(index.entries.map((e) => e.name)));
  const again = fmt.indexFromRaw(JSON.parse(JSON.stringify(index.raw)));
  report(sameEntries(index.entries, again.entries), `${name}: the cached index (JSON) gives the same entries`);
  if (m.unsupported) {
    // An empty file has no method to refuse: the first file that has one.
    const e = files.find((x) => x.usize > 0) || files[0];
    report(String(fmt.unsupported(e)).includes(m.unsupported) && String(fmt.unsupportedShort(e)).includes(m.unsupported), `${name}: unsupported says "${fmt.unsupported(e)}" / "${fmt.unsupportedShort(e)}"`);
    await expectError(`${name}: picking it is refused`, () => extractAll(src, index), { code: "unsupported_entries", text: m.unsupported });
    return;
  }
  const { out, spans, dirs } = await extractAll(src, index, { password: m.password });
  const bad = Object.entries(m.files).filter(([n, info]) => out.get(n) !== info.sha256);
  report(!bad.length && out.size === Object.keys(m.files).length, `${name}: ${out.size} files extracted in ${spans.length} span(s), all SHA-256 match`, bad.map(([n]) => n).join(", "));
  if (m.dirs?.length) report(m.dirs.every((d) => dirs.includes(d)), `${name}: folders ${m.dirs.join(", ")}`, JSON.stringify(dirs));
  // the preview path: every file (up to 40) read on its own through body()
  let okBodies = 0;
  const sample = files.slice(0, 40);
  for (const e of sample) {
    const b = await bodyBytes(src, e, m.password, {});
    if (sha256([b]) === m.files[e.name].sha256) okBodies += 1;
  }
  report(okBodies === sample.length, `${name}: body() gives the right bytes for ${okBodies}/${sample.length} files`);
  return { src, index };
}

async function run() {
  const s = await serve();
  try {
    const ctx = {};
    for (const [name, m] of Object.entries(MANIFEST)) {
      if (m.error) continue;
      try {
        ctx[name] = await goodArchive(s, name, m);
      } catch (e) {
        report(false, `${name}: reads and extracts`, `${e?.code}: ${e?.message} ${e?.detail || ""}\n${e?.stack}`);
      }
    }

    // -- hostile -----------------------------------------------------------------------------
    for (const [name, m] of Object.entries(MANIFEST)) {
      if (!m.error) continue;
      await expectError(`${name}: refused (${m.error})`, async () => {
        const src = await open(s, name, m);
        const index = await fmt.readIndex(src, {});
        await extractAll(src, index);
      }, { text: m.error });
    }
    // the bomb guard also holds when the file is read through body()
    {
      const src = await Source.probe(s.url("h_bomb_lzma2.7z"));
      const index = await fmt.readIndex(src, {});
      await expectError("h_bomb_lzma2.7z: body() refuses the extra data", () => bodyBytes(src, index.entries[0], null, {}), { text: "expands beyond" });
    }

    // -- passwords ---------------------------------------------------------------------------
    {
      const src = await Source.probe(s.url("aes.7z"));
      const index = await fmt.readIndex(src, {});
      const e = index.entries.find((x) => !x.dir);
      report(fmt.isLocked(e) && fmt.encryption(e) === "AES-256", "aes.7z: files are locked, AES-256");
      await expectError("aes.7z: no password gives password_needed", () => fmt.checkPassword(src, e, null), { code: "password_needed" });
      await expectError("aes.7z: a wrong password gives password_wrong", () => fmt.checkPassword(src, e, "not it"), { code: "password_wrong" });
      await fmt.checkPassword(src, e, MANIFEST["aes.7z"].password);
      report(true, "aes.7z: the right password passes checkPassword");
      await expectError("aes.7z: body() with a wrong password fails as password_wrong", () => bodyBytes(src, e, "nope", {}), { code: "password_wrong" });
    }
    {
      const src = await Source.probe(s.url("aes_hdr.7z"));
      await expectError("aes_hdr.7z: the file list needs the password", () => fmt.readIndex(src, {}), { code: "password_needed" });
      await expectError("aes_hdr.7z: a wrong password gives password_wrong", () => fmt.readIndex(src, { password: "wrong" }), { code: "password_wrong" });
      const index = await fmt.readIndex(src, { password: MANIFEST["aes_hdr.7z"].password });
      report(index.raw.encryptedList === true, "aes_hdr.7z: raw.encryptedList is set (the cache holds the names unencrypted)");
    }

    // -- key derivation ------------------------------------------------------------------------
    {
      // 7-Zip's key: SHA-256 over 2^n rounds of salt + UTF-16LE password + 8-byte LE counter
      const pw = "pässwörd";
      const salt = Buffer.from("0102030405060708", "hex");
      const props = new Uint8Array([0x80 | 0x40 | 6, 0x7f, ...salt, ...new Uint8Array(16).fill(9)]);
      const { key, iv } = await sevenZipKey(props, pw);
      const h = crypto.createHash("sha256");
      const pwb = Buffer.from(pw, "utf16le");
      for (let i = 0; i < 64; i++) {
        const ctr = Buffer.alloc(8);
        ctr.writeUInt32LE(i);
        h.update(Buffer.concat([salt, pwb, ctr]));
      }
      report(Buffer.from(key).equals(h.digest()) && iv.every((b) => b === 9), "7z key derivation matches SHA-256 over the rounds, salt and IV read from the properties");
      const raw = await sevenZipKey(new Uint8Array([0x3f]), "ab");
      report(Buffer.from(raw.key).toString("hex") === "6100620000000000000000000000000000000000000000000000000000000000", "NumCyclesPower 0x3F: the key is the password bytes, zero-padded");
      const big = crypto.randomBytes(200000);
      const sh = new Sha256();
      sh.update(big.subarray(0, 77));
      sh.update(big.subarray(77));
      report(Buffer.from(sh.digest()).equals(crypto.createHash("sha256").update(big).digest()), "the streaming SHA-256 (for work factors over 2^21) matches Node's");
    }

    // -- spans, cost, restart ------------------------------------------------------------------
    {
      const { src, index } = ctx["solid_many.7z"];
      const files = index.entries.filter((e) => !e.dir);
      report(files.every((e) => e.solid && e.folder === 0 && e.offset === files[0].offset), "solid_many.7z: every file is in the one solid folder, offset = the folder's start");
      const pick = files[150];
      const [cost] = costOf(index, [pick]);
      const wantNeed = Math.ceil((cost.packedSize * (pick.folderPos + pick.usize)) / cost.unpackedSize);
      report(cost.files === 1 && cost.needPacked === wantNeed && cost.needPacked < cost.packedSize, `solid_many.7z: costOf one file in the middle: ${cost.needPacked} of ${cost.packedSize} packed bytes`);
      // a dropped connection: the block opens again from its start, the file comes out right
      s.st.cutAfter = 3000;
      const flt = new Filter([pick.name]);
      await expectError("solid_many.7z: a connection cut short fails as a network error", () => extractAll(src, index, { filter: flt }), { code: "network" });
      const { out } = await extractAll(src, index, { filter: flt });
      report(out.get(pick.name) === MANIFEST["solid_many.7z"].files[pick.name].sha256, "solid_many.7z: the next request decodes the block from its start and the file is right");
      const spans = fmt.units(check(index, new Filter(["many/f01*", "many/f2*"]), fmt).files, 4, index);
      const order = spans[0].files.map((f) => f.entry.folderPos);
      report(spans.length === 1 && order.every((p, i) => !i || p > order[i - 1]), `solid_many.7z: picked files form one span in folder order (${spans[0].files.length} files)`);
    }
    {
      const { src, index } = ctx["nonsolid.7z"];
      const spans = fmt.units(check(index, new Filter(), fmt).files, 1, index);
      report(spans.length === 1 && spans[0].files.length === 7, `nonsolid.7z: six neighbouring one-file blocks and an empty file go in ${spans.length} span with jobs=1`);
      const copy = index.entries.find((e) => e.name === "ns/0-copy.bin");
      const bytes = await src.getBytes(await fmt.dataStart(src, copy), copy.offset + copy.usize - 1);
      report(fmt.storedAsIs(copy) && !fmt.storedAsIs(index.entries.find((e) => e.name === "ns/2-lzma2.bin")) && sha256([bytes]) === MANIFEST["nonsolid.7z"].files[copy.name].sha256, "nonsolid.7z: a Copy block is stored as is and its bytes are a plain range");
      const part = await bodyBytes(src, index.entries.find((e) => e.name === "ns/2-lzma2.bin"), null, { skip: 1000, limit: 500 });
      const whole = await bodyBytes(src, index.entries.find((e) => e.name === "ns/2-lzma2.bin"), null, {});
      report(part.length === 500 && part.equals(whole.subarray(1000, 1500)), "nonsolid.7z: body() with skip and limit");
      const cost = costOf(index, index.entries.filter((e) => !e.dir && e.fd));
      report(cost.length === 6 && cost.every((c) => c.needPacked === c.packedSize), "nonsolid.7z: costOf a one-file block is the whole block");
    }
    {
      const { src, index } = ctx["bcj2.7z"];
      const e = index.entries.find((x) => x.name === "bcj2/app.exe");
      report(e.fd.packStarts.length === 4 && fmt.unsupported(e) === null, "bcj2.7z: BCJ2 folder with four packed streams is supported");
      const { out } = await extractAll(src, index, { passSrc: false });
      report(out.get(e.name) === MANIFEST["bcj2.7z"].files[e.name].sha256, "bcj2.7z: without a source for separate requests, the four streams are read into memory and decode right");
      report(fmt.regionEnd(index, e) === e.fd.end && e.fd.end === e.fd.packStarts[3] + e.fd.packSizes[3], "bcj2.7z: regionEnd is the end of the folder's last packed stream");
    }
    {
      const { index } = ctx["unicode_empty.7z"];
      const names = index.entries.map((e) => e.name);
      report(names.includes("日本語/ファイル.txt") && names.includes("emoji 😀/smile.txt") && names.includes("empty dir/") && index.entries.find((e) => e.name === "empty.txt")?.usize === 0, "unicode_empty.7z: UTF-16 names, empty file and folders (folders end with /)", JSON.stringify(names));
    }
    {
      const { index } = ctx["blocks.7z"];
      const folders = new Set(index.entries.map((e) => e.folder));
      report(folders.size === 4 && index.folders.length === 4, "blocks.7z: four blocks");
    }
  } finally {
    await s.close();
  }
  console.log(failures ? `${failures} check(s) failed` : "all checks passed");
  process.exit(failures ? 1 : 0);
}

run().catch((e) => {
  console.log(`FAIL  the test itself crashed: ${e?.stack || e}`);
  process.exit(1);
});
