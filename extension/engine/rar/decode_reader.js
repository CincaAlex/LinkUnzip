// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode_reader.go.
//
// The sliding window the decoders write into, and the queue of filters waiting to be applied to
// what comes out of it. Unlike the Go reader, which pulls, this one is stepped: `step()` returns
// the next piece of output, an empty array when it made progress without output (a filter is
// still collecting its block), or null when it can't go on until more input arrives or the data
// is done. One extra limit: a fill stops after about 1 MB, so a huge window doesn't turn into a
// huge piece of output.

import { failed } from "../errors.js";
import { Decoder20 } from "./decode20.js";
import { Decoder29 } from "./decode29.js";
import { Decoder50 } from "./decode50.js";
import { EOF } from "./input.js";

export const MIN_WINDOW_SIZE = 0x40000;
const MAX_QUEUED_FILTERS = 8192;
const FILL_STEP = 1 << 20;

export const DECODE_15 = 15;
export const DECODE_20 = 20;
export const DECODE_29 = 29;
export const DECODE_50 = 50;
export const DECODE_70 = 70;

export const errTooManyFilters = () => failed("the compressed data is corrupt (too many filters)");
const errInvalidFilter = () => failed("the compressed data is corrupt (invalid filter)");

export class DecodeReader {
  constructor() {
    this.tot = 0; // bytes given out for the current file
    this.fl = []; // filters, each offset relative to the previous one in the list
    this.dec = null; // decoder used to unpack the file
    this.err = null; // decoder error, given out once the window is drained
    this.eof = false; // the decoder reached the end of the file's data
    this.solid = false;
    this.fbuf = null; // a filter's block being collected
    this.fhave = 0;

    this.win = null; // sliding window buffer
    this.size = 0; // win length
    this.r = 0; // index in win for reads (beginning)
    this.w = 0; // index in win for writes (end)
    this.off = 0; // offset for copyBytes overflow
    this.len = 0; // length of copyBytes overflow
    this.limit = 0; // where the current fill stops
  }

  /** Get ready for a file: `reset` false continues a solid stream. */
  init(input, ver, size, reset, arcSolid, unPackedSize, packedSize) {
    this.tot = 0;
    this.err = null;
    this.eof = false;
    this.solid = arcSolid;
    this.len = 0;
    if (reset) this.fl = [];
    this.fbuf = null;
    this.fhave = 0;

    size = Math.max(size, MIN_WINDOW_SIZE);
    if (size > this.size) {
      let b;
      try {
        b = new Uint8Array(size);
      } catch {
        throw failed(`this file needs a ${Math.ceil(size / 1048576)} MB window, more memory than is available`);
      }
      if (reset || !this.win) {
        this.w = 0;
      } else {
        // keep the history, oldest first
        b.set(this.win.subarray(this.w), 0);
        b.set(this.win.subarray(0, this.w), this.size - this.w);
        this.w = this.size;
      }
      this.win = b;
      this.size = size;
    } else if (reset) {
      this.win.fill(0);
      this.w = 0;
    }
    this.r = this.w;

    if (this.dec === null) {
      switch (ver) {
        case DECODE_29:
          this.dec = new Decoder29();
          break;
        case DECODE_50:
        case DECODE_70:
          this.dec = new Decoder50();
          break;
        case DECODE_20:
          this.dec = new Decoder20();
          break;
        default:
          throw failed(ver === DECODE_15 ? "RAR 1.5 compression is not supported" : "unknown RAR compression version");
      }
    } else if (this.dec.version() !== (ver === DECODE_70 ? DECODE_50 : ver)) {
      throw failed("a solid RAR stream changes its compression version");
    }
    this.dec.init(input, reset, unPackedSize, ver, packedSize, arcSolid);
  }

  /** True while the current fill may write more. */
  notFull() {
    return this.w < this.limit;
  }

  writeByte(c) {
    this.win[this.w++] = c;
  }

  /** Copy `length` bytes from `offset` back to the end of the window. */
  copyBytes(length, offset) {
    const size = this.size;
    const w0 = this.w;
    if (offset <= w0 && length < size - w0) {
      // the common case, no wrap-around anywhere: a plain loop beats copyWithin on short runs,
      // and copying forwards byte by byte repeats short distances the way LZ means it
      const win = this.win;
      const i = w0 - offset;
      if (length <= 64 || offset < length) {
        for (let k = 0; k < length; k++) win[w0 + k] = win[i + k];
      } else {
        win.copyWithin(w0, i, i + length);
      }
      this.w = w0 + length;
      this.len = 0;
      this.off = offset;
      return;
    }
    const win = this.win;
    length = (size + length) % size;
    const wend = Math.min(this.w + length, size);
    let i = (this.w - offset) % size;
    if (i < 0) {
      // the offset can exceed size + w in a corrupt archive: wrap it back into the window
      i += size;
    }
    if (i === this.w) {
      length -= wend - this.w;
      this.w = wend;
      i = 0;
    } else if (i > this.w) {
      const n = Math.min(wend - this.w, size - i);
      win.copyWithin(this.w, i, i + n);
      this.w += n;
      length -= n;
      i = 0;
    }
    while (this.w < wend) {
      // copy what exists so far; a short distance repeats the same bytes
      const n = Math.min(wend - this.w, this.w - i);
      if (n === 1 || n < 16) {
        const w0 = this.w;
        for (let k = 0; k < n; k++) win[w0 + k] = win[i + k];
      } else {
        win.copyWithin(this.w, i, i + n);
      }
      this.w += n;
      length -= n;
      i += n;
    }
    // save a possible overflow for the next fill
    this.len = length;
    this.off = offset;
  }

  queueFilter(f) {
    if (this.fl.length >= MAX_QUEUED_FILTERS) throw errTooManyFilters();
    // make the offset relative to the read index (from the write index); while the first
    // filter's block is being collected, the read index has moved into that block, so the bytes
    // collected so far count too (the Go reader only queues filters before that point)
    f.offset += this.w - this.r + (this.fbuf ? this.fhave : 0);
    // make the offset relative to the previous filter in the list
    for (const fb of this.fl) {
      if (f.offset < fb.offset) throw errInvalidFilter(); // must not start before the previous one
      f.offset -= fb.offset;
    }
    // offset and length must be < window size
    f.offset %= this.size;
    if (f.offset < 0) f.offset += this.size;
    f.length %= this.size;
    if (f.length < 0) f.length += this.size;
    this.fl.push(f);
  }

  /** Let the decoder fill the window (only called with nothing unread in it). */
  fill(input) {
    if (this.w === this.size) {
      // wrap to the beginning of the buffer
      this.r = 0;
      this.w = 0;
      if (this.len > 0) this.copyBytes(this.len, this.off);
    }
    this.limit = Math.min(this.size, this.w + FILL_STEP);
    try {
      if (this.dec.fill(this, input)) this.eof = true;
    } catch (e) {
      if (e === EOF) this.eof = true;
      else this.err = e;
    }
  }

  /**
   * The next piece of output (a fresh copy), an empty array for progress without output, or null
   * when nothing more can be done now. Errors from the decoder come after the data before them.
   */
  step(input) {
    if (this.w === this.r) {
      if (this.err) {
        const e = this.err;
        this.err = null;
        throw e;
      }
      if (this.eof || input.low()) return null;
      this.fill(input);
      if (this.w === this.r) {
        if (this.err) {
          const e = this.err;
          this.err = null;
          throw e;
        }
        return null;
      }
    }
    let n = this.w - this.r;

    // no filters: give out what's there
    if (this.fl.length === 0) {
      const out = this.win.slice(this.r, this.w);
      this.r = this.w;
      this.tot += n;
      return out;
    }

    const f = this.fl[0];
    if (f.offset < 0) throw errInvalidFilter();
    if (f.offset > 0) {
      // filter not at the read index: give out the bytes before it
      n = Math.min(f.offset, n);
      const out = this.win.slice(this.r, this.r + n);
      this.r += n;
      f.offset -= n;
      this.tot += n;
      return out;
    }

    // collect the filter's block (bufBytes in the Go code, a piece at a time)
    if (!this.fbuf) {
      this.fbuf = new Uint8Array(f.length);
      this.fhave = 0;
    }
    const k = Math.min(f.length - this.fhave, n);
    this.fbuf.set(this.win.subarray(this.r, this.r + k), this.fhave);
    this.fhave += k;
    this.r += k;
    if (this.fhave < f.length) return new Uint8Array(0);
    const b = this.fbuf;
    this.fbuf = null;
    const out = this.processFilters(b);
    this.tot += out.length;
    return out;
  }

  /** Run the filters that start here on the collected block `b`. */
  processFilters(b) {
    let f = this.fl[0];
    const flen = f.length;
    for (;;) {
      this.fl.shift();
      // run the filter, passing the bytes given out so far
      b = f.filter(b, this.tot);
      if (this.fl.length === 0) return b;
      // next filter
      f = this.fl[0];
      if (f.offset !== 0) {
        // the next filter doesn't start here
        f.offset -= flen;
        return b;
      }
      if (f.length !== b.length) throw errInvalidFilter();
    }
  }
}
