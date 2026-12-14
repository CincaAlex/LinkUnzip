// Tests for the tar and gzip readers (extension/engine/tar.js, gzip.js, tar-pass.js), run under
// Node against a local HTTP server, through the real Source class:
//
//   python tools/make_tar_fixtures.py            (writes %LOCALAPPDATA%\zipstream-test\tar)
//   node tools/tar_test.mjs [<data>] [--browser]
//
// --browser also runs the gzip decoder and the .tar.gz one-pass reader in Chrome (headless, via
// puppeteer-core from E2E_MODULES or %LOCALAPPDATA%\zipstream-e2e), on the same fixtures.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isTransient } from "../extension/engine/errors.js";
import { Gunzip, gzipName, parseGzipHeader } from "../extension/engine/gzip.js";
import { Filter, check } from "../extension/engine/plan.js";
import { ByteReader, RETRY, Source } from "../extension/engine/source.js";
import { gzStreamExtract, tarGzList, tarGzStreamExtract, tarStreamExtract } from "../extension/engine/tar-pass.js";
import { indexFromDaliIdx, tarFormat } from "../extension/engine/tar.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const DATA = path.resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) || path.join(process.env.LOCALAPPDATA || os.tmpdir(), "zipstream-test", "tar"));
const BROWSER = process.argv.includes("--browser");
const manifest = JSON.parse(fs.readFileSync(path.join(DATA, "manifest.json"), "utf8"));
const has = (name) => fs.existsSync(path.join(DATA, name)) && manifest[name];
const read = (name) => fs.readFileSync(path.join(DATA, name));

// Retries quickly: a truncated file looks like a dropped connection and is tried again.
RETRY.attempts = 3;
RETRY.baseMs = 20;

let failures = 0;
function check_(ok, what, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra ? `\n      ${extra}` : ""}`);
  if (!ok) failures += 1;
}
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

async function errorOf(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

// ------------------------------------------------------------------------------------------
// The server (as testServer in tools/engine_test.mjs) and the sinks
// ------------------------------------------------------------------------------------------

async function testServer({ range = true } = {}) {
  const files = new Map();
  const st = { cutAt: null, cuts: 0, requests: 0 };
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split("?")[0].slice(1));
    if (url.startsWith("ext/")) {
      // The extension's own files, for the browser check.
      const file = path.join(root, "extension", url.slice(4));
      if (!file.startsWith(path.join(root, "extension")) || !fs.existsSync(file)) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { "Content-Type": file.endsWith(".js") ? "text/javascript" : "text/html" });
      return res.end(fs.readFileSync(file));
    }
    const f = files.get(url);
    if (!f) {
      res.writeHead(404);
      return res.end();
    }
    st.requests += 1;
    const data = f.data;
    // No keep-alive: a body the client stops reading (a refused file) leaves no half-used socket behind.
    const headers = { "Content-Type": f.type || "application/octet-stream", ETag: '"v1"', "Access-Control-Allow-Origin": "*", Connection: "close" };
    let start = 0;
    let end = data.length - 1;
    let status = 200;
    const r = range ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "") : null;
    if (r) {
      start = Number(r[1]);
      end = r[2] ? Math.min(Number(r[2]), data.length - 1) : data.length - 1;
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${data.length}`;
    }
    if (range) headers["Content-Length"] = String(end - start + 1);
    res.writeHead(status, headers);
    const body = data.subarray(start, end + 1);
    if (st.cuts > 0 && st.cutAt != null && start < st.cutAt && end >= st.cutAt) {
      st.cuts -= 1;
      res.write(body.subarray(0, st.cutAt - start), () => setTimeout(() => res.destroy(), 30));
      return;
    }
    if (!range) {
      for (let at = 0; at < body.length; at += 1 << 16) res.write(body.subarray(at, at + (1 << 16)));
      return res.end();
    }
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    st,
    base,
    url: (name) => `${base}/${encodeURIComponent(name)}`,
    put(name, data, type) {
      files.set(name, { data: Buffer.from(data), type });
    },
    cut(at, times = 1) {
      st.cutAt = at;
      st.cuts = times;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Plain files under `root`, with the same interface as engine/fsa-sink.js (from engine_test.mjs). */
function nodeSink(root, folder = null) {
  return {
    label: root,
    renames: [],
    folder,
    async holdsOnly(name) {
      const names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.name !== ".linkunzip-resume.jsonl");
      return names.length === 1 && names[0].isDirectory() && names[0].name.toLowerCase() === name.toLowerCase();
    },
    async mkdir(parts) {
      fs.mkdirSync(path.join(root, ...parts), { recursive: true });
    },
    async create(parts) {
      const final = path.join(root, ...parts);
      fs.mkdirSync(path.dirname(final), { recursive: true });
      const temp = `${final}.crswap`;
      const fd = fs.openSync(temp, "w");
      return {
        async write(chunk) {
          fs.writeSync(fd, chunk);
        },
        async close() {
          fs.closeSync(fd);
          fs.renameSync(temp, final);
        },
        async abort() {
          try {
            fs.closeSync(fd);
          } catch {}
          fs.rmSync(temp, { force: true });
        },
      };
    },
    async stat(parts) {
      try {
        return fs.statSync(path.join(root, ...parts)).size;
      } catch {
        return null;
      }
    },
    async *read(parts) {
      yield* fs.createReadStream(path.join(root, ...parts));
    },
  };
}

/** Files kept as their SHA-256 and size only (100,000 files, a 1 GB bomb). */
function memSink() {
  const files = new Map();
  const dirs = new Set();
  return {
    files,
    dirs,
    label: "memory",
    renames: [],
    folder: null,
    async mkdir(parts) {
      dirs.add(parts.join("/"));
    },
    async create(parts) {
      const h = crypto.createHash("sha256");
      let size = 0;
      return {
        async write(c) {
          h.update(c);
          size += c.length;
        },
        async close() {
          files.set(parts.join("/"), { sha256: h.digest("hex"), size });
        },
        async abort() {},
      };
    },
    async stat() {
      return null;
    },
    async *read() {},
  };
}

/** The sink holds exactly the manifest's files (by path, size and SHA-256). */
function sameAs(sink, want) {
  const bad = [];
  for (const f of want) {
    const got = sink.files.get(f.name);
    if (!got || got.sha256 !== f.sha256 || got.size !== f.size) bad.push(f.name);
  }
  if (sink.files.size !== want.length) bad.push(`(${sink.files.size} files, wanted ${want.length})`);
  return bad;
}

const oneLine = (e) => (e ? `${e.code || e.name}: ${e.message}` : "no error");

// ------------------------------------------------------------------------------------------
// Extraction with Range requests through the format object (what extract.js does, in small)
// ------------------------------------------------------------------------------------------

async function rangeExtract(src, index, { filter = new Filter(), sink = memSink(), jobs = 3 } = {}) {
  const fmt = tarFormat;
  const checked = check(index, filter, fmt);
  for (const d of checked.dirs) await sink.mkdir(d);
  const spans = fmt.units(checked.files, jobs);
  let requests = 0;
  let carried = 0;
  for (const span of spans) {
    let reader = null;
    try {
      for (const file of span.files) {
        const carry = { out: null, written: 0, dataStart: 0 };
        for (let attempt = 1; ; attempt++) {
          try {
            if (!reader) {
              const from = carry.out ? carry.dataStart + carry.written : file.entry.offset;
              requests += 1;
              const resp = await src.openRange(from, span.end);
              reader = new ByteReader(resp.body, from);
            }
            if (!carry.out) {
              await fmt.openEntry(reader, file.entry, null);
              carry.dataStart = reader.pos;
              carry.out = await sink.create(file.parts, file.entry);
            }
            for await (const c of fmt.chunks(reader, file.entry, () => {}, carry.written, null)) {
              await carry.out.write(c);
              carry.written += c.length;
            }
            fmt.checkEnd(file.entry, carry.written, null);
            await carry.out.close();
            break;
          } catch (e) {
            reader?.cancel();
            reader = null;
            if (isTransient(e) && attempt < 3 && carry.out && fmt.carriesOn(file.entry)) {
              carried += 1;
              continue;
            }
            await carry.out?.abort();
            throw e;
          }
        }
      }
    } finally {
      reader?.cancel();
    }
  }
  return { sink, requests, spans: spans.length, carried, leftOut: checked.leftOut || [] };
}

async function indexOf(s, name, opts) {
  const src = await Source.probe(s.url(name));
  const index = await tarFormat.readIndex(src, opts);
  return { src, index };
}

// ------------------------------------------------------------------------------------------
// The index and Range extraction
// ------------------------------------------------------------------------------------------

async function checkIndex(s) {
  for (const name of ["ustar.tar", "gnu.tar", "pax.tar", "v7.tar", "base256.tar", "dotslash.tar"]) {
    if (!has(name)) continue;
    const want = manifest[name];
    const { src, index } = await indexOf(s, name);
    const files = index.entries.filter((e) => e.type === "file");
    const dirs = index.entries.filter((e) => e.type === "dir").map((e) => e.name);
    const listed = want.files.every((f) => files.some((e) => e.name === f.name && e.usize === f.size)) && files.length === want.files.length;
    const dirsOk = (want.dirs || []).every((d) => dirs.includes(d));
    check_(listed && dirsOk, `index: ${name} lists its ${files.length} files and ${dirs.length} folders (${src.indexRequests} requests)`, JSON.stringify(index.entries.map((e) => [e.name, e.type, e.usize])).slice(0, 400));
    const r = await rangeExtract(src, index);
    const bad = sameAs(r.sink, want.files);
    check_(!bad.length, `extract: ${name} with Range requests, every SHA-256 right (${r.requests} requests, ${r.spans} spans)`, bad.join(", "));
    const again = tarFormat.indexFromRaw(JSON.parse(JSON.stringify(index.raw)));
    const norm = (l) => JSON.stringify(l.map((e) => Object.fromEntries(Object.entries(e).sort())));
    check_(norm(again.entries) === norm(index.entries), `index: ${name} parsed again from its cached form gives the same entries`);
  }

  // Mtimes, names over 100 bytes, non-ASCII PAX names.
  if (has("pax.tar")) {
    const { index } = await indexOf(s, "pax.tar");
    const long = index.entries.find((e) => e.name.startsWith("long/"));
    const uni = index.entries.find((e) => e.name.startsWith("unicode/ç"));
    check_(long && long.name.length > 250 && uni && index.entries.every((e) => e.mtime === 1_700_000_000_000), `index: a ${long?.name.length}-character PAX name, "${uni?.name}", times from the headers`);
  }

  // A dropped connection inside a big file carries on from the next byte.
  if (has("ustar.tar")) {
    const { src, index } = await indexOf(s, "ustar.tar");
    const big = index.entries.find((e) => e.name === "big.bin");
    s.cut(big.offset + 1_234_567);
    const r = await rangeExtract(src, index, { jobs: 1 });
    const bad = sameAs(r.sink, manifest["ustar.tar"].files);
    check_(!bad.length && r.carried === 1, `extract: a connection dropped inside big.bin carries on from the next byte (${r.requests} requests)`, bad.join(", "));
    s.cut(null, 0);

    // One file read on its own: part of it (skip/limit), all of it, where its data starts.
    const want = read("ustar.tar").subarray(big.offset, big.offset + big.usize);
    const part = Buffer.from(await new Response(tarFormat.body(src, big, null, { skip: 1000, limit: 5000 })).arrayBuffer());
    const whole = Buffer.from(await new Response(tarFormat.body(src, big, null)).arrayBuffer());
    const empty = index.entries.find((e) => e.name === "data/empty.txt");
    const none = Buffer.from(await new Response(tarFormat.body(src, empty, null)).arrayBuffer());
    check_(part.equals(want.subarray(1000, 6000)) && whole.equals(want) && none.length === 0 && (await tarFormat.dataStart(src, big)) === big.offset && tarFormat.storedAsIs(big), "body: a file read on its own, a part of it, an empty file; dataStart");
  }

  if (has("links.tar")) {
    const want = manifest["links.tar"];
    const { src, index } = await indexOf(s, "links.tar");
    const types = Object.fromEntries(index.entries.map((e) => [e.name, e.type]));
    const same = Object.entries(want.listed).every(([n, t]) => types[n] === t) && want.left_out.every((n) => types[n] === (n === "dev/fifo" ? "fifo" : "device"));
    const sym = index.entries.find((e) => e.name === "sym.txt");
    const reasons = index.entries.map((e) => tarFormat.leftOut(e));
    check_(same && sym.link === "real.txt" && reasons.filter(Boolean).length === 5 && !index.entries.some((e) => tarFormat.unsupported(e)), "index: symbolic and hard links, devices and a FIFO listed, and left out (not unsupported)", JSON.stringify(types));
    const r = await rangeExtract(src, index);
    check_(!sameAs(r.sink, want.files).length && r.leftOut.length === 5, `extract: everything picked writes the real file and leaves out the other ${r.leftOut.length} (${r.leftOut.map(([n, w]) => `${n}: ${w}`).join(", ")})`);
  }

  if (has("sparse.tar")) {
    const want = manifest["sparse.tar"];
    const { src, index } = await indexOf(s, "sparse.tar");
    const by = Object.fromEntries(index.entries.map((e) => [e.name, e]));
    const ok = Object.entries(want.listed).every(([n, t]) => by[n]?.type === t) && Object.entries(want.sizes).every(([n, z]) => by[n].usize === z);
    check_(ok && tarFormat.unsupported(by["sparse/gnu.bin"]) === "sparse file", "index: GNU (with an extension block) and PAX 1.0 sparse files listed with their real sizes, not extractable", JSON.stringify(index.entries));
    const r = await rangeExtract(src, index, { filter: new Filter(["after.txt"]) });
    check_(!sameAs(r.sink, want.files).length, "extract: the file after the sparse files extracts");
  }

  if (has("many.tar")) {
    const want = manifest["many.tar"];
    const progress = [];
    const t0 = Date.now();
    const { src, index } = await indexOf(s, "many.tar", { onProgress: (a, b, n) => progress.push(n) });
    const ms = Date.now() - t0;
    const by = new Map(index.entries.map((e) => [e.name, e]));
    const sizes = Object.entries(want.sample).every(([n, f]) => by.get(n)?.usize === f.size);
    const grows = progress.length > 10 && progress.every((n, i) => i === 0 || n >= progress[i - 1]) && progress.at(-1) === want.count;
    check_(index.entries.length === want.count && sizes && grows, `index: many.tar, ${index.entries.length.toLocaleString("en-US")} files in ${src.indexRequests} requests, ${ms} ms, the count reported as it grows`);
    check_(src.indexRequests <= 40, `index: windows grow while they hold many headers (${src.indexRequests} requests for ${(src.size / 1e6).toFixed(0)} MB)`);
    const paths = Object.keys(want.sample);
    const r = await rangeExtract(src, index, { filter: new Filter([], { paths }) });
    const bad = paths.filter((n) => r.sink.files.get(n)?.sha256 !== want.sample[n].sha256);
    check_(!bad.length && r.sink.files.size === paths.length, `extract: ${paths.length} picked files out of many.tar (${r.requests} requests)`, bad.join(", "));
    const cached = tarFormat.indexFromRaw(JSON.parse(JSON.stringify(index.raw)));
    check_(cached.entries.length === want.count && cached.entries[54321].name === index.entries[54321].name, "index: many.tar's cached form parses again");
  }

  // Few big files: the windows shrink, each header costs a small request.
  if (has("gnu.tar")) {
    const src = await Source.probe(s.url("gnu.tar"));
    await tarFormat.readIndex(src);
    check_(src.indexBytes < 1_200_000, `index: a tar of big files reads ${Math.round(src.indexBytes / 1024)} KB of its ${Math.round(src.size / 1024)} KB for the index`);
  }
}

async function checkHostile(s) {
  for (const name of ["pastend.tar", "badsum.tar", "negsize.tar", "paxhuge.tar", "page.tar"]) {
    if (!has(name)) continue;
    const want = manifest[name];
    const e = await errorOf(() => indexOf(s, name));
    const ok = e && (want.code ? e.code === want.code : e.code === "failed" && e.message.includes(want.index_error));
    check_(ok, `hostile: ${name} is refused while reading the index (${oneLine(e).slice(0, 110)})`);
  }
  for (const name of ["slip.tar", "absolute.tar", "paxslip.tar"]) {
    if (!has(name)) continue;
    const want = manifest[name];
    const { src, index } = await indexOf(s, name);
    const listed = index.entries.some((e) => e.name === want.refused);
    const e = await errorOf(() => rangeExtract(src, index));
    check_(listed && e?.code === "failed" && e.message.includes(want.why), `hostile: ${name}: ${JSON.stringify(want.refused)} refused before anything is written (${oneLine(e).split("\n")[1]?.trim().slice(0, 90)})`);
  }
  if (has("hardslip.tar")) {
    const { src, index } = await indexOf(s, "hardslip.tar");
    const link = index.entries.find((e) => e.name === "link.txt");
    const r = await rangeExtract(src, index);
    check_(link?.type === "hardlink" && link.link === "../../etc/passwd" && r.leftOut.length === 1 && r.sink.files.size === 1 && r.sink.files.has("ok.txt"), "hostile: a hard link to ../../etc/passwd is listed and left out, never followed");
  }
}

async function checkDali(s) {
  if (!has("dali.tar")) return;
  const want = manifest["dali.tar"];
  const src = await Source.probe(s.url("dali.tar"));
  const index = indexFromDaliIdx(fs.readFileSync(path.join(DATA, "dali.idx"), "utf8"), src.size);
  const scanned = await tarFormat.readIndex(await Source.probe(s.url("dali.tar")));
  const names = (l) => l.entries.map((e) => e.name).sort().join("\n");
  check_(index.entries.length === want.files.length && names(index) === names(scanned), `dali: x.idx gives the same ${index.entries.length} files as reading the tar, with no request`);
  const r = await rangeExtract(src, index);
  check_(!sameAs(r.sink, want.files).length, `dali: every file extracted and its header checked (${r.requests} requests)`, sameAs(r.sink, want.files).join(", "));
  const again = tarFormat.indexFromRaw(JSON.parse(JSON.stringify(index.raw)));
  check_(again.entries.every((e) => e.sidecar && e.pre === 512), "dali: the cached form keeps the header check");

  const wrong = indexFromDaliIdx(fs.readFileSync(path.join(DATA, "dali-wrong.idx"), "utf8"), src.size);
  const e1 = await errorOf(() => rangeExtract(src, wrong));
  check_(e1 && /doesn't match/.test(e1.message), `dali: an index with two names swapped is caught at extraction (${oneLine(e1).slice(0, 100)})`);
  const e2 = await errorOf(async () => rangeExtract(src, indexFromDaliIdx(fs.readFileSync(path.join(DATA, "dali-shifted.idx"), "utf8"), src.size)));
  check_(e2 && e2.code === "failed", `dali: an index with an offset off by one block is caught (${oneLine(e2).slice(0, 100)})`);
  const bad = [
    ["v1.1 1\njpg 512 10 a.jpg\n", "version"],
    ["v1.2 2\njpg 512 10 a.jpg\n", "samples"],
    ["v1.2 1\njpg 512 10\n", "groups"],
    [`v1.2 1\njpg ${src.size} 10 a.jpg\n`, "outside"],
    ["v1.2 1\njpg 700 10 a.jpg\n", "outside"],
  ];
  const all = bad.every(([text, why]) => {
    try {
      indexFromDaliIdx(text, src.size);
      return false;
    } catch (e) {
      return e.message.includes(why) || (why === "version" && e.message.includes("v1.2")) || (why === "groups" && e.message.includes("groups"));
    }
  });
  check_(all, "dali: a wrong version, sample count, line shape or offset is refused");
}

// ------------------------------------------------------------------------------------------
// One pass
// ------------------------------------------------------------------------------------------

async function pass(fn, s, name, opts = {}) {
  const sink = opts.sink || memSink();
  const ctl = new AbortController();
  const progress = [];
  try {
    const result = await fn({ url: s.url(name), sink, filter: opts.filter || new Filter(), signal: ctl.signal, onProgress: (p) => progress.push(p), ...opts.extra });
    return { result, sink, progress };
  } catch (error) {
    return { error, sink, progress };
  }
}

async function checkGzip(s) {
  // Names.
  const names = [
    gzipName({ name: "dir/inner.csv" }, "https://x.org/a.gz") === "inner.csv",
    gzipName(null, "https://x.org/files/data.csv.gz?sig=1#x") === "data.csv",
    gzipName(null, "https://x.org/files/src.tgz") === "src.tar",
    gzipName({ name: ".." }, "https://x.org/b%20c.GZ") === "b c",
    gzipName(null, "https://x.org/") === "download",
  ];
  check_(names.every(Boolean), "gzip: names from FNAME, else the link without .gz (.tgz -> .tar)", JSON.stringify(names));
  const h = parseGzipHeader(read("fname.gz"));
  check_(h && h.name === "original-name.txt" && h.comment === "a comment" && h.extra?.length === 8 && h.mtime === 1_700_000_000_000, "gzip: FEXTRA, FNAME, FCOMMENT and FHCRC read from the header");

  for (const name of ["fname.gz", "plain-data.csv.gz", "multi.gz", "bgzf.gz", "padded.gz", "empty.gz"]) {
    if (!has(name)) continue;
    const want = manifest[name];
    const r = await pass(gzStreamExtract, s, name);
    const got = r.sink.files.get(want.gz_name);
    const ok = !r.error && got?.sha256 === want.sha256 && got.size === want.size && r.sink.files.size === 1 && (!want.members || r.result.gzip_members === want.members);
    check_(ok, `gzip: ${name} -> ${want.gz_name} in one pass, SHA-256 right${want.members ? `, ${r.result?.gzip_members} members` : ""}`, oneLine(r.error));
  }
  for (const name of ["badcrc.gz", "badisize.gz", "truncated.gz", "garbage.gz", "badhcrc.gz", "notgzip.gz", "bomb.gz"]) {
    if (!has(name)) continue;
    const want = manifest[name];
    const t0 = Date.now();
    const r = await pass(gzStreamExtract, s, name);
    const ok = r.error && r.error.message.includes(want.error) && r.sink.files.size === 0;
    check_(ok, `gzip: ${name} fails (${oneLine(r.error).slice(0, 100)}${name === "bomb.gz" ? `, ${Date.now() - t0} ms` : ""})`);
  }

  // The decoder on its own: chunk by chunk, what it used so far.
  const data = read("multi.gz");
  let at = 0;
  const gz = new Gunzip(async () => (at < data.length ? data.subarray(at, (at += 1000)) : null));
  let size = 0;
  let monotone = true;
  let last = 0;
  for await (const c of gz.chunks()) {
    size += c.length;
    if (gz.consumed < last) monotone = false;
    last = gz.consumed;
  }
  check_(size === manifest["multi.gz"].size && gz.consumed === data.length && gz.members === 4 && monotone, "gzip: fed 1000 bytes at a time, the decoder says how much of the input it used");
}

async function checkTarPass(s) {
  for (const [fn, name] of [
    [tarStreamExtract, "ustar.tar"],
    [tarStreamExtract, "pax.tar"],
    [tarStreamExtract, "v7.tar"],
    [tarStreamExtract, "dotslash.tar"],
    [tarGzStreamExtract, "pax.tar.gz"],
    [tarGzStreamExtract, "pax-multi.tgz"],
    [tarGzStreamExtract, "pax-bgzf.tar.gz"],
    [tarGzStreamExtract, "gnu.tgz"],
  ]) {
    if (!has(name)) continue;
    const r = await pass(fn, s, name);
    const bad = r.error ? [oneLine(r.error)] : sameAs(r.sink, manifest[name].files);
    check_(!bad.length && r.result.requests === 1, `one pass: ${name}, ${r.sink.files.size} files, every SHA-256 right${r.result?.gzip_members ? `, ${r.result.gzip_members} gzip members checked` : ""}`, `${bad.join(", ")} requests ${r.result?.requests} retries ${r.result?.retries}`);
  }

  // Onto disk, with the unicode names.
  if (has("pax.tar.gz")) {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-tar-disk-"));
    const r = await pass(tarGzStreamExtract, s, "pax.tar.gz", { sink: nodeSink(out) });
    const bad = manifest["pax.tar.gz"].files.filter((f) => {
      const p = path.join(out, ...f.name.split("/"));
      return !fs.existsSync(p) || sha256(fs.readFileSync(p)) !== f.sha256;
    });
    check_(!r.error && !bad.length, "one pass: pax.tar.gz onto disk (non-ASCII names included)", oneLine(r.error) + bad.map((f) => f.name).join(", "));
    fs.rmSync(out, { recursive: true, force: true });
  }

  // A pattern, a dropped connection, the links, a hostile name.
  if (has("pax-multi.tgz")) {
    const r = await pass(tarGzStreamExtract, s, "pax-multi.tgz", { filter: new Filter(["data/*"]) });
    const want = manifest["pax-multi.tgz"].files.filter((f) => f.name.startsWith("data/"));
    check_(!r.error && !sameAs(r.sink, want).length, `one pass: a pattern writes only the matching files (${r.sink.files.size})`);
    const size = read("pax-multi.tgz").length;
    s.cut(Math.floor(size * 0.6));
    const d = await pass(tarGzStreamExtract, s, "pax-multi.tgz");
    s.cut(null, 0);
    check_(!d.error && d.result.retries === 1 && d.result.requests === 2 && !sameAs(d.sink, manifest["pax-multi.tgz"].files).length, `one pass: a dropped connection starts again from the first byte (${d.result?.requests} requests), finished files skipped`, oneLine(d.error));
  }
  if (has("links.tar")) {
    const r = await pass(tarStreamExtract, s, "links.tar");
    check_(!r.error && r.result.left_out === 5 && r.sink.files.size === 1 && !sameAs(r.sink, manifest["links.tar"].files).length, `one pass: links, devices and the FIFO left out, the real file written (${r.result?.left_out_sample?.join(", ") || oneLine(r.error)})`);
  }
  for (const name of ["slip.tar", "paxslip.tar", "absolute.tar"]) {
    if (!has(name)) continue;
    const r = await pass(tarStreamExtract, s, name);
    check_(r.error?.code === "failed" && r.error.message.includes(manifest[name].why) && ![...r.sink.files.keys()].some((k) => k.includes("evil")), `one pass: ${name} refused (${oneLine(r.error).slice(0, 90)})`);
  }
  for (const name of ["badsum.tar", "negsize.tar", "paxhuge.tar"]) {
    if (!has(name)) continue;
    const r = await pass(tarStreamExtract, s, name);
    check_(r.error && r.error.message.includes(manifest[name].index_error), `one pass: ${name} refused (${oneLine(r.error).slice(0, 90)})`);
  }
  if (has("page.tar")) {
    s.put("page.html.tar", read("page.tar"), "text/html");
    const r = await pass(tarStreamExtract, s, "page.html.tar");
    const g = await pass(tarGzStreamExtract, s, "page.html.tar");
    check_(r.error?.code === "html_page" && g.error?.code === "html_page", `one pass: a web page answers html_page (${r.error?.code}, ${g.error?.code})`);
  }
  if (has("fname.gz")) {
    const r = await pass(tarGzStreamExtract, s, "fname.gz");
    check_(r.error?.code === "not_zip" && /doesn't hold a tar/.test(r.error.message), `one pass: a .gz without a tar inside (${oneLine(r.error)})`);
  }

  if (has("many.tar.gz")) {
    const want = manifest["many.tar.gz"];
    const t0 = Date.now();
    const r = await pass(tarGzStreamExtract, s, "many.tar.gz");
    const bad = Object.entries(want.sample).filter(([n, f]) => r.sink.files.get(n)?.sha256 !== f.sha256);
    check_(!r.error && r.sink.files.size === want.count && !bad.length, `one pass: many.tar.gz, ${r.sink.files.size.toLocaleString("en-US")} files in ${Date.now() - t0} ms`, oneLine(r.error));
  }
}

async function checkList(s) {
  for (const name of ["pax-multi.tgz", "pax.tar.gz", "pax-bgzf.tar.gz"]) {
    if (!has(name)) continue;
    const data = read(name);
    const want = manifest[name];
    const counts = [];
    const list = await tarGzList({ url: s.url(name), onProgress: (a, b, n) => counts.push(n) });
    const files = list.entries.filter((e) => e.type === "file");
    const order = list.entries.every((e, i) => e.zEnd <= list.compressedEnd && (i === 0 || e.zEnd >= list.entries[i - 1].zEnd));
    check_(files.length === want.files.length && list.compressedEnd === data.length && order && counts.at(-1) === list.entries.length, `list: ${name}: ${files.length} files, ${list.members} gzip members, each with where it ends in the compressed file`);

    // Picking each file: the start of the file up to its zEnd is enough to extract it.
    const bad = [];
    for (const f of want.files) {
      const e = files.find((x) => x.name === f.name);
      const cut = `cut-${name}`;
      s.put(cut, data.subarray(0, e.zEnd));
      const r = await pass(tarGzStreamExtract, s, cut, { filter: new Filter([], { paths: [f.name] }), extra: { stopAfter: f.name } });
      if (r.error || r.sink.files.get(f.name)?.sha256 !== f.sha256 || !r.result.stopped_early) bad.push(`${f.name}: ${oneLine(r.error)}`);
    }
    const share = Math.round((100 * files.find((x) => x.name === "data/blob.bin").zEnd) / data.length);
    check_(!bad.length, `list: ${name}: every file extracts from the first zEnd bytes alone (data/blob.bin needs ${share}% of the file)`, bad.join("; "));
  }
  if (has("many.tar.gz")) {
    const list = await tarGzList({ url: s.url("many.tar.gz") });
    check_(list.entries.length === manifest["many.tar.gz"].count, `list: many.tar.gz, ${list.entries.length.toLocaleString("en-US")} files`);
  }
  if (has("pax.tar.gz")) {
    const data = read("pax.tar.gz");
    s.put("truncated.tar.gz", data.subarray(0, data.length >> 1));
    const e = await errorOf(() => tarGzList({ url: s.url("truncated.tar.gz") }));
    check_(e?.code === "network" && /ended/.test(e.message), `list: a truncated .tar.gz fails after its retries (${oneLine(e).slice(0, 80)})`);
  }
}

// ------------------------------------------------------------------------------------------
// In Chrome
// ------------------------------------------------------------------------------------------

async function checkBrowser(s) {
  const modules = process.env.E2E_MODULES || path.join(process.env.LOCALAPPDATA || "", "zipstream-e2e");
  let puppeteer;
  try {
    puppeteer = createRequire(`${modules}/`)("puppeteer-core");
  } catch {
    check_(false, `browser: puppeteer-core not found in ${modules} (set E2E_MODULES)`);
    return;
  }
  const chrome = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "lu-tar-chrome-"));
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile, args: ["--no-first-run"] });
  try {
    const page = await browser.newPage();
    s.put("blank.html", "<!doctype html><title>t</title>", "text/html");
    await page.goto(s.url("blank.html"));
    const version = await browser.version();
    const gzNames = ["fname.gz", "multi.gz", "bgzf.gz", "padded.gz", "badcrc.gz", "badisize.gz"].filter(has);
    const tgzNames = ["pax-multi.tgz", "pax-bgzf.tar.gz", "pax.tar.gz"].filter(has);
    const got = await page.evaluate(
      async (base, gzNames, tgzNames) => {
        const { Gunzip } = await import(`${base}/ext/engine/gzip.js`);
        const { tarGzStreamExtract, tarGzList } = await import(`${base}/ext/engine/tar-pass.js`);
        const { Filter } = await import(`${base}/ext/engine/plan.js`);
        const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
        const join = (parts) => {
          const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
          let at = 0;
          for (const p of parts) {
            out.set(p, at);
            at += p.length;
          }
          return out;
        };
        const out = { gz: {}, tgz: {} };
        for (const name of gzNames) {
          try {
            const reader = (await fetch(`${base}/${name}`)).body.getReader();
            const gz = new Gunzip(async () => {
              const r = await reader.read();
              return r.done ? null : r.value;
            });
            const parts = [];
            for await (const c of gz.chunks()) parts.push(c.slice());
            out.gz[name] = { sha256: hex(await crypto.subtle.digest("SHA-256", join(parts))), members: gz.members };
          } catch (e) {
            out.gz[name] = { error: e.message };
          }
        }
        for (const name of tgzNames) {
          const files = {};
          const sink = {
            label: "memory",
            renames: [],
            folder: null,
            async mkdir() {},
            async create(parts) {
              const chunks = [];
              return {
                async write(c) {
                  chunks.push(c.slice());
                },
                async close() {
                  files[parts.join("/")] = hex(await crypto.subtle.digest("SHA-256", join(chunks)));
                },
                async abort() {},
              };
            },
          };
          try {
            const r = await tarGzStreamExtract({ url: `${base}/${encodeURIComponent(name)}`, sink, filter: new Filter(), signal: new AbortController().signal });
            const list = await tarGzList({ url: `${base}/${encodeURIComponent(name)}` });
            out.tgz[name] = { files, members: r.gzip_members, listed: list.entries.length };
          } catch (e) {
            out.tgz[name] = { error: e.message };
          }
        }
        return out;
      },
      s.base,
      gzNames,
      tgzNames,
    );
    for (const name of gzNames) {
      const want = manifest[name];
      const g = got.gz[name];
      const ok = want.error ? g.error?.includes(want.error) : g.sha256 === want.sha256 && (!want.members || g.members === want.members);
      check_(ok, `browser (${version}): ${name} ${want.error ? `fails (${g.error})` : `decoded, SHA-256 right${g.members ? `, ${g.members} members` : ""}`}`, JSON.stringify(g));
    }
    for (const name of tgzNames) {
      const want = manifest[name];
      const g = got.tgz[name];
      const bad = g.error ? [g.error] : want.files.filter((f) => g.files[f.name] !== f.sha256).map((f) => f.name);
      check_(!bad.length && Object.keys(g.files).length === want.files.length, `browser (${version}): ${name} in one pass, ${g.members} gzip members, ${g.listed} entries listed, every SHA-256 right`, bad.join(", "));
    }
  } finally {
    await browser.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------------------------

const ranged = await testServer();
const plain = await testServer({ range: false });
for (const name of fs.readdirSync(DATA)) {
  if (!/\.(tar|gz|tgz|idx)$/.test(name)) continue;
  ranged.put(name, read(name));
  plain.put(name, read(name));
}
try {
  await checkIndex(ranged);
  await checkHostile(ranged);
  await checkDali(ranged);
  await checkGzip(plain);
  await checkTarPass(plain);
  await checkList(plain);
  if (BROWSER) await checkBrowser(plain);
} finally {
  await ranged.close();
  await plain.close();
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
