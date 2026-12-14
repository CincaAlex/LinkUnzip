// BCJ2 (7z method 0303011B): the x86 branch filter that splits code into four streams. The main
// stream holds the code with CALL (E8), JMP (E9) and Jcc (0F 8x) targets taken out; the call and
// jump streams hold those targets as absolute big-endian addresses; a range-coded bit stream says,
// for every E8/E9/Jcc, whether its target was taken out. Ported from the LZMA SDK's C/Bcj2.c
// (public domain, Igor Pavlov).
//
// Four inputs, one output, so the interface differs from the other codecs:
//
//   // as an async generator; each input is an async iterable of Uint8Array, a ReadableStream,
//   // or a function returning a Promise of the next Uint8Array (undefined/null at the end)
//   for await (const piece of bcj2Decode([main, call, jump, rc], { unpackSize })) ...
//
//   // or by hand, synchronously:
//   const d = createBcj2Decoder({ unpackSize });
//   d.feed(i, chunk) / d.end(i)      // stream i: 0 main, 1 call, 2 jump, 3 range coder
//   d.run() -> Uint8Array[]          // decodes until d.need (the stream it waits for) or d.done
//
// In a 7z folder these are the coder's in-streams 0..3 in that order. Output stops at
// `unpackSize`, as in 7-Zip (a candidate byte that ends the output gets no bit decoded).

import { failed } from "../errors.js";

const corrupt = (why) => failed(`the compressed data is corrupt (${why})`);

export const MAIN = 0;
export const CALL = 1;
export const JUMP = 2;
export const RC = 3;

const TOP = 1 << 24;
const OUT_CHUNK = 1 << 16;
const EMPTY = new Uint8Array(0);

export class Bcj2Decoder {
  constructor({ unpackSize } = {}) {
    this.size = unpackSize === undefined || unpackSize === null ? Infinity : Number(unpackSize);
    this.bufs = [EMPTY, EMPTY, EMPTY, EMPTY];
    this.pos = [0, 0, 0, 0];
    this.ended = [false, false, false, false];
    this.probs = new Uint16Array(2 + 256).fill(1024);
    this.range = 0;
    this.code = 0;
    this.initBytes = 0; // range coder start bytes read so far (5 in all)
    this.step = 0; // 0 scanning main, 1 bit for the candidate, 2 address
    this.prev = 0; // the byte before the current one
    this.cand = 0; // the candidate byte (E8, E9 or 8x after 0F)
    this.addr = 0;
    this.addrN = 0;
    this.total = 0;
    this.need = -1;
    this.done = this.size === 0;
    this.scratch = new Uint8Array(OUT_CHUNK);
  }

  feed(i, chunk) {
    const rest = this.bufs[i].length - this.pos[i];
    if (rest > 0) {
      const joined = new Uint8Array(rest + chunk.length);
      joined.set(this.bufs[i].subarray(this.pos[i]));
      joined.set(chunk, rest);
      chunk = joined;
    }
    this.bufs[i] = chunk;
    this.pos[i] = 0;
  }

  end(i) {
    this.ended[i] = true;
  }

  /** Next byte of stream i, or -1 when it has none yet (sets `need`). */
  byte(i) {
    if (this.pos[i] < this.bufs[i].length) return this.bufs[i][this.pos[i]++];
    if (this.ended[i]) throw corrupt(`the BCJ2 ${["main", "call", "jump", "range coder"][i]} stream ends early`);
    this.need = i;
    return -1;
  }

  run() {
    const outs = [];
    // one scratch buffer, copied out in pieces: a call may well produce a single byte
    const out = this.scratch;
    let o = 0;
    const put = (b) => {
      out[o++] = b;
      this.total++;
      if (o === out.length) {
        outs.push(out.slice());
        o = 0;
      }
    };
    this.need = -1;
    while (!this.done) {
      if (this.initBytes < 5) {
        const b = this.byte(RC);
        if (b < 0) break;
        if (this.initBytes === 0 && b !== 0) throw corrupt("bad BCJ2 range coder start");
        this.code = ((this.code << 8) | b) >>> 0;
        if (++this.initBytes === 5) {
          if (this.code === 0xffffffff) throw corrupt("bad BCJ2 range coder start");
          this.range = 0xffffffff;
        }
        continue;
      }
      if (this.step === 0) {
        // copy main bytes up to the next E8/E9/Jcc
        const buf = this.bufs[MAIN];
        let p = this.pos[MAIN];
        let prev = this.prev;
        const n = Math.min(buf.length - p, this.size - this.total);
        let found = false;
        const end = p + n;
        const start = p;
        while (p < end) {
          const b = buf[p++];
          out[o++] = b;
          if (o === out.length) {
            outs.push(out.slice());
            o = 0;
          }
          if ((b & 0xfe) === 0xe8 || (prev === 0x0f && (b & 0xf0) === 0x80)) {
            this.cand = b;
            found = true;
            break;
          }
          prev = b;
        }
        this.total += p - start;
        this.pos[MAIN] = p;
        this.prev = prev;
        if (this.total === this.size) {
          this.done = true;
          break;
        }
        if (found) {
          this.step = 1;
          continue;
        }
        if (this.ended[MAIN]) {
          if (this.size !== Infinity) throw corrupt("the BCJ2 main stream ends early");
          this.done = true;
          break;
        }
        this.need = MAIN;
        break;
      }
      if (this.step === 1) {
        if (this.range < TOP) {
          const b = this.byte(RC);
          if (b < 0) break;
          this.range = (this.range << 8) >>> 0;
          this.code = ((this.code << 8) | b) >>> 0;
        }
        const c = this.cand;
        const i = c === 0xe8 ? 2 + this.prev : c === 0xe9 ? 1 : 0;
        const p = this.probs[i];
        const bound = (this.range >>> 11) * p;
        if (this.code < bound) {
          this.range = bound;
          this.probs[i] = p + ((2048 - p) >>> 5);
          this.prev = c;
          this.step = 0;
          continue;
        }
        this.range -= bound;
        this.code -= bound;
        this.probs[i] = p - (p >>> 5);
        this.step = 2;
        this.addr = 0;
        this.addrN = 0;
        continue;
      }
      // step 2: four address bytes from the call (E8) or jump stream, absolute to relative
      const s = this.cand === 0xe8 ? CALL : JUMP;
      let stalled = false;
      while (this.addrN < 4) {
        const b = this.byte(s);
        if (b < 0) {
          stalled = true;
          break;
        }
        this.addr = ((this.addr << 8) | b) >>> 0;
        this.addrN++;
      }
      if (stalled) break;
      const dest = (this.addr - (this.total + 4)) | 0;
      const n = Math.min(4, this.size - this.total);
      for (let k = 0; k < n; k++) put((dest >>> (8 * k)) & 0xff);
      this.prev = dest >>> 24;
      this.step = 0;
      if (this.total === this.size) this.done = true;
    }
    if (o) outs.push(out.slice(0, o));
    return outs;
  }
}

export const createBcj2Decoder = (options) => new Bcj2Decoder(options);

/** A pull function for an async iterable, a ReadableStream or a function. */
function puller(src) {
  if (typeof src === "function") return async () => (await src()) ?? null;
  if (src && typeof src.getReader === "function") {
    const reader = src.getReader();
    return async () => {
      const r = await reader.read();
      return r.done ? null : r.value;
    };
  }
  const it = src[Symbol.asyncIterator] ? src[Symbol.asyncIterator]() : src[Symbol.iterator]();
  return async () => {
    const r = await it.next();
    return r.done ? null : r.value;
  };
}

/** BCJ2 over four streams [main, call, jump, rc]; yields the output as Uint8Array pieces. */
export async function* bcj2Decode(streams, options) {
  if (!streams || streams.length !== 4) throw new TypeError("BCJ2 needs four input streams");
  const d = new Bcj2Decoder(options);
  const pulls = streams.map(puller);
  for (;;) {
    for (const piece of d.run()) yield piece;
    if (d.done) return;
    const i = d.need;
    if (i < 0) throw corrupt("BCJ2 decoder stalled");
    const chunk = await pulls[i]();
    if (chunk === null) d.end(i);
    else d.feed(i, chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
  }
}
