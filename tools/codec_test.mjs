// Tests for the 7z codecs in extension/engine/codecs.
//
//   node tools/codec_test.mjs <scratch dir> [--quick] [--verbose]
//
// The fixtures come from tools/make_codec_fixtures.py (run with the venv's Python at
// %LOCALAPPDATA%\linkunzip-venv, which needs py7zr); when <scratch dir>/manifest.json is missing
// this script runs it first. Every case is decoded with its coder chain in several chunk sizes
// (1 byte, 7 bytes, 64 KiB, random) and checked against the SHA-256 of the original. Then come
// hostile inputs (truncated, flipped bytes, sizes too small, absurd properties), BCJ2 against
// vectors made by an encoder written from Bcj2.c's decoder logic (no real 7-Zip here), and a
// speed line per codec. --quick skips the large cases and the speed lines.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { codecStream, createLzma2Decoder, createLzmaDecoder, EMPTY } from "../extension/engine/codecs/lzma.js";
import { arm64Convert, BRANCH_CODERS, createArm64Decoder, createRiscvDecoder, createX86Decoder } from "../extension/engine/codecs/bcj.js";
import { bcj2Decode, createBcj2Decoder } from "../extension/engine/codecs/bcj2.js";
import { createPpmdDecoder } from "../extension/engine/codecs/ppmd7.js";
import { createBzip2Decoder } from "../extension/engine/codecs/bzip2.js";
import { Coded } from "../extension/engine/errors.js";

const dir = process.argv[2];
const quick = process.argv.includes("--quick");
if (!dir) {
  console.error("usage: node tools/codec_test.mjs <scratch dir> [--quick]");
  process.exit(2);
}

if (!existsSync(join(dir, "manifest.json"))) {
  const venv = join(process.env.LOCALAPPDATA || "", "linkunzip-venv", "Scripts", "python.exe");
  const python = existsSync(venv) ? venv : "python";
  console.log(`making fixtures with ${python} ...`);
  execFileSync(python, ["-I", join(import.meta.dirname, "make_codec_fixtures.py"), dir], { stdio: "inherit" });
}
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

let passed = 0;
const failures = [];
const verbose = process.argv.includes("--verbose");
function check(ok, name, detail = "") {
  if (verbose) console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (ok) passed++;
  else {
    failures.push(`${name}${detail ? ": " + detail : ""}`);
    console.log(`FAIL ${name} ${detail}`);
  }
}

const hex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
const sha = (parts) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex");
};

const FACTORIES = {
  "030101": createLzmaDecoder,
  21: createLzma2Decoder,
  "030401": createPpmdDecoder,
  "040202": createBzip2Decoder,
  ...BRANCH_CODERS,
};

function makeStage(coder, opts = {}) {
  const make = FACTORIES[coder.method];
  if (!make) throw new Error(`no decoder for method ${coder.method}`);
  return make(hex(coder.props), { unpackSize: coder.size, ...opts });
}

/** Pushes through one decoder, following `pending`. */
function pushAll(d, chunk, final) {
  const out = [];
  let first = true;
  do {
    for (const p of d.push(first ? chunk : EMPTY, final)) out.push(p);
    first = false;
  } while (d.pending);
  return out;
}

/** Decodes `packed` through the chain, in chunks from `sizes()`; returns { hash, length, ms }. */
function decodeChain(chain, packed, sizes, opts = {}) {
  const stages = chain.map((c, i) => makeStage(i === 0 && opts.size0 !== undefined ? { ...c, size: opts.size0 } : c, opts));
  const h = createHash("sha256");
  let length = 0;
  const feed = (k, chunk, final) => {
    const outs = pushAll(stages[k], chunk, final);
    if (k === stages.length - 1) {
      for (const o of outs) {
        h.update(o);
        length += o.length;
      }
      return;
    }
    for (const o of outs) feed(k + 1, o, false);
    if (final) feed(k + 1, EMPTY, true);
  };
  const t = performance.now();
  let p = 0;
  while (p < packed.length) {
    const n = sizes();
    feed(0, packed.subarray(p, p + n), false);
    p += n;
  }
  feed(0, EMPTY, true);
  return { hash: h.digest("hex"), length, ms: performance.now() - t };
}

let seed = 12345;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const fixed = (n) => () => n;
const randomSizes = () => () => 1 + Math.floor(rnd() ** 3 * 100000);

const isFailed = (e) => e instanceof Coded && e.code === "failed";
function expectFailed(name, fn, pattern) {
  try {
    fn();
    check(false, name, "no error");
  } catch (e) {
    const ok = isFailed(e) && (!pattern || pattern.test(e.message));
    check(ok, name, ok ? "" : String(e?.stack || e));
  }
}

const packedOf = (c) => new Uint8Array(readFileSync(join(dir, `${c.name}.packed`)));
const byName = Object.fromEntries(manifest.map((c) => [c.name, c]));
const isBig = (c) => c.size > 64 << 20;

// ---- correctness on every fixture ----
for (const c of manifest) {
  if (quick && isBig(c)) continue;
  const packed = packedOf(c);
  const runs = [["64k", fixed(65536)]];
  if (!isBig(c)) runs.push(["random", randomSizes()]);
  if (packed.length < 1 << 20) runs.push(["7b", fixed(7)]);
  if (packed.length < 100 << 10) runs.push(["1b", fixed(1)]);
  for (const [label, sizes] of runs) {
    try {
      const r = decodeChain(c.coders, packed, sizes);
      check(r.hash === c.sha256 && r.length === c.size, `${c.name} [${label}]`, r.hash === c.sha256 ? "" : `got ${r.length} bytes, wrong hash`);
    } catch (e) {
      check(false, `${c.name} [${label}]`, String(e?.stack || e));
    }
  }
}

// pauseAfter: the output comes in small steps and is still right
for (const name of ["lzma_zeros", "lzma2_zeros", "ppmd_o6_m24_zeros", "bzip2_zeros", "bzip2_text"]) {
  const c = byName[name];
  if (!c) continue;
  let maxStep = 0;
  const d = makeStage(c.coders[0], { pauseAfter: 1 << 16 });
  const h = createHash("sha256");
  let length = 0;
  const packed = packedOf(c);
  const take = (chunk, final) => {
    let first = true;
    do {
      let step = 0;
      for (const p of d.push(first ? chunk : EMPTY, final)) {
        h.update(p);
        step += p.length;
      }
      length += step;
      maxStep = Math.max(maxStep, step);
      first = false;
    } while (d.pending);
  };
  for (let p = 0; p < packed.length; p += 65536) take(packed.subarray(p, p + 65536), false);
  take(EMPTY, true);
  check(h.digest("hex") === c.sha256 && length === c.size, `${name} pauseAfter`, `${length}`);
  check(maxStep <= (1 << 16) + 300, `${name} pauseAfter step size`, `largest step ${maxStep}`);
}

// codecStream as a TransformStream
{
  const c = byName.lzma2_text;
  const packed = packedOf(c);
  const src = new ReadableStream({
    start(ctl) {
      for (let p = 0; p < packed.length; p += 10000) ctl.enqueue(packed.slice(p, p + 10000));
      ctl.close();
    },
  });
  const h = createHash("sha256");
  for await (const piece of src.pipeThrough(codecStream(makeStage(c.coders[0], { pauseAfter: 1 << 18 })))) h.update(piece);
  check(h.digest("hex") === c.sha256, "codecStream lzma2_text");
}

// ---- hostile input ----
const singles = manifest.filter((c) => c.coders.length === 1 && c.size > 0 && c.size < 8 << 20 && c.name !== "bzip2_multistream");
for (const c of singles) {
  const packed = packedOf(c);
  const coder = c.coders[0];
  // truncated
  for (const cut of [0.5, 0.97]) {
    const n = Math.floor(packed.length * cut);
    if (n === 0) continue;
    expectFailed(`${c.name} truncated at ${n}/${packed.length}`, () => decodeChain([coder], packed.subarray(0, n), fixed(4096)));
  }
  // declared size too small: an error, or (PPMd without an end marker, where the range coder
  // can look finished a symbol early, as in 7-Zip) exactly the declared bytes and no more
  for (const less of [1, Math.min(1000, c.size)]) {
    if (c.size - less < 0) continue;
    const name = `${c.name} unpackSize ${c.size - less} < real`;
    try {
      const r = decodeChain([{ ...coder, size: c.size - less }], packed, fixed(65536));
      check(coder.method === "030401" && r.length === c.size - less, name, `no error, ${r.length} bytes`);
    } catch (e) {
      check(isFailed(e) && /expands beyond|ends before|corrupt/.test(e.message), name, String(e?.stack || e));
    }
  }
  // flipped bytes: an error must be failed(); wrong output is allowed (the 7z CRC catches it)
  let wrong = 0;
  let caught = 0;
  for (let k = 0; k < 6; k++) {
    const bad = packed.slice();
    const at = Math.floor(rnd() * bad.length);
    bad[at] ^= 1 << Math.floor(rnd() * 8);
    try {
      const r = decodeChain([coder], bad, fixed(65536));
      if (r.hash !== c.sha256) wrong++;
    } catch (e) {
      if (isFailed(e)) caught++;
      else check(false, `${c.name} flipped byte at ${at}`, String(e?.stack || e));
    }
  }
  check(true, `${c.name} flipped bytes (${caught} rejected, ${wrong} decoded to other data)`);
}
// the expands-beyond message specifically, where the format allows telling
for (const name of ["lzma_text", "lzma2_text", "ppmd_o6_m24_text", "bzip2_text", "lzma2_zeros", "bzip2_zeros"]) {
  const c = byName[name];
  expectFailed(`${name} size - 1000 says expands beyond`, () => decodeChain([{ ...c.coders[0], size: c.size - 1000 }], packedOf(c), fixed(65536)), /expands beyond/);
}
// garbage of every size into every decoder
for (const [method, props] of [["030101", "5d00001000"], ["21", "16"], ["030401", "0600000001"], ["040202", ""]]) {
  for (const n of [1, 5, 100, 70000]) {
    const junk = new Uint8Array(n);
    for (let i = 0; i < n; i++) junk[i] = rnd() * 256;
    if (method === "040202" && n > 4) junk.set([0x42, 0x5a, 0x68, 0x39]);
    expectFailed(`garbage ${n} bytes into ${method}`, () => decodeChain([{ method, props, size: 1 << 20 }], junk, fixed(1000)));
  }
}
// properties
expectFailed("PPMd asking for 4 GiB", () => createPpmdDecoder(hex("06ffffffff"), { unpackSize: 10 }), /2 GiB/);
expectFailed("PPMd asking for 2 GiB + 1", () => createPpmdDecoder(hex("0601000080"), { unpackSize: 10 }), /2 GiB/);
expectFailed("PPMd order 1", () => createPpmdDecoder(hex("0100001000"), { unpackSize: 10 }));
expectFailed("LZMA lc + lp > 4", () => createLzmaDecoder(hex("0d00001000"), { unpackSize: 10 }), /lc \+ lp/);
expectFailed("LZMA bad properties byte", () => createLzmaDecoder(hex("e100001000"), { unpackSize: 10 }));
expectFailed("LZMA2 dictionary property 41", () => createLzma2Decoder(hex("29"), { unpackSize: 10 }));
{
  // a 4 GiB dictionary costs nothing when the data is small: the window follows the output size
  const c = byName.lzma_text;
  const props = hex(c.coders[0].props);
  props.set([0xff, 0xff, 0xff, 0xff], 1);
  const before = process.memoryUsage().arrayBuffers;
  const r = decodeChain([{ ...c.coders[0], props: Buffer.from(props).toString("hex") }], packedOf(c), fixed(65536));
  check(r.hash === c.sha256, "LZMA with a 4 GiB dictionary on 3 MB of data");
  const lz2 = createLzma2Decoder(hex("28"), { unpackSize: 1 << 20 });
  check(lz2.core.win.length <= 1 << 20, "LZMA2 dictionary property 40 allocates little", `${lz2.core.win.length}`);
  check(process.memoryUsage().arrayBuffers - before < 256 << 20, "no huge allocation");
}

// ---- branch filters without a real encoder here: ARM64, RISC-V round trips ----
{
  const data = new Uint8Array(1 << 20);
  for (let i = 0; i < data.length; i++) data[i] = rnd() * 256;
  for (let i = 0; i < data.length; i += 16) {
    data[i + 3] = 0x94 | (data[i + 3] & 3); // BL
    data[i + 7] = (data[i + 7] & 0x60) | 0x90; // ADRP
  }
  const enc = data.slice();
  arm64Convert(enc, enc.length, 0, true);
  const d = createArm64Decoder(new Uint8Array(0), { unpackSize: data.length });
  const outs = [];
  for (let p = 0; p < enc.length; p += 999) outs.push(...d.push(enc.subarray(p, p + 999), false));
  outs.push(...d.push(EMPTY, true));
  check(sha(outs) === sha([data]) && sha([enc]) !== sha([data]), "ARM64 round trip (own encoder)");
}
{
  // RISC-V encoder: riscv_encode from xz's src/liblzma/simple/riscv.c (0BSD)
  const riscvEncode = (buf, size, pos) => {
    if (size < 8) return 0;
    size -= 8;
    const r32 = (i) => buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
    const w32 = (i, v) => {
      buf[i] = v;
      buf[i + 1] = v >>> 8;
      buf[i + 2] = v >>> 16;
      buf[i + 3] = v >>> 24;
    };
    let i;
    for (i = 0; i <= size; i += 2) {
      let inst = buf[i];
      if (inst === 0xef) {
        const b1 = buf[i + 1];
        if ((b1 & 0x0d) !== 0) continue;
        const b2 = buf[i + 2];
        const b3 = buf[i + 3];
        let addr = ((b1 & 0xf0) << 8) | ((b2 & 0x0f) << 16) | ((b2 & 0x10) << 7) | ((b2 & 0xe0) >>> 4) | ((b3 & 0x7f) << 4) | ((b3 & 0x80) << 13);
        addr = (addr + pos + i) | 0;
        buf[i + 1] = (b1 & 0x0f) | ((addr >>> 13) & 0xf0);
        buf[i + 2] = addr >>> 9;
        buf[i + 3] = addr >>> 1;
        i += 2;
      } else if ((inst & 0x7f) === 0x17) {
        inst |= (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
        if (inst & 0xe80) {
          const inst2 = r32(i + 4);
          if (((inst << 8) ^ (inst2 - 3)) & 0xf8003) {
            i += 4;
            continue;
          }
          let addr = (inst & 0xfffff000) + (inst2 >>> 20) - ((inst2 >>> 19) & 0x1000);
          addr = (addr + pos + i) | 0;
          w32(i, 0x17 | (2 << 7) | (inst2 << 12));
          buf[i + 4] = addr >>> 24;
          buf[i + 5] = addr >>> 16;
          buf[i + 6] = addr >>> 8;
          buf[i + 7] = addr;
        } else {
          const fakeRs1 = inst >>> 27;
          if (((inst - 0x3117) << 18) >>> 0 >= (fakeRs1 & 0x1d)) {
            i += 2;
            continue;
          }
          const fakeAddr = r32(i + 4);
          const fakeInst2 = (inst >>> 12) | (fakeAddr << 20);
          w32(i, 0x17 | (fakeRs1 << 7) | (fakeAddr & 0xfffff000));
          w32(i + 4, fakeInst2);
        }
        i += 6;
      }
    }
    return i;
  };
  const data = new Uint8Array(1 << 20);
  for (let i = 0; i < data.length; i++) data[i] = rnd() * 256;
  for (let i = 0; i < data.length - 16; i += 12) {
    const k = Math.floor(rnd() * 3);
    if (k === 0) data[i] = 0xef; // JAL
    else if (k === 1) data[i] = (data[i] & 0x80) | 0x17; // AUIPC
    else {
      // AUIPC rd=x5 followed by a matching I-type instruction using rs1=x5
      data.set([0x97, 0x02, data[i + 2], data[i + 3]], i);
      data[i + 4] = 0x03 | (data[i + 4] & 0x7c);
      data[i + 5] = (data[i + 5] & 0x70) | 0x80;
      data[i + 6] = (data[i + 6] & 0xf0) | 0x02;
    }
  }
  const enc = data.slice();
  let p = 0;
  while (p < enc.length) {
    const n = riscvEncode(enc.subarray(p), enc.length - p, p);
    if (n === 0) break;
    p += n;
  }
  const d = createRiscvDecoder(new Uint8Array(0), { unpackSize: data.length });
  const outs = [];
  for (let q = 0; q < enc.length; q += 777) outs.push(...d.push(enc.subarray(q, q + 777), false));
  outs.push(...d.push(EMPTY, true));
  check(sha(outs) === sha([data]) && sha([enc]) !== sha([data]), "RISC-V round trip (encoder from xz)");
}
{
  const data = new Uint8Array(4096).fill(0xe8);
  const d = createX86Decoder(new Uint8Array(0), { unpackSize: 100 });
  expectFailed("x86 filter: more than unpackSize", () => d.push(data, true), /expands beyond/);
  expectFailed("ARM64 misaligned start offset", () => createArm64Decoder(hex("01000000")));
}

// ---- BCJ2 against an encoder written from Bcj2.c's decoder logic ----
class RangeEncoder {
  constructor() {
    this.low = 0;
    this.range = 0xffffffff;
    this.cache = 0;
    this.cacheSize = 1;
    this.out = [];
  }
  bit(probs, i, bit) {
    const p = probs[i];
    const bound = (this.range >>> 11) * p;
    if (bit === 0) {
      this.range = bound;
      probs[i] = p + ((2048 - p) >>> 5);
    } else {
      this.low += bound;
      this.range -= bound;
      probs[i] = p - (p >>> 5);
    }
    while (this.range < 1 << 24) {
      this.range = (this.range * 256) >>> 0;
      this.shiftLow();
    }
  }
  shiftLow() {
    if (this.low < 0xff000000 || this.low > 0xffffffff) {
      const carry = this.low > 0xffffffff ? 1 : 0;
      let temp = this.cache;
      do {
        this.out.push((temp + carry) & 0xff);
        temp = 0xff;
      } while (--this.cacheSize !== 0);
      this.cache = Math.floor((this.low % 2 ** 32) / 2 ** 24);
    }
    this.cacheSize++;
    this.low = (this.low % 2 ** 24) * 256;
  }
  finish() {
    for (let i = 0; i < 5; i++) this.shiftLow();
    return Uint8Array.from(this.out);
  }
}
function bcj2Encode(data, decide) {
  const main = [];
  const call = [];
  const jump = [];
  const rc = new RangeEncoder();
  const probs = new Uint16Array(258).fill(1024);
  let prev = 0;
  let pos = 0;
  const n = data.length;
  while (pos < n) {
    const b = data[pos++];
    main.push(b);
    if ((b & 0xfe) === 0xe8 || (prev === 0x0f && (b & 0xf0) === 0x80)) {
      if (pos === n) break; // the output ends on the candidate: no bit for it
      const idx = b === 0xe8 ? 2 + prev : b === 0xe9 ? 1 : 0;
      const convert = pos + 4 <= n && decide(data, pos) ? 1 : 0;
      rc.bit(probs, idx, convert);
      if (convert) {
        const rel = data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16) | (data[pos + 3] << 24);
        const abs = (rel + pos + 4) >>> 0;
        (b === 0xe8 ? call : jump).push(abs >>> 24, (abs >>> 16) & 0xff, (abs >>> 8) & 0xff, abs & 0xff);
        pos += 4;
        prev = data[pos - 1];
      } else {
        prev = b;
      }
    } else {
      prev = b;
    }
  }
  return [Uint8Array.from(main), Uint8Array.from(call), Uint8Array.from(jump), rc.finish()];
}
const nearCall = (data, pos) => data[pos + 3] === 0 || data[pos + 3] === 0xff;
const bcjSets = {
  exe: (() => {
    const c = byName.x86_exe;
    const outs = [];
    const d = makeStage(c.coders[0]);
    outs.push(...pushAll(d, packedOf(c), true)); // only LZMA2: the BCJ-converted bytes are fine as input
    const all = new Uint8Array(c.coders[0].size);
    let o = 0;
    for (const p of outs) {
      all.set(p, o);
      o += p.length;
    }
    return all.subarray(0, 4 << 20);
  })(),
  branchy: (() => {
    const a = new Uint8Array(300000);
    for (let i = 0; i < a.length; i++) a[i] = rnd() < 0.2 ? [0xe8, 0xe9, 0x0f, 0x85, 0x00, 0xff][Math.floor(rnd() * 6)] : rnd() * 256;
    return a;
  })(),
  tailE8: Uint8Array.from([1, 2, 3, 0xe8, 5, 6, 0, 0xe8]),
  short: Uint8Array.from([0xe8, 1, 2]),
  empty: new Uint8Array(0),
};
function bcj2Sync(streams, size, chunk) {
  const d = createBcj2Decoder({ unpackSize: size });
  const pos = [0, 0, 0, 0];
  const outs = [];
  for (let guard = 0; guard < 1e7; guard++) {
    outs.push(...d.run());
    if (d.done) return outs;
    const i = d.need;
    if (pos[i] >= streams[i].length) d.end(i);
    else {
      d.feed(i, streams[i].subarray(pos[i], pos[i] + chunk));
      pos[i] += chunk;
    }
  }
  throw new Error("BCJ2 did not finish");
}
for (const [name, data] of Object.entries(bcjSets)) {
  for (const [dname, decide] of [["near", nearCall], ["all", () => true], ["random", () => rnd() < 0.5]]) {
    const streams = bcj2Encode(data, decide);
    for (const chunk of [1, 3, 4096, 1 << 20]) {
      if (chunk < 64 && data.length > 400000) continue;
      try {
        const outs = bcj2Sync(streams, data.length, chunk);
        check(sha(outs) === sha([data]), `BCJ2 ${name} ${dname} chunk ${chunk}`);
      } catch (e) {
        check(false, `BCJ2 ${name} ${dname} chunk ${chunk}`, String(e?.stack || e));
      }
    }
  }
}
{
  const data = bcjSets.branchy;
  const streams = bcj2Encode(data, () => true);
  async function* pieces(a, n) {
    for (let p = 0; p < a.length; p += n) yield a.subarray(p, p + n);
  }
  const outs = [];
  for await (const p of bcj2Decode([pieces(streams[0], 5000), pieces(streams[1], 64), streams[2].length ? new ReadableStream({ start(c) { c.enqueue(streams[2]); c.close(); } }) : pieces(streams[2], 1), pieces(streams[3], 7)], { unpackSize: data.length })) outs.push(p);
  check(sha(outs) === sha([data]), "BCJ2 async generator over iterables and a ReadableStream");
  const cut = streams.slice();
  cut[1] = cut[1].subarray(0, cut[1].length - 6);
  expectFailed("BCJ2 call stream cut short", () => bcj2Sync(cut, data.length, 4096), /ends early/);
  const badRc = streams.slice();
  badRc[3] = Uint8Array.from([1, ...streams[3].subarray(1)]);
  expectFailed("BCJ2 bad range coder start", () => bcj2Sync(badRc, data.length, 4096));
}

// ---- speed ----
if (!quick) {
  console.log("\nspeed (MB/s of output, Node " + process.version + "):");
  const line = (label, bytes, ms) => console.log(`  ${label.padEnd(28)} ${((bytes / 1048576) / (ms / 1000)).toFixed(1).padStart(7)} MB/s  (${(bytes / 1048576).toFixed(0)} MB)`);
  let bigData = null;
  for (const name of ["lzma_big", "lzma2_big", "ppmd_big", "bzip2_big"]) {
    const c = byName[name];
    if (!c) continue;
    const r = decodeChain(c.coders, packedOf(c), fixed(65536));
    check(r.hash === c.sha256, `${name} speed run`);
    line(name, r.length, r.ms);
    if (name === "lzma2_big") {
      const d = makeStage(c.coders[0]);
      const outs = pushAll(d, packedOf(c), true);
      bigData = new Uint8Array(c.size);
      let o = 0;
      for (const p of outs) {
        bigData.set(p, o);
        o += p.length;
      }
    }
  }
  if (bigData) {
    for (const [id, label] of [["03030103", "x86 BCJ"], ["03030501", "ARM"], ["03030701", "ARM Thumb"], ["0a", "ARM64"], ["03030205", "PowerPC"], ["03030805", "SPARC"], ["0b", "RISC-V"], ["03030401", "IA-64"], ["03", "Delta (4)"]]) {
      const d = BRANCH_CODERS[id](id === "03" ? Uint8Array.of(3) : new Uint8Array(0), { unpackSize: bigData.length });
      const t = performance.now();
      let n = 0;
      for (let p = 0; p < bigData.length; p += 65536) for (const o of d.push(bigData.subarray(p, p + 65536), false)) n += o.length;
      for (const o of d.push(EMPTY, true)) n += o.length;
      line(label, n, performance.now() - t);
    }
    const src = bigData.subarray(0, 32 << 20);
    const streams = bcj2Encode(src, nearCall);
    const t = performance.now();
    const outs = bcj2Sync(streams, src.length, 65536);
    line("BCJ2", src.length, performance.now() - t);
    check(sha(outs) === sha([src]), "BCJ2 speed run");
  }
}

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log("  " + f);
process.exit(failures.length ? 1 : 0);
