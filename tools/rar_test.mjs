// Tests for the RAR reader (extension/engine/rar), run under Node with the fixtures in
// tools/fixtures/rar (see the README there), RAR5 first, then RAR 1.5 to 4.x:
//
//   node tools/rar_test.mjs            everything
//   node tools/rar_test.mjs --quick    skips the two 241 MB RAR4 files
//
// Headers are read through small "fetched" windows the way the extension reads them with Range
// requests, packed data is pushed in chunks of different sizes, and every file is compared with
// the SHA-256 in manifest.json (and checked by its own CRC-32 or BLAKE2sp on the way).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { crc32 } from "../extension/engine/crc32.js";
import { collectEntries, createRarUnpacker, deriveRarKey, parseRarBlocks } from "../extension/engine/rar/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(here, "fixtures", "rar");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(FIX, "manifest.json"), "utf8"));
const QUICK = process.argv.includes("--quick");
const PASSWORD = "test123";
let failures = 0;
let passes = 0;

function check(ok, what, extra = "") {
  if (ok) passes += 1;
  else failures += 1;
  if (!ok || process.argv.includes("--verbose")) console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra ? `\n      ${extra}` : ""}`);
}

async function expectError(what, fn, code, text) {
  try {
    await fn();
    check(false, what, "no error");
  } catch (e) {
    const ok = (!code || e.code === code) && (!text || String(e.message).includes(text));
    check(ok, what, `got ${e.code}: ${e.message}`);
  }
}

const sha256 = (parts) => {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex");
};

/** A small deterministic PRNG so failures can be repeated. */
let seed = 12345;
const rand = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 2 ** 32;
};

/** The volumes of a set, in order, from the name of its first part (or a single file). */
function volumesOf(dir, first) {
  const m = first.match(/^(.*\.part)(\d+)\.rar$/);
  if (!m) return [path.join(dir, first)];
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(m[1]) && /^\d+\.rar$/.test(f.slice(m[1].length)))
    .sort()
    .map((f) => path.join(dir, f));
}

/** Read all headers of all volumes through windows of `window` bytes. */
async function readHeaders(vols, { window = 4096, password = PASSWORD, bufs } = {}) {
  if (typeof password === "function") password = password(null);
  const blocks = [];
  let fetches = 0;
  const count = bufs ? bufs.length : vols.length;
  for (let v = 0; v < count; v++) {
    const file = bufs ? bufs[v] : new Uint8Array(fs.readFileSync(vols[v]));
    let state = null;
    let offset = 0;
    let need = 0;
    for (let guard = 0; guard < 100000; guard++) {
      const bytes = file.subarray(offset, offset + Math.max(window, need));
      fetches += 1;
      const r = await parseRarBlocks(bytes, offset, { state, password, volume: v, size: file.length });
      state = r.state;
      blocks.push(...r.blocks);
      if (r.end) break;
      offset = r.next;
      need = r.need;
    }
  }
  return { blocks, entries: collectEntries(blocks), fetches };
}

/** Feed an entry's packed bytes in chunks of `chunk` bytes (0: random sizes up to 64 KB). */
function decode(entry, bufs, { chunk = 65536, solidState = null, key = null, data = null } = {}) {
  const u = createRarUnpacker(entry, { solidState, key });
  const packed = data || Buffer.concat(entry.pieces.map((p) => bufs[p.volume].subarray(p.offset, p.offset + p.size)));
  const out = [];
  let i = 0;
  while (i < packed.length) {
    const n = chunk || 1 + Math.floor(rand() * 65536);
    out.push(...u.push(packed.subarray(i, i + n), false));
    i += n;
  }
  out.push(...u.push(new Uint8Array(0), true));
  return { out, solidState: u.solidState };
}

const loadVols = (vols) => vols.map((v) => new Uint8Array(fs.readFileSync(v)));

/**
 * Decode every entry of an archive in order; returns name -> SHA-256 (null for dirs/links).
 * `password` may be a function of the entry (null for the headers).
 */
async function decodeAll(vols, { chunk = 65536, password = PASSWORD, window = 4096 } = {}) {
  const bufs = loadVols(vols);
  const pw = (e) => (typeof password === "function" ? password(e) : password);
  const { entries } = await readHeaders(vols, { window, password: pw(null), bufs });
  const got = {};
  let solid = null;
  for (const e of entries) {
    if (e.dir) {
      got[e.name + "/"] = null;
      continue;
    }
    const key = e.encrypted ? await deriveRarKey(e, pw(e)) : null;
    const r = decode(e, bufs, { chunk, solidState: solid, key });
    solid = r.solidState;
    got[e.name] = e.isLink && e.version === "rar5" ? null : sha256(r.out);
  }
  return { entries, got };
}

// ------------------------------------------------------------------------------------------
// RAR5 fixtures made by make.ps1
// ------------------------------------------------------------------------------------------

const RAR5 = path.join(FIX, "rar5");
const rar5Sets = fs
  .readdirSync(RAR5)
  .filter((f) => f.endsWith(".rar") && (!/\.part\d+\.rar$/.test(f) || /\.part0*1\.rar$/.test(f)))
  .sort();

async function rar5Archives() {
  console.log("RAR5 archives");
  const expected = MANIFEST.rar5;
  for (const set of rar5Sets) {
    if (set.startsWith("test_read_format_")) continue;
    const vols = volumesOf(RAR5, set);
    // headers through windows of different sizes give the same entries
    const listings = [];
    for (const window of [512, 4096, 1 << 30]) {
      try {
        const { entries, fetches } = await readHeaders(vols, { window });
        listings.push(JSON.stringify(entries.map((e) => [e.name, e.size, e.pieces, e.crc32, e.blake2])));
        if (window === 512) check(fetches >= 1, `${set}: ${fetches} fetches with 512-byte windows`);
      } catch (e) {
        check(false, `${set}: headers with ${window}-byte windows`, e.stack);
      }
    }
    check(listings.length === 3 && listings.every((l) => l === listings[0]), `${set}: same entries with 512 B, 4 KB and whole-file windows`);

    // chunk sizes: 1 and 7 bytes on the smaller sets, 64 KB and random sizes on all
    const big = vols.reduce((n, v) => n + fs.statSync(v).size, 0) > 300000;
    for (const chunk of big ? [65536, 0] : [1, 7, 65536, 0]) {
      try {
        const { entries, got } = await decodeAll(vols, { chunk });
        let ok = entries.length > 0;
        const bad = [];
        for (const [name, sum] of Object.entries(got)) {
          if (!(name in expected) || expected[name] !== sum) {
            ok = false;
            bad.push(name);
          }
        }
        check(ok, `${set}: ${entries.length} entries match the manifest (chunks of ${chunk || "random"} bytes)`, bad.join(", "));
      } catch (e) {
        check(false, `${set}: decode with chunks of ${chunk || "random"} bytes`, e.stack);
      }
    }
  }

  // libarchive's RAR5 samples: ARM filter, symlinks, hard link (checked by their own CRC-32)
  for (const set of rar5Sets.filter((s) => s.startsWith("test_read_format_"))) {
    try {
      const { entries } = await decodeAll(volumesOf(RAR5, set), { chunk: 0 });
      check(entries.length > 0, `${set}: ${entries.length} entries decode and pass their CRC-32`);
    } catch (e) {
      check(false, `${set}: decode`, e.stack);
    }
  }
  const links = (await readHeaders([path.join(RAR5, "test_read_format_rar5_symlink.rar")])).entries;
  const sym = links.find((e) => e.name === "symlink.txt");
  check(sym && sym.isLink && sym.linkType === 1 && sym.linkTarget === "file.txt", "RAR5 symlink: link record read (type 1, target file.txt)");
  const hard = (await readHeaders([path.join(RAR5, "test_read_format_rar5_hardlink.rar")])).entries.find((e) => e.name === "hardlink.txt");
  check(hard && hard.isLink && hard.linkType === 4 && hard.linkTarget === "file.txt", "RAR5 hard link: link record read (type 4)");
}

async function rar5Details() {
  console.log("RAR5 details");
  const one = async (f) => (await readHeaders([path.join(RAR5, f)])).entries;

  const blake = await one("blake.rar");
  check(blake.every((e) => e.blake2 && e.blake2.length === 64 && e.crc32 === null), "blake.rar: BLAKE2sp hashes instead of CRC-32");
  const m3 = await one("m3.rar");
  check(m3.filter((e) => !e.dir).every((e) => e.crc32 !== null), "m3.rar: every file has a CRC-32");
  check(m3.some((e) => e.name === "ünïcødé/日本語 ファイル.txt") && m3.some((e) => e.name === "Ελληνικά/данные.txt"), "Unicode names as stored, with '/'");
  check(m3.find((e) => e.name === "text.txt").mtime > Date.UTC(2020, 0, 1), "mtime read");
  const solid = await one("solid.rar");
  check(solid.filter((e) => e.method !== 0).slice(1).every((e) => e.solid) && solid.every((e) => e.arcSolid), "solid.rar: files after the first are solid");

  // quick open: the locator points at the QO service header
  const qo = await readHeaders([path.join(RAR5, "qo-on.rar")], { window: 1 << 30 });
  const main = qo.blocks.find((b) => b.kind === "main");
  const qoBlock = qo.blocks.find((b) => b.kind === "service" && b.name === "QO");
  check(main.quickOpenOffset !== null && qoBlock && main.quickOpenOffset === qoBlock.headerOffset, "qo-on.rar: the locator's quick open offset points at the QO header", `${main.quickOpenOffset} vs ${qoBlock?.headerOffset}`);
  const qoOff = await readHeaders([path.join(RAR5, "qo-off.rar")], { window: 1 << 30 });
  check(!qoOff.blocks.some((b) => b.name === "QO"), "qo-off.rar: no QO header");

  // volumes
  const vol = await readHeaders(volumesOf(RAR5, "vol.part01.rar"));
  const exe = vol.entries.find((e) => e.name === "bsdcat.exe");
  check(exe.pieces.length > 1 && exe.pieces.reduce((n, p) => n + p.size, 0) === exe.packedSize, `vol: bsdcat.exe spans ${exe.pieces.length} volumes`);
  const vm0 = await readHeaders(volumesOf(RAR5, "vol-m0.part01.rar"));
  check(vm0.entries.every((e) => e.complete) && vm0.entries.find((e) => e.name === "text.txt").pieces.length > 5, "vol-m0: stored files split over many volumes");
  // a set read from the second volume on leaves the split file out
  const tail = await readHeaders(volumesOf(RAR5, "vol.part01.rar").slice(1));
  check(!tail.entries.some((e) => e.name === "text.txt" && e.complete), "a set read from its second volume leaves out the file that started before it");

  // passwords
  const pass = await one("pass.rar");
  const text = pass.find((e) => e.name === "text.txt");
  check(text.encrypted && text.encryption.kind === "rar5" && text.encryption.check, "pass.rar: encryption record with a check value");
  await expectError("pass.rar: wrong password -> password_wrong", () => deriveRarKey(text, "nope"), "password_wrong");
  await expectError("pass.rar: no password -> password_needed", () => deriveRarKey(text, ""), "password_needed");
  await expectError("pass.rar: unpacker without a key -> password_needed", () => createRarUnpacker(text, {}), "password_needed");
  await expectError("hp.rar: headers without a password -> password_needed", () => readHeaders([path.join(RAR5, "hp.rar")], { password: null }), "password_needed");
  await expectError("hp.rar: headers with a wrong password -> password_wrong", () => readHeaders([path.join(RAR5, "hp.rar")], { password: "nope" }), "password_wrong");
  await expectError("vol-hp: headers with a wrong password -> password_wrong", () => readHeaders(volumesOf(RAR5, "vol-hp.part01.rar"), { password: "nope" }), "password_wrong");
  const pb = await one("pass-blake.rar");
  check(pb.every((e) => e.mac && e.blake2), "pass-blake.rar: BLAKE2sp keyed with the password (MAC)");

  // a solid file can't be decoded on its own
  await expectError("solid file without the state of the file before it", () => createRarUnpacker(solid.find((e) => e.solid), {}), "failed", "solid");

  // self-extractor: 300 KB of something before the archive
  const raw = fs.readFileSync(path.join(RAR5, "m3.rar"));
  const sfx = Buffer.concat([crypto.randomBytes(300000).map((b) => (b === 0x52 ? 0 : b)), raw]);
  const s = await readHeaders(null, { bufs: [new Uint8Array(sfx)] }).catch((e) => e);
  check(!(s instanceof Error) && s.entries.length === m3.length && s.entries[0].dataOffset === m3[0].dataOffset + 300000, "a RAR5 archive after a 300 KB self-extractor stub is found");
  const far = Buffer.concat([Buffer.alloc(0x100001 + 100, 1), raw]);
  await expectError("a signature after the first 1 MB is not looked for", () => readHeaders(null, { bufs: [new Uint8Array(far)] }), "not_rar");
}

// ------------------------------------------------------------------------------------------
// Hostile RAR5 input, made by patching real archives
// ------------------------------------------------------------------------------------------

/** Encode a RAR5 vint. */
function vint(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}

/** Read the vint at b[i]: [value, length]. */
function readVint(b, i) {
  let v = 0;
  let mul = 1;
  for (let k = 0; ; k++) {
    v += (b[i + k] & 0x7f) * mul;
    mul *= 128;
    if (!(b[i + k] & 0x80)) return [v, k + 1];
  }
}

/**
 * Rebuild the RAR5 header at `off` after `edit(body)` changes its body (everything after the
 * size field); the size and CRC are written again. Returns the new archive.
 */
function patchHeader5(file, off, edit) {
  const [size, sl] = readVint(file, off + 4);
  const body = Array.from(file.subarray(off + 4 + sl, off + 4 + sl + size));
  const nb = edit(body) || body;
  const sizeBytes = vint(nb.length);
  const crc = crc32(0, new Uint8Array([...sizeBytes, ...nb]));
  const head = [crc & 0xff, (crc >>> 8) & 0xff, (crc >>> 16) & 0xff, crc >>> 24, ...sizeBytes, ...nb];
  return new Uint8Array([...file.subarray(0, off), ...head, ...file.subarray(off + 4 + sl + size)]);
}

/** Positions of the fields in a file header body: {name, unp, comp} as [index, length]. */
function fileFields(body) {
  let i = 0;
  const next = () => {
    const [v, l] = readVint(body, i);
    const at = [i, l, v];
    i += l;
    return at;
  };
  next(); // type
  const flags = next()[2];
  if (flags & 1) next(); // extra size
  if (flags & 2) next(); // data size
  const fflags = next()[2];
  const unp = next();
  next(); // attributes
  if (fflags & 2) i += 4;
  if (fflags & 4) i += 4;
  const comp = next();
  next(); // host OS
  const nlen = next();
  return { unp, comp, name: [i, nlen[2]] };
}

async function hostile() {
  console.log("Hostile RAR5 input");
  const m3 = new Uint8Array(fs.readFileSync(path.join(RAR5, "m3.rar")));
  const { blocks, entries } = await readHeaders(null, { bufs: [m3], window: 1 << 30 });
  const textBlock = blocks.find((b) => b.kind === "file" && b.name === "text.txt");
  const off = textBlock.headerOffset;

  // a flipped byte in a header
  const flipped = m3.slice();
  flipped[off + 20] ^= 0x40;
  await expectError("flipped header byte -> header CRC-32 mismatch", () => readHeaders(null, { bufs: [flipped] }), "failed", `the RAR header at byte ${off} is corrupt (header CRC-32 mismatch)`);

  // truncated inside a header and inside data
  await expectError("archive cut inside a header", () => readHeaders(null, { bufs: [m3.subarray(0, off + 10)] }), "failed", "cut off");
  const st = await parseRarBlocks(m3.subarray(0, off + 10), 0, {});
  check(st.needMore && st.next === off, "a window cut inside a header asks for more from the header's start");
  const text = entries.find((e) => e.name === "text.txt");
  await expectError(
    "packed data cut short -> error",
    () => decode(text, [m3], { data: m3.subarray(text.dataOffset, text.dataOffset + text.packedSize - 100) }),
    "failed",
  );

  // a vint of 11 bytes as the header size
  const v11 = new Uint8Array([...m3.subarray(0, off + 4), ...new Array(10).fill(0x80), 0x01, ...m3.subarray(off + 7)]);
  await expectError("an 11-byte vint -> refused", () => readHeaders(null, { bufs: [v11] }), "failed", "longer than 10 bytes");

  // data size past the end of the volume
  const short = m3.subarray(0, text.dataOffset + 1000);
  await expectError("data size past the end of the archive -> error", () => readHeaders(null, { bufs: [short] }), "failed");

  // a name with ../ is reported as stored
  const evil = patchHeader5(m3, off, (body) => {
    const { name } = fileFields(body);
    const n = Array.from(Buffer.from("../e.txt"));
    body.splice(name[0], name[1], ...n);
  });
  const ev = (await readHeaders(null, { bufs: [evil] })).entries;
  check(ev.some((e) => e.name === "../e.txt"), "a name with ../ is reported verbatim");

  // declared size smaller than the real output
  const smaller = patchHeader5(m3, off, (body) => {
    const { unp } = fileFields(body);
    body.splice(unp[0], unp[1], ...vint(100000));
  });
  const se = (await readHeaders(null, { bufs: [smaller] })).entries.find((e) => e.name === "text.txt");
  se.crc32 = null;
  await expectError("declared size smaller than the output -> expands beyond", () => decode(se, [smaller]), "failed", "expands beyond the 100000 bytes declared");

  // a 5 GB (RAR7 fractional) dictionary and a 64 GB one are refused
  for (const [bits, fract, gb] of [
    [15, 8, 5],
    [19, 0, 64],
  ]) {
    const huge = patchHeader5(m3, off, (body) => {
      const { comp } = fileFields(body);
      const v = comp[2];
      const nv = (v & 0x3c0) | 1 | (bits << 10) | (fract << 15);
      body.splice(comp[0], comp[1], ...vint(nv));
    });
    const he = (await readHeaders(null, { bufs: [huge] })).entries.find((e) => e.name === "text.txt");
    check(he.dictSize === gb * 2 ** 30 && /dictionary/.test(he.unsupported || ""), `a ${gb} GB dictionary is refused`, `${he.dictSize} ${he.unsupported}`);
    await expectError(`a ${gb} GB dictionary: no unpacker`, () => createRarUnpacker(he, {}), "failed", "dictionary");
  }

  // corrupt packed data must fail cleanly (no hang, no crash), whatever the byte
  const m5 = new Uint8Array(fs.readFileSync(path.join(RAR5, "m5.rar")));
  const e5 = (await readHeaders(null, { bufs: [m5] })).entries.find((e) => e.name === "bsdcat.exe");
  let clean = 0;
  for (let k = 0; k < 40; k++) {
    const data = m5.slice(e5.dataOffset, e5.dataOffset + e5.packedSize);
    data[Math.floor(rand() * data.length)] ^= 1 << Math.floor(rand() * 8);
    try {
      decode(e5, [m5], { data });
    } catch (e) {
      if (e.code === "failed") clean += 1;
      else console.log("      unexpected", e);
    }
  }
  check(clean >= 30, `40 single-bit corruptions of packed data: ${clean} caught as "failed", none crashed`);
}

// ------------------------------------------------------------------------------------------
// RAR 1.5 to 4.x: libarchive's test archives
// ------------------------------------------------------------------------------------------

const RAR4 = path.join(FIX, "rar4");
// the two sets that unpack to 241 MB each
const RAR4_BIG = ["test_read_format_rar_multivolume.part0001.rar", "test_read_format_rar_ppmd_lzss_conversion.rar"];

/** The passwords of the libarchive tests: d.txt of rar4_encrypted.rar has its own. */
function rar4Password(set) {
  if (set.startsWith("test_read_format_rar4_")) return (e) => (e && e.name === "d.txt" && set === "test_read_format_rar4_encrypted.rar" ? "password2" : "password");
  if (set.startsWith("test_read_format_rar_encryption_")) return "12345678";
  return null;
}

async function rar4Archives() {
  console.log("RAR4 archives");
  const sets = Object.keys(MANIFEST.rar4).filter((s) => !QUICK || !RAR4_BIG.includes(s));
  for (const set of sets) {
    const expected = MANIFEST.rar4[set];
    const sums = new Set(Object.values(expected));
    const vols = volumesOf(RAR4, set);
    const password = rar4Password(set);

    const listings = [];
    for (const window of [512, 4096, 1 << 30]) {
      try {
        const { entries } = await readHeaders(vols, { window, password });
        listings.push(JSON.stringify(entries.map((e) => [e.name, e.size, e.pieces, e.crc32])));
      } catch (e) {
        check(false, `${set}: headers with ${window}-byte windows`, e.stack);
      }
    }
    check(listings.length === 3 && listings.every((l) => l === listings[0]), `${set}: same entries with 512 B, 4 KB and whole-file windows`);

    const packed = vols.reduce((n, v) => n + fs.statSync(v).size, 0);
    const chunks = RAR4_BIG.includes(set) ? [65536] : packed > 50000 ? [7, 65536, 0] : [1, 7, 65536, 0];
    for (const chunk of chunks) {
      try {
        const { entries, got } = await decodeAll(vols, { chunk, password });
        const bad = [];
        let links = 0;
        for (const e of entries) {
          if (e.dir) continue;
          // UnRAR on Windows leaves Unix symlinks out of the manifest; their data (the target)
          // still has to pass its CRC-32, which decodeAll checks.
          if (e.isLink) {
            links += 1;
            continue;
          }
          const sum = got[e.name];
          // a name in a code page UnRAR reads differently is matched by its contents alone
          if (!(expected[e.name] === sum || (!(e.name in expected) && sums.has(sum)))) bad.push(e.name);
        }
        const files = entries.filter((e) => !e.dir).length;
        check(files > 0 && bad.length === 0, `${set}: ${files} files match the manifest${links ? ` (${links} links by CRC-32)` : ""} (chunks of ${chunk || "random"} bytes)`, bad.join(", "));
      } catch (e) {
        check(false, `${set}: decode with chunks of ${chunk || "random"} bytes`, e.stack);
      }
    }
  }
}

async function rar4Details() {
  console.log("RAR4 details");
  const one = async (f, password = null) => (await readHeaders([path.join(RAR4, f)], { password })).entries;

  const basic = await one("test_read_format_rar.rar");
  check(basic.every((e) => e.version === "rar4"), "RAR4 entries are marked rar4");
  const link = basic.find((e) => e.name === "testlink");
  check(link && link.isLink, "a Unix symlink is marked as a link");
  check(basic.some((e) => e.name === "testemptydir" && e.dir), "an empty directory is listed");

  const uni = await one("test_read_format_rar_unicode.rar");
  check(uni.some((e) => e.name === "表だよ/漢字長いファイル名long-filename-in-漢字.txt"), "Unicode names (the RAR 3 name encoding) decoded");

  const solid = await one("test_read_format_rar4_solid_encrypted.rar", "password");
  check(solid.slice(1).every((e) => e.solid) && solid.every((e) => e.arcSolid), "solid RAR4: files after the first are solid");
  const solidKey = await deriveRarKey(solid[1], "password");
  await expectError("solid RAR4 file without the state of the file before it", () => createRarUnpacker(solid[1], { key: solidKey }), "failed", "solid");

  // passwords: RAR 3.x stores no check value, so a wrong password shows up as a bad CRC-32 or
  // as corrupt data, and both read as password_wrong
  const enc = await one("test_read_format_rar4_encrypted.rar");
const b = enc.find((e) => e.name === "b.txt");
  check(!enc.find((e) => e.name === "a.txt").encrypted && b.encrypted && b.encryption.kind === "rar3" && b.encryption.salt, "rar4_encrypted.rar: a.txt plain, b.txt AES-128 with a salt");
  await expectError("RAR4: no password -> password_needed", () => createRarUnpacker(b, {}), "password_needed");
  const bufs = loadVols([path.join(RAR4, "test_read_format_rar4_encrypted.rar")]);
  for (const e of enc.filter((x) => x.encrypted)) {
    await expectError(`RAR4 ${e.name}: wrong password -> password_wrong`, async () => decode(e, bufs, { key: await deriveRarKey(e, "nope") }), "password_wrong");
  }
  await expectError("RAR4 encrypted headers without a password -> password_needed", () => readHeaders([path.join(RAR4, "test_read_format_rar_encryption_header.rar")], { password: null }), "password_needed");
  await expectError("RAR4 encrypted headers with a wrong password -> password_wrong", () => readHeaders([path.join(RAR4, "test_read_format_rar_encryption_header.rar")], { password: "nope" }), "password_wrong");
  const part = await one("test_read_format_rar_encryption_partially.rar", "12345678");
  check(part.some((e) => e.encrypted) && part.some((e) => !e.encrypted), "encryption_partially.rar: one file encrypted, one not");

  // multivolume: a file split over volumes
  const mv = await readHeaders(volumesOf(RAR4, "test_read_format_rar_multivolume.part0001.rar"));
  const split = mv.entries.find((e) => e.pieces.length > 1);
  check(split && split.complete && split.pieces.reduce((n, p) => n + p.size, 0) === split.packedSize, `multivolume: ${split?.name} spans ${split?.pieces.length} volumes`);

  // the self-extractor
  const sfx = await one("test_read_format_rar_sfx.exe");
  check(sfx.length === 5 && sfx[0].dataOffset > 90000, "sfx.exe: the archive after the stub is found");

  // no end of archive block: the archive just ends at its size
  check((await one("test_read_format_rar_noeof.rar")).length === 1, "noeof.rar: an archive without an end block is listed");
}

async function rar4Hostile() {
  console.log("RAR4 hostile input");
  const raw = new Uint8Array(fs.readFileSync(path.join(RAR4, "test_read_format_rar_compress_normal.rar")));
  const { entries } = await readHeaders(null, { bufs: [raw] });
  const html = entries.find((e) => e.name === "LibarchiveAddingTest.html");

  // header CRC flip
  const flip = raw.slice();
  flip[html.dataOffset - 10] ^= 0x40;
  await expectError("RAR4: a damaged file header fails its CRC", () => readHeaders(null, { bufs: [flip] }), "failed", "CRC");

  // truncated packed data
  const cut = raw.slice(html.dataOffset, html.dataOffset + Math.floor(html.packedSize / 2));
  await expectError("RAR4: packed data cut in half", () => decode(html, [raw], { data: cut }), "failed");

  // more output than declared
  const small = { ...html, size: 100 };
  await expectError("RAR4: data that expands past the declared size", () => decode(small, [raw]), "failed", "expands beyond");

  // single-bit corruptions of LZ, PPMd and VM filter data
  for (const [file, name] of [
    ["test_read_format_rar_compress_normal.rar", "LibarchiveAddingTest.html"],
    ["test_read_format_rar_filter.rar", "bsdcat.exe"],
    ["test_read_format_rar_unicode.rar", "abcdefghijklmnopqrsテスト.txt"],
    ["test_read_format_rar_multi_lzss_blocks.rar", "multi_lzss_blocks_test.txt"],
  ]) {
    const buf = new Uint8Array(fs.readFileSync(path.join(RAR4, file)));
    const e = (await readHeaders(null, { bufs: [buf] })).entries.find((x) => x.name.startsWith(name.slice(0, 18)));
    let clean = 0;
    const tries = 25;
    for (let k = 0; k < tries; k++) {
      const data = buf.slice(e.dataOffset, e.dataOffset + e.packedSize);
      data[Math.floor(rand() * data.length)] ^= 1 << Math.floor(rand() * 8);
      try {
        decode(e, [buf], { data });
      } catch (err) {
        if (err.code === "failed") clean += 1;
        else console.log("      unexpected", err);
      }
    }
    check(clean >= tries * 0.6, `${file}: ${tries} single-bit corruptions, ${clean} caught as "failed", none crashed`);
  }
}

// ------------------------------------------------------------------------------------------
// Speed
// ------------------------------------------------------------------------------------------

async function speed(label, file, name, password = PASSWORD, minTime = 1500) {
  const bufs = loadVols(volumesOf(path.dirname(file), path.basename(file)));
  const { entries } = await readHeaders(null, { bufs, window: 1 << 30, password });
  const e = entries.find((x) => x.name === name);
  if (!e) return check(false, `speed: ${name} not in ${file}`);
  const key = e.encrypted ? await deriveRarKey(e, password) : null;
  // warm up, then time
  decode(e, bufs, { key });
  const t = performance.now();
  let reps = 0;
  let bytes = 0;
  while (performance.now() - t < minTime || reps < 1) {
    decode(e, bufs, { key });
    reps += 1;
    bytes += e.size;
  }
  const s = (performance.now() - t) / 1000;
  console.log(`  ${label}: ${(bytes / s / 1e6).toFixed(1)} MB/s (${(e.size / 1e6).toFixed(2)} MB, ${reps} runs)`);
}

// ------------------------------------------------------------------------------------------

const t0 = performance.now();
// speed first, before the corrupt inputs below teach the JIT about odd paths
console.log("Speed");
await speed("RAR5 -m3 text", path.join(RAR5, "m3.rar"), "text.txt");
await speed("RAR5 -m3 zeros", path.join(RAR5, "m3.rar"), "zeros.bin");
await speed("RAR5 -m5 text", path.join(RAR5, "m5.rar"), "text.txt");
await speed("RAR5 -m5 x86 (E8 filter)", path.join(RAR5, "m5.rar"), "bsdcat.exe");
await speed("RAR5 -m3 + BLAKE2sp", path.join(RAR5, "blake.rar"), "text.txt");
await speed("RAR5 -m3 + AES-256", path.join(RAR5, "pass.rar"), "text.txt");
await speed("RAR4 LZ (multi_lzss_blocks)", path.join(RAR4, "test_read_format_rar_multi_lzss_blocks.rar"), "multi_lzss_blocks_test.txt");
await speed("RAR4 LZ + E8 VM filter (bsdcat.exe)", path.join(RAR4, "test_read_format_rar_filter.rar"), "bsdcat.exe");
await speed("RAR4 PPMd (compress_best, 20 KB html)", path.join(RAR4, "test_read_format_rar_compress_best.rar"), "LibarchiveAddingTest.html");
if (!QUICK) await speed("RAR4 PPMd + LZ (ppmd_lzss_conversion)", path.join(RAR4, "test_read_format_rar_ppmd_lzss_conversion.rar"), "ppmd_lzss_conversion_test.txt", null, 0);
await rar5Archives();
await rar5Details();
await hostile();
await rar4Archives();
await rar4Details();
await rar4Hostile();

console.log(`\n${passes} passed, ${failures} failed (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
process.exit(failures ? 1 : 0);
