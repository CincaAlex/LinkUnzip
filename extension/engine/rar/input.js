// The packed bytes a decoder reads from, handed over in pieces by `push`.
//
// The decoders are written in the pull style of the Go code they come from: they ask for the next
// byte and expect to get it. To make that work with data that arrives bit by bit, the decoders
// only take a step while at least `margin` bytes are buffered (or the input is complete), and the
// margin is larger than any single step can read. Running dry mid-step anyway is reported as
// corrupt data instead of being resumed.

import { failed } from "../errors.js";

/** Thrown (not an Error, so no stack is captured) when the input ends for good. */
export const OUT_OF_DATA = { rar: "out of data" };
/** Thrown when a step needed more bytes than the margin promised. */
export const NEED_MORE = { rar: "need more" };
/** End of a block or of the data, as io.EOF in the Go code. */
export const EOF = { rar: "eof" };

export class Input {
  constructor(margin) {
    this.buf = new Uint8Array(0);
    this.pos = 0;
    this.final = false;
    this.margin = margin;
    this.pending = [];
    this.pendingLen = 0;
  }

  /** Queue a piece; it joins the buffer at the next `ready()`, so tiny pieces cost little. */
  append(chunk) {
    if (!chunk.length) return;
    this.pending.push(chunk);
    this.pendingLen += chunk.length;
  }

  /** True (after joining the queued pieces) when there is enough input for a decoding step. */
  ready() {
    const rest = this.buf.length - this.pos;
    if (!this.final && rest + this.pendingLen < this.margin) return false;
    if (this.pendingLen) {
      const b = new Uint8Array(rest + this.pendingLen);
      b.set(this.buf.subarray(this.pos));
      let o = rest;
      for (const c of this.pending) {
        b.set(c, o);
        o += c.length;
      }
      this.buf = b;
      this.pos = 0;
      this.pending = [];
      this.pendingLen = 0;
    }
    return true;
  }

  /** Bytes not read yet. */
  available() {
    return this.buf.length - this.pos;
  }

  /** True when a decoder should wait for more input before its next step. */
  low() {
    return !this.final && this.buf.length - this.pos < this.margin;
  }

  readByte() {
    if (this.pos < this.buf.length) return this.buf[this.pos++];
    throw this.final ? OUT_OF_DATA : NEED_MORE;
  }

  /** Fill `out` from the input (io.ReadFull). */
  readFull(out) {
    if (this.buf.length - this.pos < out.length) {
      this.pos = this.buf.length;
      throw this.final ? OUT_OF_DATA : NEED_MORE;
    }
    out.set(this.buf.subarray(this.pos, this.pos + out.length));
    this.pos += out.length;
  }
}

/** A short plain-English failure for the internal signals, or the error itself. */
export function explain(e, what) {
  if (e === OUT_OF_DATA) return failed(`the compressed data of ${what} ends early (the archive is truncated or corrupt)`);
  if (e === NEED_MORE) return failed(`the compressed data of ${what} is corrupt (one step needed more input than any valid step does)`);
  if (e === EOF) return failed(`the compressed data of ${what} is corrupt (unexpected end of a block)`);
  return e;
}
