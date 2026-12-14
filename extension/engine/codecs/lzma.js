// Raw LZMA and LZMA2 decoders, the two main 7z methods (coder ids 030101 and 21). Ported from the
// LZMA SDK's C/LzmaDec.c and C/Lzma2Dec.c (public domain, Igor Pavlov), rewritten around typed
// arrays and one tight loop with the range coder state in local variables (V8 keeps those in
// registers, which is what makes it fast).
//
// Interface, the same for every codec in this folder:
//
//   const d = createLzmaDecoder(props, { unpackSize });   // props: the 7z coder properties
//   d.push(chunk, final) -> Uint8Array[]                   // output produced by this call
//
// `chunk` is the next piece of compressed input (may be empty) and `final` says no more input
// follows. The returned arrays are copies the caller may keep. More than `unpackSize` bytes of
// output throws failed("... expands beyond ..."); corrupt or truncated input throws
// failed("the compressed data is corrupt (...)"). Leave `unpackSize` out when it is unknown.
//
// A few compressed bytes can stand for gigabytes, so one push can produce a lot. With the option
// `pauseAfter` (bytes) a push stops once it has produced about that much and sets `d.pending`;
// call `d.push(EMPTY, final)` again until `pending` is false. `codecStream(d)` does that for you
// and wraps any decoder from this folder as a TransformStream.
//
// The dictionary window is never larger than the output can be (min of the dictionary size and
// `unpackSize`) and grows as data arrives, so a header asking for 4 GiB costs nothing up front.

import { failed } from "../errors.js";

export const EMPTY = new Uint8Array(0);

const corrupt = (why) => failed(`the compressed data is corrupt (${why})`);
const expands = (size) => failed(`the data expands beyond the ${size} bytes declared for it (zip bomb or corrupt archive)`);

// Probability array layout (same model as LzmaDec.c, in a simpler order).
const IS_MATCH = 0; // 12 states x 16 pos states
const IS_REP = 192;
const IS_REP_G0 = 204;
const IS_REP_G1 = 216;
const IS_REP_G2 = 228;
const IS_REP0_LONG = 240; // 12 x 16
const POS_SLOT = 432; // 4 x 64
const SPEC_POS = 688; // 115 (index 0 unused)
const ALIGN = 803; // 16
const LEN_CODER = 819; // choice, choice2, low 16x8, mid 16x8, high 256 = 514
const REP_LEN_CODER = 1333;
const LITERAL = 1847; // 0x300 << (lc + lp)
const PROBS_MAX = LITERAL + (0x300 << 4);

// The range coder works in int32: unsigned compares flip the sign bit first, so no value ever
// leaves V8's small-integer range.
const TOP_MASK = -16777216; // 0xff000000
const SIGN = -2147483648; // 0x80000000
const MARGIN = 32; // one symbol never needs more than 20 input bytes (LZMA_REQUIRED_INPUT_MAX)
const START_WINDOW = 1 << 18;
const DIC_MIN = 1 << 12;
const END_DIST = -1; // 0xffffffff as int32

/** The LZMA state shared by both formats: probabilities, range coder, window. */
class LzmaCore {
  constructor(dictSize, unpackSize) {
    this.dictSize = dictSize;
    // The window never needs to hold more than the whole output.
    this.winMax = Math.max(DIC_MIN, Math.min(dictSize, unpackSize));
    this.win = this.alloc(Math.min(this.winMax, START_WINDOW));
    this.pos = 0;
    this.flushed = 0;
    this.wrapped = false;
    this.out = []; // output chunks of the current push
    this.total = 0; // bytes produced in all
    this.pp = 0; // bytes since the last dictionary reset, mod 2^32 (position bits come from it)
    this.probs = new Uint16Array(PROBS_MAX);
    this.lc = 0;
    this.lp = 0;
    this.pb = 0;
    this.range = 0;
    this.code = 0;
    this.ended = false; // saw an end marker
    this.overMsg = null; // what to throw when a symbol crosses the hard output limit
    this.resetState();
  }

  alloc(n) {
    try {
      return new Uint8Array(n);
    } catch {
      throw failed(`not enough memory for an LZMA dictionary of ${n} bytes`);
    }
  }

  setProps(lc, lp, pb) {
    if (lc > 8 || lp > 4 || pb > 4) throw corrupt("bad LZMA properties");
    if (lc + lp > 4) throw failed("unsupported LZMA properties (lc + lp is above 4)");
    this.lc = lc;
    this.lp = lp;
    this.pb = pb;
  }

  resetState() {
    this.probs.fill(1024);
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
  }

  resetDict() {
    this.flush();
    this.pos = 0;
    this.flushed = 0;
    this.wrapped = false;
    this.pp = 0;
  }

  /** Starts the range coder on the 5 bytes at `input[i]`. */
  initRange(input, i) {
    if (input[i] !== 0) throw corrupt("bad range coder start");
    this.range = -1;
    this.code = (input[i + 1] << 24) | (input[i + 2] << 16) | (input[i + 3] << 8) | input[i + 4];
    if (this.code === this.range) throw corrupt("bad range coder start");
  }

  /** Copies what the window holds past `flushed` into the output list. */
  flush() {
    if (this.pos > this.flushed) this.out.push(this.win.slice(this.flushed, this.pos));
    this.flushed = this.pos;
  }

  /** The window is full at `this.pos`: grow it, or flush it and start over at 0. */
  wrap() {
    const win = this.win;
    if (!this.wrapped && win.length < this.winMax) {
      const grown = this.alloc(Math.min(this.winMax, win.length * 2));
      grown.set(win);
      this.win = grown;
      return this.pos;
    }
    if (this.pos > this.flushed) this.out.push(win.slice(this.flushed, this.pos));
    this.flushed = 0;
    this.wrapped = true;
    return 0;
  }

  /** Puts stored bytes into the window (LZMA2 uncompressed chunks). */
  copyIn(src, start, end) {
    while (start < end) {
      const win = this.win;
      const n = Math.min(end - start, win.length - this.pos);
      win.set(src.subarray(start, start + n), this.pos);
      this.pos += n;
      start += n;
      this.total += n;
      this.pp = (this.pp + n) | 0;
      if (this.pos === win.length) this.pos = this.wrap();
    }
  }

  /**
   * Decodes symbols from `inp` at `ip` until the output reaches `outStop` or the input position
   * passes `inLimit`. A symbol that would take the output past `outHard` throws `overMsg`. Reads
   * past the end of `inp` give zeros (undefined | 0); the caller checks the position afterwards.
   * Returns the new input position.
   */
  run(inp, ip, inLimit, outStop, outHard) {
    const probs = this.probs;
    let win = this.win;
    let winLen = win.length;
    let pos = this.pos;
    let range = this.range;
    let code = this.code;
    let state = this.state;
    let rep0 = this.rep0;
    let rep1 = this.rep1;
    let rep2 = this.rep2;
    let rep3 = this.rep3;
    let pp = this.pp;
    // Output is counted from 0 in a small integer; one run stops before 2^30 bytes.
    const base0 = this.total;
    const stopRel = Math.min(outStop - base0, 1 << 30);
    const hardRel = Math.min(outHard - base0, (1 << 30) + 1024);
    let out = 0;
    const lc = this.lc;
    const lcShift = 8 - lc;
    const lpMask = (1 << this.lp) - 1;
    const pbMask = (1 << this.pb) - 1;
    let p = 0;
    let bound = 0;
    let sym = 0;
    let i = 0;
    let len = 0;
    let base = 0;

    while (out < stopRel && ip <= inLimit) {
      const posState = pp & pbMask;

      // is match?
      i = IS_MATCH + (state << 4) + posState;
      p = probs[i];
      if ((range & TOP_MASK) === 0) {
        range <<= 8;
        code = (code << 8) | inp[ip++];
      }
      bound = Math.imul(range >>> 11, p);
      if ((code ^ SIGN) < (bound ^ SIGN)) {
        range = bound;
        probs[i] = p + ((2048 - p) >>> 5);

        // literal
        if (out >= hardRel) throw this.overMsg;
        const prev = pos > 0 ? win[pos - 1] : this.wrapped ? win[winLen - 1] : 0;
        base = LITERAL + 0x300 * (((pp & lpMask) << lc) + (prev >>> lcShift));
        sym = 1;
        if (state >= 7) {
          let src = pos - (rep0 >>> 0) - 1;
          if (src < 0) src += winLen;
          let matchByte = win[src];
          do {
            const matchBit = (matchByte >>> 7) & 1;
            matchByte <<= 1;
            i = base + ((1 + matchBit) << 8) + sym;
            p = probs[i];
            if ((range & TOP_MASK) === 0) {
              range <<= 8;
              code = (code << 8) | inp[ip++];
            }
            bound = Math.imul(range >>> 11, p);
            if ((code ^ SIGN) < (bound ^ SIGN)) {
              range = bound;
              probs[i] = p + ((2048 - p) >>> 5);
              sym <<= 1;
              if (matchBit !== 0) break;
            } else {
              range = (range - bound) | 0;
              code = (code - bound) | 0;
              probs[i] = p - (p >>> 5);
              sym = (sym << 1) | 1;
              if (matchBit === 0) break;
            }
          } while (sym < 0x100);
        }
        while (sym < 0x100) {
          i = base + sym;
          p = probs[i];
          if ((range & TOP_MASK) === 0) {
            range <<= 8;
            code = (code << 8) | inp[ip++];
          }
          bound = Math.imul(range >>> 11, p);
          if ((code ^ SIGN) < (bound ^ SIGN)) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            sym <<= 1;
          } else {
            range = (range - bound) | 0;
            code = (code - bound) | 0;
            probs[i] = p - (p >>> 5);
            sym = (sym << 1) | 1;
          }
        }
        win[pos++] = sym;
        if (pos === winLen) {
          this.pos = pos;
          pos = this.wrap();
          win = this.win;
          winLen = win.length;
        }
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        out++;
        pp = (pp + 1) | 0;
        continue;
      }
      range = (range - bound) | 0;
      code = (code - bound) | 0;
      probs[i] = p - (p >>> 5);

      // is rep?
      i = IS_REP + state;
      p = probs[i];
      if ((range & TOP_MASK) === 0) {
        range <<= 8;
        code = (code << 8) | inp[ip++];
      }
      bound = Math.imul(range >>> 11, p);
      if ((code ^ SIGN) < (bound ^ SIGN)) {
        range = bound;
        probs[i] = p + ((2048 - p) >>> 5);
        // a new match
        rep3 = rep2;
        rep2 = rep1;
        rep1 = rep0;
        base = LEN_CODER;
        state = state < 7 ? 7 : 10;
      } else {
        range = (range - bound) | 0;
        code = (code - bound) | 0;
        probs[i] = p - (p >>> 5);
        if (pos === 0 && !this.wrapped) throw corrupt("a repeat before any data");

        i = IS_REP_G0 + state;
        p = probs[i];
        if ((range & TOP_MASK) === 0) {
          range <<= 8;
          code = (code << 8) | inp[ip++];
        }
        bound = Math.imul(range >>> 11, p);
        if ((code ^ SIGN) < (bound ^ SIGN)) {
          range = bound;
          probs[i] = p + ((2048 - p) >>> 5);
          i = IS_REP0_LONG + (state << 4) + posState;
          p = probs[i];
          if ((range & TOP_MASK) === 0) {
            range <<= 8;
            code = (code << 8) | inp[ip++];
          }
          bound = Math.imul(range >>> 11, p);
          if ((code ^ SIGN) < (bound ^ SIGN)) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            // short rep: one byte from rep0
            if (out >= hardRel) throw this.overMsg;
            let src = pos - (rep0 >>> 0) - 1;
            if (src < 0) src += winLen;
            win[pos++] = win[src];
            if (pos === winLen) {
              this.pos = pos;
              pos = this.wrap();
              win = this.win;
              winLen = win.length;
            }
            state = state < 7 ? 9 : 11;
            out++;
            pp = (pp + 1) | 0;
            continue;
          }
          range = (range - bound) | 0;
          code = (code - bound) | 0;
          probs[i] = p - (p >>> 5);
        } else {
          range = (range - bound) | 0;
          code = (code - bound) | 0;
          probs[i] = p - (p >>> 5);
          let dist;
          i = IS_REP_G1 + state;
          p = probs[i];
          if ((range & TOP_MASK) === 0) {
            range <<= 8;
            code = (code << 8) | inp[ip++];
          }
          bound = Math.imul(range >>> 11, p);
          if ((code ^ SIGN) < (bound ^ SIGN)) {
            range = bound;
            probs[i] = p + ((2048 - p) >>> 5);
            dist = rep1;
          } else {
            range = (range - bound) | 0;
            code = (code - bound) | 0;
            probs[i] = p - (p >>> 5);
            i = IS_REP_G2 + state;
            p = probs[i];
            if ((range & TOP_MASK) === 0) {
              range <<= 8;
              code = (code << 8) | inp[ip++];
            }
            bound = Math.imul(range >>> 11, p);
            if ((code ^ SIGN) < (bound ^ SIGN)) {
              range = bound;
              probs[i] = p + ((2048 - p) >>> 5);
              dist = rep2;
            } else {
              range = (range - bound) | 0;
              code = (code - bound) | 0;
              probs[i] = p - (p >>> 5);
              dist = rep3;
              rep3 = rep2;
            }
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = dist;
        }
        base = REP_LEN_CODER;
        state = state < 7 ? 8 : 11;
      }

      // length: choice bits, then a 3-bit low or mid tree or the 8-bit high tree
      p = probs[base];
      if ((range & TOP_MASK) === 0) {
        range <<= 8;
        code = (code << 8) | inp[ip++];
      }
      bound = Math.imul(range >>> 11, p);
      let lim;
      if ((code ^ SIGN) < (bound ^ SIGN)) {
        range = bound;
        probs[base] = p + ((2048 - p) >>> 5);
        i = base + 2 + (posState << 3);
        lim = 8;
        len = 0;
      } else {
        range = (range - bound) | 0;
        code = (code - bound) | 0;
        probs[base] = p - (p >>> 5);
        p = probs[base + 1];
        if ((range & TOP_MASK) === 0) {
          range <<= 8;
          code = (code << 8) | inp[ip++];
        }
        bound = Math.imul(range >>> 11, p);
        if ((code ^ SIGN) < (bound ^ SIGN)) {
          range = bound;
          probs[base + 1] = p + ((2048 - p) >>> 5);
          i = base + 130 + (posState << 3);
          lim = 8;
          len = 8;
        } else {
          range = (range - bound) | 0;
          code = (code - bound) | 0;
          probs[base + 1] = p - (p >>> 5);
          i = base + 258;
          lim = 256;
          len = 16;
        }
      }
      sym = 1;
      do {
        p = probs[i + sym];
        if ((range & TOP_MASK) === 0) {
          range <<= 8;
          code = (code << 8) | inp[ip++];
        }
        bound = Math.imul(range >>> 11, p);
        if ((code ^ SIGN) < (bound ^ SIGN)) {
          range = bound;
          probs[i + sym] = p + ((2048 - p) >>> 5);
          sym <<= 1;
        } else {
          range = (range - bound) | 0;
          code = (code - bound) | 0;
          probs[i + sym] = p - (p >>> 5);
          sym = (sym << 1) | 1;
        }
      } while (sym < lim);
      len += sym - lim;

      if (base === LEN_CODER) {
        // distance of a new match: a 6-bit slot, then reverse-coded or direct bits
        i = POS_SLOT + ((len < 3 ? len : 3) << 6);
        sym = 1;
        do {
          p = probs[i + sym];
          if ((range & TOP_MASK) === 0) {
            range <<= 8;
            code = (code << 8) | inp[ip++];
          }
          bound = Math.imul(range >>> 11, p);
          if ((code ^ SIGN) < (bound ^ SIGN)) {
            range = bound;
            probs[i + sym] = p + ((2048 - p) >>> 5);
            sym <<= 1;
          } else {
            range = (range - bound) | 0;
            code = (code - bound) | 0;
            probs[i + sym] = p - (p >>> 5);
            sym = (sym << 1) | 1;
          }
        } while (sym < 64);
        const slot = sym - 64;
        if (slot < 4) {
          rep0 = slot;
        } else {
          const nd = (slot >>> 1) - 1;
          let dist = (2 | (slot & 1)) << nd;
          let nbits;
          if (slot < 14) {
            i = SPEC_POS + dist - slot;
            nbits = nd;
          } else {
            let direct = 0;
            for (let k = nd - 4; k > 0; k--) {
              if ((range & TOP_MASK) === 0) {
                range <<= 8;
                code = (code << 8) | inp[ip++];
              }
              range >>>= 1;
              if ((code ^ SIGN) >= (range ^ SIGN)) {
                code = (code - range) | 0;
                direct = (direct << 1) | 1;
              } else {
                direct <<= 1;
              }
            }
            dist |= direct << 4;
            i = ALIGN;
            nbits = 4;
          }
          let m = 1;
          for (let k = 0; k < nbits; k++) {
            p = probs[i + m];
            if ((range & TOP_MASK) === 0) {
              range <<= 8;
              code = (code << 8) | inp[ip++];
            }
            bound = Math.imul(range >>> 11, p);
            if ((code ^ SIGN) < (bound ^ SIGN)) {
              range = bound;
              probs[i + m] = p + ((2048 - p) >>> 5);
              m <<= 1;
            } else {
              range = (range - bound) | 0;
              code = (code - bound) | 0;
              probs[i + m] = p - (p >>> 5);
              m = (m << 1) | 1;
              dist |= 1 << k;
            }
          }
          rep0 = dist;
          if (rep0 === END_DIST) {
            this.ended = true;
            break;
          }
        }
      }

      // copy len + 2 bytes from rep0 + 1 back
      len += 2;
      const back = rep0 >>> 0;
      if (back >= (this.wrapped ? winLen : pos)) throw corrupt("a match reaches back before the start of the data");
      if (len > hardRel - out) throw this.overMsg;
      out += len;
      pp = (pp + len) | 0;
      let src = pos - back - 1;
      if (src < 0) src += winLen;
      if (pos + len < winLen && src + len <= winLen) {
        if (rep0 === 0) {
          win.fill(win[src], pos, pos + len);
          pos += len;
        } else if (len > 16 && back >= len) {
          win.copyWithin(pos, src, src + len);
          pos += len;
        } else {
          const end = pos + len;
          while (pos < end) win[pos++] = win[src++];
        }
      } else {
        do {
          win[pos++] = win[src++];
          if (src === winLen) src = 0;
          if (pos === winLen) {
            this.pos = pos;
            pos = this.wrap();
            win = this.win;
            winLen = win.length;
          }
        } while (--len > 0);
      }
    }

    // the decoder normalizes after the last symbol, so a finished stream has code 0
    if ((range & TOP_MASK) === 0) {
      range <<= 8;
      code = (code << 8) | inp[ip++];
    }
    this.pos = pos;
    this.range = range;
    this.code = code;
    this.state = state;
    this.rep0 = rep0;
    this.rep1 = rep1;
    this.rep2 = rep2;
    this.rep3 = rep3;
    this.pp = pp;
    this.total = base0 + out;
    return ip;
  }

  /** The output of this push, flushed from the window. */
  take() {
    this.flush();
    const out = this.out;
    this.out = [];
    return out;
  }
}

function sizeOption(unpackSize) {
  if (unpackSize === undefined || unpackSize === null) return Infinity;
  if (!(unpackSize >= 0)) throw new TypeError("unpackSize must be a number of bytes");
  return Number(unpackSize);
}

/** Joins what is left of `buf` from `pos` with `chunk`. */
function joinInput(buf, pos, chunk) {
  const rest = buf.length - pos;
  if (rest <= 0) return chunk;
  if (chunk.length === 0) return pos === 0 ? buf : buf.subarray(pos);
  const joined = new Uint8Array(rest + chunk.length);
  joined.set(buf.subarray(pos));
  joined.set(chunk, rest);
  return joined;
}

/** LZMA as 7z stores it: 5 property bytes (lc/lp/pb, dictionary size), then the raw stream. */
export class LzmaDecoder {
  constructor(props, { unpackSize, pauseAfter = Infinity } = {}) {
    if (!props || props.length < 5) throw corrupt("LZMA properties are missing");
    let d = props[0];
    if (d >= 9 * 5 * 5) throw corrupt("bad LZMA properties");
    const lc = d % 9;
    d = (d / 9) | 0;
    const dictSize = (props[1] | (props[2] << 8) | (props[3] << 16) | (props[4] << 24)) >>> 0;
    this.size = sizeOption(unpackSize);
    this.core = new LzmaCore(dictSize, this.size);
    this.core.setProps(lc, d % 5, (d / 5) | 0);
    this.core.overMsg = expands(this.size);
    this.pauseAfter = pauseAfter;
    this.input = EMPTY;
    this.ip = 0;
    this.started = false;
    this.done = false;
    this.pending = false;
  }

  push(chunk, final) {
    const core = this.core;
    this.pending = false;
    if (this.done) return core.take();
    let input = joinInput(this.input, this.ip, chunk);
    let ip = 0;
    if (!this.started) {
      if (input.length < 5) {
        if (final) throw corrupt("the data ends early");
        this.input = input;
        this.ip = 0;
        return [];
      }
      core.initRange(input, 0);
      ip = 5;
      this.started = true;
    }
    const stopAt = core.total + this.pauseAfter;
    const len = input.length;
    for (;;) {
      if (core.total >= this.size) {
        // Reached the declared size: the stream has to end here, either with code 0 or with an
        // end marker. Anything else means it holds more than it said.
        if (core.code === 0) break;
        if (!final && len - ip < MARGIN) break;
        ip = core.run(input, ip, final ? len : len - MARGIN, this.size + 1, this.size);
        if (ip > len) throw corrupt("the data ends early");
        if (!core.ended) throw core.overMsg;
        break;
      }
      if (core.total >= stopAt) {
        this.pending = true;
        break;
      }
      const limit = final ? len : len - MARGIN;
      if (ip > limit) break;
      ip = core.run(input, ip, limit, Math.min(this.size, stopAt), this.size);
      if (ip > len) throw corrupt("the data ends early");
      if (core.ended) {
        if (this.size !== Infinity && core.total !== this.size) throw corrupt("the stream ends before its declared size");
        break;
      }
    }
    if (core.ended || (core.total >= this.size && (core.code === 0 || final))) this.done = true;
    if (final && !this.done && !this.pending) throw corrupt("the data ends early");
    this.input = input;
    this.ip = ip;
    return core.take();
  }
}

/** The dictionary size an LZMA2 property byte stands for. */
export function lzma2DictSize(prop) {
  if (prop > 40) throw corrupt("bad LZMA2 dictionary size");
  return prop === 40 ? 0xffffffff : (2 | (prop & 1)) * 2 ** ((prop >>> 1) + 11);
}

/** LZMA2: a series of chunks, each LZMA-compressed (up to 64 KiB packed) or stored. */
export class Lzma2Decoder {
  constructor(props, { unpackSize, pauseAfter = Infinity } = {}) {
    if (!props || props.length < 1) throw corrupt("LZMA2 properties are missing");
    this.size = sizeOption(unpackSize);
    this.core = new LzmaCore(lzma2DictSize(props[0]), this.size);
    this.core.overMsg = corrupt("an LZMA2 chunk holds more than its header says");
    this.pauseAfter = pauseAfter;
    this.input = EMPTY;
    this.ip = 0;
    this.head = new Uint8Array(6);
    this.headLen = 0;
    this.need = 0; // bytes left in the current chunk's data (packed for LZMA, plain for stored)
    this.unpack = 0;
    this.lzmaChunk = false;
    this.needLevel = 0xe0; // the lowest control byte the next LZMA chunk may have (Lzma2Dec.c)
    this.chunk = new Uint8Array((1 << 16) + MARGIN);
    this.chunkLen = 0;
    this.chunkIp = -1; // where decoding of a complete LZMA chunk stands, -1 when none is
    this.chunkEnd = 0;
    this.done = false;
    this.pending = false;
  }

  push(chunk, final) {
    const core = this.core;
    this.pending = false;
    if (this.done) return core.take();
    const input = joinInput(this.input, this.ip, chunk);
    let ip = 0;
    const len = input.length;
    const stopAt = core.total + this.pauseAfter;
    while (!this.done) {
      if (core.total >= stopAt) {
        this.pending = true;
        break;
      }
      if (this.chunkIp >= 0) {
        this.decodeChunk(stopAt);
        continue;
      }
      if (ip >= len) break;
      if (this.need === 0) {
        // chunk header: control byte, then sizes and maybe properties
        const head = this.head;
        if (this.headLen === 0) head[this.headLen++] = input[ip++];
        const control = head[0];
        const want = control === 0 ? 1 : control >= 0xc0 ? 6 : control >= 0x80 ? 5 : 3;
        while (this.headLen < want && ip < len) head[this.headLen++] = input[ip++];
        if (this.headLen < want) break;
        this.headLen = 0;
        this.startChunk(control);
        continue;
      }
      if (!this.lzmaChunk) {
        const n = Math.min(this.need, len - ip);
        core.copyIn(input, ip, ip + n);
        ip += n;
        this.need -= n;
        continue;
      }
      const n = Math.min(this.need, len - ip);
      this.chunk.set(input.subarray(ip, ip + n), this.chunkLen);
      this.chunkLen += n;
      ip += n;
      this.need -= n;
      if (this.need === 0) this.chunkIp = 0;
    }
    if (final && !this.done && !this.pending) throw corrupt("the data ends early");
    this.input = input;
    this.ip = ip;
    return core.take();
  }

  startChunk(control) {
    const core = this.core;
    const head = this.head;
    if (control === 0) {
      this.done = true;
      if (this.size !== Infinity && core.total !== this.size) throw corrupt("the stream ends before its declared size");
      return;
    }
    if (control < 0x80) {
      if (control === 1) {
        this.needLevel = 0xc0;
        core.resetDict();
      } else if (control > 2 || this.needLevel === 0xe0) {
        throw corrupt("bad LZMA2 chunk header");
      }
      this.lzmaChunk = false;
      this.need = ((head[1] << 8) | head[2]) + 1;
      if (core.total + this.need > this.size) throw expands(this.size);
      return;
    }
    if (control < this.needLevel) throw corrupt("bad LZMA2 chunk order");
    this.needLevel = 0;
    this.lzmaChunk = true;
    this.unpack = ((control & 0x1f) << 16) + ((head[1] << 8) | head[2]) + 1;
    this.need = ((head[3] << 8) | head[4]) + 1;
    this.chunkLen = 0;
    if (core.total + this.unpack > this.size) throw expands(this.size);
    if (control >= 0xe0) core.resetDict();
    if (control >= 0xc0) {
      let b = head[5];
      if (b >= 9 * 5 * 5) throw corrupt("bad LZMA2 properties");
      const lc = b % 9;
      b = (b / 9) | 0;
      const lp = b % 5;
      if (lc + lp > 4) throw corrupt("bad LZMA2 properties");
      core.setProps(lc, lp, (b / 5) | 0);
    }
    if (control >= 0xa0) core.resetState();
  }

  /** Decodes the collected chunk, stopping early at `stopAt` (the next push goes on). */
  decodeChunk(stopAt) {
    const core = this.core;
    const buf = this.chunk;
    const packed = this.chunkLen;
    if (this.chunkIp === 0) {
      if (packed < 5) throw corrupt("LZMA2 chunk too short");
      buf.fill(0, packed, packed + MARGIN);
      core.initRange(buf, 0);
      this.chunkIp = 5;
      this.chunkEnd = core.total + this.unpack;
    }
    const end = this.chunkEnd;
    const ip = core.run(buf, this.chunkIp, packed, Math.min(end, stopAt), end);
    if (core.ended || ip > packed) throw corrupt("an LZMA2 chunk does not match its sizes");
    if (core.total < end) {
      if (core.total < stopAt) throw corrupt("an LZMA2 chunk does not match its sizes");
      this.chunkIp = ip;
      return;
    }
    if (ip !== packed || core.code !== 0) throw corrupt("an LZMA2 chunk does not match its sizes");
    this.chunkIp = -1;
  }
}

export const createLzmaDecoder = (props, options) => new LzmaDecoder(props, options);
export const createLzma2Decoder = (props, options) => new Lzma2Decoder(props, options);

/**
 * Any decoder from this folder as a TransformStream of Uint8Array chunks. It keeps calling the
 * decoder while it reports `pending`, so a decoder made with `pauseAfter` never builds up more
 * than about that much output between two reads.
 */
export function codecStream(decoder) {
  const drain = (controller, chunk, final) => {
    let first = true;
    do {
      for (const piece of decoder.push(first ? chunk : EMPTY, final)) {
        if (piece.length) controller.enqueue(piece);
      }
      first = false;
    } while (decoder.pending);
  };
  return new TransformStream({
    transform(chunk, controller) {
      drain(controller, chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), false);
    },
    flush(controller) {
      drain(controller, EMPTY, true);
    },
  });
}
