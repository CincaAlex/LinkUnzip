// One 7z folder (a block of packed data) turned back into its data: the folder's coders are
// built into a tree of pull-based nodes, the packed streams feed its leaves, and the main coder's
// output is the folder's data, read from the start. A file inside a solid folder is that output
// from its position on.
//
// Every node knows how much its coder may produce (the folder's unpack sizes): more is a bomb or
// a corrupt archive and fails; less fails at the end. AES is the exception: 7z pads encrypted data
// to whole 16-byte blocks, so its output is cut at its declared size.
//
// Decoders come from ../codecs (LZMA, LZMA2, PPMd, BZip2, BCJ2, the branch filters and Delta),
// pako for Deflate and crypto.js for AES-256-CBC. Their interface: push(chunk, final) returns the
// output so far; `pending` asks for push(EMPTY, final) again before more input.
//
// Packed streams come from a ByteReader the extraction already has open (the folder's first one)
// or, for folders with several (BCJ2's four), from their own Range requests: 7-Zip writes BCJ2's
// big main stream first and the small call, jump and range coder streams after it, but the
// decoder needs all four at once.

import { Inflate } from "../../vendor/pako-inflate.js";
import { BRANCH_CODERS } from "../codecs/bcj.js";
import { createBcj2Decoder } from "../codecs/bcj2.js";
import { createBzip2Decoder } from "../codecs/bzip2.js";
import { EMPTY, createLzma2Decoder, createLzmaDecoder } from "../codecs/lzma.js";
import { createPpmdDecoder } from "../codecs/ppmd7.js";
import { createAesCbcDecryptor } from "../crypto.js";
import { failed } from "../errors.js";
import { ByteReader } from "../source.js";

export const METHOD = {
  copy: "00",
  delta: "03",
  bcj: "03030103",
  bcj2: "0303011b",
  lzma: "030101",
  lzma2: "21",
  ppmd: "030401",
  deflate: "040108",
  deflate64: "040109",
  bzip2: "040202",
  aes: "06f10701",
};

/** What 7-Zip calls each method, for the methods LinkUnzip can't read too. */
const NAMES = {
  "00": "Copy",
  "03": "Delta",
  "04": "x86 BCJ",
  "05": "PowerPC",
  "06": "IA-64",
  "07": "ARM",
  "08": "ARM Thumb",
  "09": "SPARC",
  "0a": "ARM64",
  "0b": "RISC-V",
  "21": "LZMA2",
  "020302": "Swap2",
  "020304": "Swap4",
  "030101": "LZMA",
  "03030103": "x86 BCJ",
  "0303011b": "BCJ2",
  "03030205": "PowerPC",
  "03030401": "IA-64",
  "03030501": "ARM",
  "03030701": "ARM Thumb",
  "03030805": "SPARC",
  "030401": "PPMd",
  "040108": "Deflate",
  "040109": "Deflate64",
  "040202": "BZip2",
  "04f71101": "Zstd",
  "04f71102": "Brotli",
  "04f71104": "LZ4",
  "04f71105": "LZ5",
  "04f71106": "Lizard",
  "06f10701": "AES-256",
};

/** 7z ids 04 to 09 are the older short names of the branch filters (7-Zip reads both). */
const SHORT_BRANCH = { "04": "03030103", "05": "03030205", "06": "03030401", "07": "03030501", "08": "03030701", "09": "03030805" };

const SINGLE = new Set([METHOD.copy, METHOD.lzma, METHOD.lzma2, METHOD.ppmd, METHOD.deflate, METHOD.bzip2, METHOD.aes, ...Object.keys(BRANCH_CODERS), ...Object.keys(SHORT_BRANCH)]);

export const methodName = (id) => NAMES[id] || `0x${id || "?"}`;

/** Can LinkUnzip run this coder (with the number of inputs it has)? */
export const coderSupported = (coder) => (coder.id === METHOD.bcj2 ? coder.numIn === 4 : coder.numIn === 1 && SINGLE.has(coder.id));

/** Why this folder can't be decoded, or null. */
export function folderProblem(folder) {
  const bad = folder.coders.find((cd) => !coderSupported(cd));
  if (!bad) return null;
  return `compression method ${methodName(bad.id)}`;
}

export const hasAes = (folder) => folder.coders.some((cd) => cd.id === METHOD.aes);

export const fromHex = (hex) => {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(2 * i, 2), 16);
  return out;
};

// ------------------------------------------------------------------------------------------
// Sources of packed bytes
// ------------------------------------------------------------------------------------------

const CHUNK = 1 << 20;
/** Output asked of a decoder at a time, so one tiny input can't fill the memory. */
const PAUSE = 1 << 20;

/**
 * Packed stream from the reader the caller has open: it is skipped forward to `start` on first
 * use, then gives exactly `size` bytes. `count(n)` hears about every byte taken.
 */
export function packFromReader(reader, start, size, count) {
  let left = size;
  let placed = false;
  return {
    async next() {
      if (!placed) {
        if (reader.pos > start) throw failed(`internal: the reader is past the folder's data (${reader.pos} > ${start})`);
        await reader.skipTo(start);
        placed = true;
      }
      if (left <= 0) return null;
      const c = await reader.next(Math.min(left, CHUNK));
      left -= c.length;
      count(c.length);
      return c;
    },
    close() {},
  };
}

/** Packed stream held in memory. */
export function packFromBytes(bytes) {
  let done = false;
  return {
    async next() {
      if (done || !bytes.length) return null;
      done = true;
      return bytes;
    },
    close() {},
  };
}

/** Packed stream read with its own Range request, opened on first use. */
export function packFromSource(src, start, size, count, signal) {
  let reader = null;
  let left = size;
  return {
    async next() {
      if (left <= 0) return null;
      if (!reader) {
        const resp = await src.openRange(start, start + size - 1, signal);
        reader = new ByteReader(resp.body, start);
      }
      const c = await reader.next(Math.min(left, CHUNK));
      left -= c.length;
      count(c.length);
      if (left === 0) reader.cancel();
      return c;
    },
    close() {
      reader?.cancel();
    },
  };
}

// ------------------------------------------------------------------------------------------
// Decoders with one input
// ------------------------------------------------------------------------------------------

const expands = (size) => failed(`the data expands beyond the ${size} bytes declared for it (zip bomb or corrupt archive)`);

class CopyDecoder {
  constructor(size) {
    this.size = size;
    this.total = 0;
    this.pending = false;
  }

  push(chunk) {
    this.total += chunk.length;
    if (this.total > this.size) throw expands(this.size);
    return chunk.length ? [chunk] : [];
  }
}

class DeflateDecoder {
  constructor(size) {
    this.size = size;
    this.total = 0;
    this.out = [];
    this.inflater = new Inflate({ raw: true, chunkSize: 1 << 16 });
    this.inflater.onData = (c) => {
      this.total += c.length;
      if (this.total > this.size) throw expands(this.size);
      this.out.push(c);
    };
    this.inflater.onEnd = () => {};
    this.pending = false;
    this.done = false;
  }

  push(chunk, final) {
    if (!this.done && (chunk.length || final)) {
      this.inflater.push(chunk, final);
      if (this.inflater.err) throw failed(`the compressed data is corrupt (${this.inflater.msg || this.inflater.err})`);
      if (this.inflater.ended) this.done = true;
      if (final && !this.done) throw failed("the compressed data is corrupt (the Deflate stream ends early)");
    }
    const out = this.out;
    this.out = [];
    return out;
  }
}

class AesDecoder {
  constructor(key, iv) {
    this.d = createAesCbcDecryptor(key, iv);
    this.pending = false;
  }

  push(chunk, final) {
    const out = this.d.push(chunk, final);
    return out.length ? [out] : [];
  }
}

function makeDecoder(coder, size, keys) {
  const props = fromHex(coder.props);
  const opts = { unpackSize: size, pauseAfter: PAUSE };
  const id = SHORT_BRANCH[coder.id] || coder.id;
  switch (id) {
    case METHOD.copy:
      return new CopyDecoder(size);
    case METHOD.lzma:
      return createLzmaDecoder(props, opts);
    case METHOD.lzma2:
      return createLzma2Decoder(props, opts);
    case METHOD.ppmd:
      return createPpmdDecoder(props, opts);
    case METHOD.bzip2:
      return createBzip2Decoder(props, opts);
    case METHOD.deflate:
      return new DeflateDecoder(size);
    case METHOD.aes: {
      const k = keys.get(coder);
      if (!k) throw failed("internal: no AES key for an encrypted folder");
      return new AesDecoder(k.key, k.iv);
    }
    default:
      if (BRANCH_CODERS[id]) return BRANCH_CODERS[id](props, opts);
      throw failed(`compression method ${methodName(coder.id)} is not supported`);
  }
}

/** A coder with one input as a node: `next()` gives its output, null at its end. */
class CoderNode {
  constructor(decoder, input, size, cut) {
    this.dec = decoder;
    this.input = input;
    this.size = size;
    this.cut = cut; // AES: output past `size` is padding and is dropped
    this.total = 0;
    this.queue = [];
    this.inputEnded = false;
    this.finished = false;
  }

  take(outs) {
    for (let c of outs) {
      if (!c.length) continue;
      if (this.total + c.length > this.size) {
        if (!this.cut) throw expands(this.size);
        c = c.subarray(0, this.size - this.total);
        if (!c.length) continue;
      }
      this.total += c.length;
      this.queue.push(c);
    }
  }

  async next() {
    for (;;) {
      if (this.queue.length) return this.queue.shift();
      if (this.finished) return null;
      if (this.dec.pending) {
        this.take(this.dec.push(EMPTY, this.inputEnded));
      } else if (this.dec.done || this.inputEnded || (this.cut && this.total >= this.size)) {
        this.finished = true;
        if (this.total !== this.size) throw failed(`the compressed data is corrupt (it gives ${this.total} bytes, the header says ${this.size})`);
      } else {
        const c = await this.input.next();
        if (c === null) {
          this.inputEnded = true;
          this.take(this.dec.push(EMPTY, true));
        } else {
          this.take(this.dec.push(c, false));
        }
      }
    }
  }

  close() {
    this.input.close();
  }
}

/** BCJ2: four inputs (main, call, jump, range coder), one output. */
class Bcj2Node {
  constructor(inputs, size) {
    this.dec = createBcj2Decoder({ unpackSize: size });
    this.inputs = inputs;
    this.size = size;
    this.queue = [];
    this.finished = false;
  }

  async next() {
    for (;;) {
      if (this.queue.length) return this.queue.shift();
      if (this.finished) return null;
      for (const c of this.dec.run()) if (c.length) this.queue.push(c);
      if (this.queue.length) continue;
      if (this.dec.done) {
        this.finished = true;
        if (this.dec.total !== this.size) throw failed("the compressed data is corrupt (the BCJ2 output is short)");
        continue;
      }
      const i = this.dec.need;
      if (i < 0) throw failed("the compressed data is corrupt (the BCJ2 decoder stalled)");
      const c = await this.inputs[i].next();
      if (c === null) this.dec.end(i);
      else this.dec.feed(i, c);
    }
  }

  close() {
    for (const s of this.inputs) s.close();
  }
}

// ------------------------------------------------------------------------------------------
// The folder
// ------------------------------------------------------------------------------------------

/**
 * The folder's data as a reader. `packs[j]` is the source of the folder's packed stream j
 * (packFromReader / packFromBytes / packFromSource); `keys` maps each AES coder to its
 * `{key, iv}`.
 */
export function openFolder(folder, packs, keys = new Map()) {
  const owner = new Map(); // in-stream index -> coder whose output feeds it
  for (const [inIndex, coder] of folder.bonds) owner.set(inIndex, coder);
  const packOf = new Map(folder.packed.map((inIndex, j) => [inIndex, j]));
  const build = (ci, depth) => {
    if (depth > folder.coders.length) throw failed("the coders of a 7z folder form a loop (corrupt or hostile archive)");
    const coder = folder.coders[ci];
    const inputs = [];
    for (let k = 0; k < coder.numIn; k++) {
      const s = folder.firstIn[ci] + k;
      if (owner.has(s)) inputs.push(build(owner.get(s), depth + 1));
      else if (packOf.has(s)) inputs.push(packs[packOf.get(s)]);
      else throw failed("the 7z folder has a coder input nothing feeds (corrupt archive)");
    }
    const size = folder.unpackSizes[ci];
    if (coder.id === METHOD.bcj2) return new Bcj2Node(inputs, size);
    return new CoderNode(makeDecoder(coder, size, keys), inputs[0], size, coder.id === METHOD.aes);
  };
  return new FolderReader(build(folder.main, 0), folder.size);
}

/** The main output, read forward: `read(max)`, `skip(n)`, `finish()`. `pos` is where it stands. */
export class FolderReader {
  constructor(node, size) {
    this.node = node;
    this.size = size;
    this.pos = 0;
    this.rest = null;
  }

  /** Up to `max` bytes of output (at least one), or null at the end. */
  async read(max) {
    let c = this.rest;
    this.rest = null;
    if (!c) c = await this.node.next();
    if (c === null) return null;
    if (c.length > max) {
      this.rest = c.subarray(max);
      c = c.subarray(0, max);
    }
    this.pos += c.length;
    return c;
  }

  async skip(n) {
    while (n > 0) {
      const c = await this.read(n);
      if (c === null) throw failed("the compressed data is corrupt (the folder ends before a file in it)");
      n -= c.length;
    }
  }

  /** At the folder's end: the decoders must agree that nothing follows. */
  async finish() {
    if (this.rest?.length || (await this.node.next()) !== null) throw failed(`the data expands beyond the ${this.size} bytes declared for it (zip bomb or corrupt archive)`);
  }

  close() {
    this.node.close();
  }
}
