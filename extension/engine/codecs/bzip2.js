// BZip2 decoder (7z method 040202, and .bz2 files): written from the format as bzip2 1.0.x
// defines it. A stream is "BZh" plus a level digit, then blocks, each one Huffman-coded
// move-to-front values of a Burrows-Wheeler transformed, run-length coded piece of up to
// level x 100000 bytes; an end marker with the CRC of all blocks closes it. Several streams one
// after another (pbzip2, lbzip2) are read as one.
//
// Interface, as in lzma.js:
//
//   const d = createBzip2Decoder(props, { unpackSize });  // props: none
//   d.push(chunk, final) -> Uint8Array[]
//
// Blocks do not end on byte boundaries and their compressed size is not stored, so the decoder
// keeps the input of the current block and parses it again once more has arrived (at doubling
// sizes, so a block is parsed at most a few times). One block's output is produced in pieces, so
// `pauseAfter` works inside a block too. Old "randomised" blocks (bzip2 0.9.0) are refused.

import { failed } from "../errors.js";

const corrupt = (why) => failed(`the compressed data is corrupt (${why})`);
const expands = (size) => failed(`the data expands beyond the ${size} bytes declared for it (zip bomb or corrupt archive)`);

const NEED = { need: true }; // thrown when the input runs out in the middle of a block
const MAX_GROUPS = 6;
const MAX_CODE_LEN = 20;
const FAST_BITS = 10;
const MAX_BLOCK_INPUT = 4 << 20; // a real block never needs this much compressed input
const OUT_CHUNK = 1 << 16;

// bzip2's CRC-32: the same polynomial as zip's, but most significant bit first
const CRC = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n << 24;
  for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
  CRC[n] = c;
}

/** Big-endian bit reader over a byte array; running out throws NEED, or corrupt when final. */
class BitReader {
  constructor(buf, len, pos, final) {
    this.buf = buf;
    this.len = len;
    this.pos = pos; // next byte to load
    this.bb = 0;
    this.bc = 0;
    this.final = final;
    this.over = 0; // zero bytes loaded past the end (allowed only if never consumed)
  }

  fill() {
    while (this.bc <= 24) {
      let b = 0;
      if (this.pos < this.len) b = this.buf[this.pos];
      else if (!this.final) throw NEED;
      else this.over++;
      this.pos++;
      this.bb = (this.bb << 8) | b;
      this.bc += 8;
    }
  }

  bits(n) {
    if (this.bc < n) this.fill();
    this.bc -= n;
    const v = (this.bb >>> this.bc) & ((1 << n) - 1);
    if (this.over * 8 > this.bc) throw corrupt("the data ends early");
    return v;
  }
}

/** Canonical Huffman code for one group: a fast table for short codes, a slow walk for long ones. */
function buildTable(lens, alphaSize) {
  const count = new Int32Array(MAX_CODE_LEN + 2);
  for (let i = 0; i < alphaSize; i++) count[lens[i]]++;
  const firstCode = new Int32Array(MAX_CODE_LEN + 2);
  const firstIndex = new Int32Array(MAX_CODE_LEN + 2);
  const perm = new Uint16Array(alphaSize);
  let code = 0;
  let index = 0;
  for (let len = 1; len <= MAX_CODE_LEN; len++) {
    firstCode[len] = code;
    firstIndex[len] = index;
    code = (code + count[len]) << 1;
    index += count[len];
  }
  const next = new Int32Array(MAX_CODE_LEN + 2);
  for (let len = 1; len <= MAX_CODE_LEN; len++) next[len] = firstIndex[len];
  for (let i = 0; i < alphaSize; i++) perm[next[lens[i]]++] = i;
  const fast = new Uint32Array(1 << FAST_BITS); // (symbol << 5) | length, 0 = not here
  for (let len = 1; len <= FAST_BITS; len++) {
    for (let k = 0; k < count[len]; k++) {
      const c = firstCode[len] + k;
      const sym = perm[firstIndex[len] + k];
      if (c >= 1 << len) continue; // over-subscribed code: leave it to the slow path to reject
      const shift = FAST_BITS - len;
      for (let j = c << shift, end = (c + 1) << shift; j < end; j++) fast[j] = (sym << 5) | len;
    }
  }
  return { fast, count, firstCode, firstIndex, perm };
}

/** Decodes one block's header and symbols from `br` into `tt`; returns { nblock, origPtr, crc }. */
function readBlock(br, tt, blockMax) {
  const crc = br.bits(16) * 65536 + br.bits(16);
  if (br.bits(1)) throw failed("unsupported BZip2 data (randomised blocks from bzip2 0.9.0 or older)");
  const origPtr = br.bits(24);

  // symbols in use
  const seq = new Uint8Array(256);
  let nInUse = 0;
  const used16 = br.bits(16);
  for (let i = 0; i < 16; i++) {
    if (used16 & (0x8000 >>> i)) {
      const b = br.bits(16);
      for (let j = 0; j < 16; j++) if (b & (0x8000 >>> j)) seq[nInUse++] = i * 16 + j;
    }
  }
  if (nInUse === 0) throw corrupt("BZip2 block uses no symbols");
  const alphaSize = nInUse + 2;

  const nGroups = br.bits(3);
  if (nGroups < 2 || nGroups > MAX_GROUPS) throw corrupt("bad BZip2 table count");
  const nSelectors = br.bits(15);
  if (nSelectors < 1) throw corrupt("bad BZip2 selector count");
  const selectors = new Uint8Array(nSelectors);
  const order = [0, 1, 2, 3, 4, 5];
  for (let i = 0; i < nSelectors; i++) {
    let j = 0;
    while (br.bits(1)) if (++j >= nGroups) throw corrupt("bad BZip2 selector");
    const v = order[j];
    for (; j > 0; j--) order[j] = order[j - 1];
    order[0] = v;
    selectors[i] = v;
  }

  const tables = [];
  const lens = new Uint8Array(alphaSize);
  for (let t = 0; t < nGroups; t++) {
    let cur = br.bits(5);
    for (let i = 0; i < alphaSize; i++) {
      for (;;) {
        if (cur < 1 || cur > MAX_CODE_LEN) throw corrupt("bad BZip2 code length");
        if (!br.bits(1)) break;
        cur += br.bits(1) ? -1 : 1;
      }
      lens[i] = cur;
    }
    tables.push(buildTable(lens, alphaSize));
  }

  // Huffman symbols -> run lengths (RUNA/RUNB) and move-to-front indexes
  const mtf = new Uint8Array(256);
  for (let i = 0; i < 256; i++) mtf[i] = i;
  const counts = new Int32Array(256);
  const eob = nInUse + 1;
  let nblock = 0;
  let run = 0;
  let runBit = 1;
  let group = 0;
  let left = 0;
  let table = null;
  let fast = null;
  // the bit reader's state in locals for the hot loop
  let bb = br.bb;
  let bc = br.bc;
  for (;;) {
    if (left === 0) {
      if (group >= nSelectors) throw corrupt("BZip2 block runs past its selectors");
      table = tables[selectors[group++]];
      fast = table.fast;
      left = 50;
    }
    left--;
    if (bc < MAX_CODE_LEN) {
      br.bb = bb;
      br.bc = bc;
      br.fill();
      bb = br.bb;
      bc = br.bc;
    }
    const e = fast[(bb >>> (bc - FAST_BITS)) & ((1 << FAST_BITS) - 1)];
    let sym;
    if (e !== 0) {
      bc -= e & 31;
      sym = e >>> 5;
    } else {
      // longer code: walk the lengths
      let len = FAST_BITS;
      let code = (bb >>> (bc - len)) & ((1 << len) - 1);
      for (;;) {
        len++;
        if (len > MAX_CODE_LEN) throw corrupt("bad BZip2 Huffman code");
        code = (bb >>> (bc - len)) & ((1 << len) - 1);
        const k = code - table.firstCode[len];
        if (k >= 0 && k < table.count[len]) {
          sym = table.perm[table.firstIndex[len] + k];
          break;
        }
      }
      bc -= len;
    }
    if (br.over * 8 > bc) throw corrupt("the data ends early");

    if (sym <= 1) {
      // RUNA = 1, RUNB = 2 times the current power of two
      run += (sym + 1) * runBit;
      runBit *= 2;
      if (run > blockMax) throw corrupt("BZip2 run is longer than the block");
      continue;
    }
    if (run > 0) {
      const b = seq[mtf[0]];
      if (nblock + run > blockMax) throw corrupt("BZip2 block is longer than its level allows");
      counts[b] += run;
      tt.fill(b, nblock, nblock + run);
      nblock += run;
      run = 0;
      runBit = 1;
    }
    if (sym === eob) break;
    // move-to-front
    let idx = sym - 1;
    const v = mtf[idx];
    if (idx > 16) mtf.copyWithin(1, 0, idx);
    else for (; idx > 0; idx--) mtf[idx] = mtf[idx - 1];
    mtf[0] = v;
    if (nblock >= blockMax) throw corrupt("BZip2 block is longer than its level allows");
    const b = seq[v];
    counts[b]++;
    tt[nblock++] = b;
  }
  br.bb = bb;
  br.bc = bc;
  if (origPtr >= nblock) throw corrupt("bad BZip2 start pointer");

  // inverse Burrows-Wheeler: link every position to the next one in the high bits of tt
  const cf = new Int32Array(256);
  for (let i = 0, sum = 0; i < 256; i++) {
    cf[i] = sum;
    sum += counts[i];
  }
  for (let i = 0; i < nblock; i++) {
    const b = tt[i] & 0xff;
    tt[cf[b]++] |= i << 8;
  }
  return { nblock, origPtr, crc };
}

export class Bzip2Decoder {
  constructor(props, { unpackSize, pauseAfter = Infinity } = {}) {
    this.size = unpackSize === undefined || unpackSize === null ? Infinity : Number(unpackSize);
    this.pauseAfter = pauseAfter;
    this.buf = new Uint8Array(1 << 16);
    this.len = 0; // bytes held in buf
    this.start = 0; // byte where the next unread bit is
    this.bit = 0; // bits of buf[start] already read
    this.nextTry = 0; // parse again once this many bytes are held
    this.step = 0; // 0 stream header, 1 block or end marker, 2 block output
    this.level = 0;
    this.tt = null;
    this.scratch = new Uint8Array(OUT_CHUNK); // reused; what goes out is copied
    this.total = 0;
    this.streamCrc = 0;
    this.streams = 0;
    this.done = false;
    this.pending = false;
    // output state of the current block
    this.tPos = 0;
    this.left = 0;
    this.last = -1;
    this.runLen = 0;
    this.repeat = 0;
    this.blockCrc = 0;
    this.wantCrc = 0;
  }

  append(chunk) {
    // drop what has been read, then grow if needed
    if (this.start > 0) {
      this.buf.copyWithin(0, this.start, this.len);
      this.len -= this.start;
      this.nextTry = Math.max(0, this.nextTry - this.start);
      this.start = 0;
    }
    if (this.len + chunk.length > this.buf.length) {
      const grown = new Uint8Array(Math.max(this.len + chunk.length, this.buf.length * 2));
      grown.set(this.buf.subarray(0, this.len));
      this.buf = grown;
    }
    this.buf.set(chunk, this.len);
    this.len += chunk.length;
  }

  reader(final) {
    const br = new BitReader(this.buf, this.len, this.start, final);
    if (this.bit) br.bits(this.bit);
    return br;
  }

  /** Remembers where `br` stopped. */
  commit(br) {
    const consumed = br.pos * 8 - br.bc;
    this.start = consumed >>> 3;
    this.bit = consumed & 7;
  }

  push(chunk, final) {
    this.pending = false;
    if (chunk.length) this.append(chunk);
    const outs = [];
    if (this.done) return outs;
    const stopAt = this.total + this.pauseAfter;
    for (;;) {
      if (this.step === 2) {
        this.emit(outs, stopAt);
        if (this.left > 0 || this.repeat > 0) {
          this.pending = true;
          return outs;
        }
        if (~this.blockCrc >>> 0 !== this.wantCrc) throw corrupt("BZip2 block CRC mismatch");
        this.streamCrc = (((this.streamCrc << 1) | (this.streamCrc >>> 31)) ^ this.wantCrc) >>> 0;
        this.step = 1;
        continue;
      }
      if (this.step === 0) {
        const avail = this.len - this.start;
        if (avail === 0 && this.streams > 0 && final) {
          this.finish();
          return outs;
        }
        if (avail < 4) {
          if (final) throw corrupt(this.streams ? "unexpected data after the BZip2 stream" : "the data ends early");
          return outs;
        }
        const b = this.buf;
        const s = this.start;
        if (b[s] !== 0x42 || b[s + 1] !== 0x5a || b[s + 2] !== 0x68 || b[s + 3] < 0x31 || b[s + 3] > 0x39) {
          throw corrupt(this.streams ? "unexpected data after the BZip2 stream" : "not a BZip2 stream");
        }
        const level = b[s + 3] - 0x30;
        if (!this.tt || this.level < level) this.tt = new Uint32Array(level * 100000);
        this.level = level;
        this.start += 4;
        this.bit = 0;
        this.streamCrc = 0;
        this.streams++;
        this.step = 1;
        continue;
      }
      // step 1: a block or the end marker
      const avail = this.len - this.start;
      if (!final && avail < this.nextTry) return outs;
      const br = this.reader(final);
      try {
        const m1 = br.bits(24);
        const m2 = br.bits(24);
        if (m1 === 0x314159 && m2 === 0x265359) {
          const r = readBlock(br, this.tt, this.level * 100000);
          this.commit(br);
          this.nextTry = 0;
          this.tPos = this.tt[r.origPtr] >>> 8;
          this.left = r.nblock;
          this.last = -1;
          this.runLen = 0;
          this.repeat = 0;
          this.blockCrc = -1;
          this.wantCrc = r.crc >>> 0;
          this.step = 2;
        } else if (m1 === 0x177245 && m2 === 0x385090) {
          const crc = (br.bits(16) * 65536 + br.bits(16)) >>> 0;
          if (crc !== this.streamCrc) throw corrupt("BZip2 stream CRC mismatch");
          // the next stream starts on a byte boundary
          this.commit(br);
          if (this.bit) {
            this.start++;
            this.bit = 0;
          }
          this.nextTry = 0;
          this.step = 0;
        } else {
          throw corrupt("bad BZip2 block header");
        }
      } catch (e) {
        if (e !== NEED) throw e;
        if (avail > MAX_BLOCK_INPUT) throw corrupt("BZip2 block too large");
        this.nextTry = Math.max(avail * 2, avail + (1 << 16));
        return outs;
      }
    }
  }

  finish() {
    if (this.size !== Infinity && this.total !== this.size) throw corrupt("the stream ends before its declared size");
    this.done = true;
  }

  /** Inverse BWT walk plus run-length decoding, until the block or the budget runs out. */
  emit(outs, stopAt) {
    const tt = this.tt;
    let tPos = this.tPos;
    let left = this.left;
    let last = this.last;
    let runLen = this.runLen;
    let repeat = this.repeat;
    let crc = this.blockCrc;
    const hard = this.size - this.total;
    const room = Math.min(stopAt - this.total, hard);
    const out = this.scratch;
    let o = 0;
    let produced = 0;
    for (;;) {
      if (repeat > 0) {
        if (produced >= hard) throw expands(this.size);
        if (produced >= room) break;
        out[o++] = last;
        crc = (crc << 8) ^ CRC[((crc >>> 24) ^ last) & 0xff];
        produced++;
        repeat--;
      } else {
        if (left === 0) break;
        // at the size limit keep reading: a trailing run count of 0 produces nothing
        if (produced >= room && produced < hard) break;
        tPos = tt[tPos];
        const b = tPos & 0xff;
        tPos >>>= 8;
        left--;
        if (runLen === 4) {
          repeat = b;
          runLen = 0;
          continue;
        }
        if (b === last) runLen++;
        else {
          last = b;
          runLen = 1;
        }
        if (produced >= hard) throw expands(this.size);
        out[o++] = b;
        crc = (crc << 8) ^ CRC[(crc >>> 24) ^ b];
        produced++;
      }
      if (o === out.length) {
        outs.push(out.slice());
        o = 0;
      }
    }
    if (o) outs.push(out.slice(0, o));
    this.total += produced;
    this.tPos = tPos;
    this.left = left;
    this.last = last;
    this.runLen = runLen;
    this.repeat = repeat;
    this.blockCrc = crc;
  }
}

export const createBzip2Decoder = (props, options) => new Bzip2Decoder(props, options);
