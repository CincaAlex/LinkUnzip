// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), bit_reader.go.
//
// Reading the packed stream a few bits at a time, most significant bit first. JavaScript's bit
// operators work on 32 bits, so reads wider than 24 bits are split in two (as the Go code does on
// 32-bit platforms).

import { EOF } from "./input.js";

/** Reads bytes from `r` and stops with EOF after a block's worth of bits (`setLimit`). */
export class Rar5BitReader {
  constructor(r) {
    this.r = r;
    this.v = 0; // cache of bits read from r
    this.l = 0; // number of bits (not cached) that can be read from r
    this.n = 0; // number of unread bits in v
  }

  unreadBits(n) {
    this.n += n;
  }

  readByte() {
    if (this.n === 0) return this.r.readByte();
    return this.readBits(8);
  }

  reset(r) {
    this.r = r;
  }

  /** Set the number of bits that can be read before EOF. */
  setLimit(n) {
    this.l = n;
    this.n = 0;
  }

  readBits(n) {
    if (n > 24) {
      const hi = this.readBits(n - 16);
      return hi * 65536 + this.readBits(16);
    }
    while (n > this.n) {
      if (this.l === 0) throw EOF; // reached the bit limit
      const r = this.r;
      const c = r.pos < r.buf.length ? r.buf[r.pos++] : r.readByte();
      this.v = (this.v << 8) | c;
      this.n += 8;
      this.l -= 8;
      if (this.l < 0) {
        // overshot, discard the extra bits
        const bits = -this.l;
        this.l = 0;
        this.v >>>= bits;
        this.n -= bits;
      }
    }
    this.n -= n;
    return (this.v >>> this.n) & ((1 << n) - 1);
  }
}

/** The RAR 2.x/3.x reader, with the byte and uint32 helpers those formats use. */
export class RarBitReader {
  constructor(r) {
    this.r = r;
    this.v = 0;
    this.n = 0;
  }

  reset(r) {
    this.r = r;
    this.n = 0;
    this.v = 0;
  }

  readBits(n) {
    if (n > 24) {
      const hi = this.readBits(n - 16);
      return hi * 65536 + this.readBits(16);
    }
    while (n > this.n) {
      const r = this.r;
      this.v = (this.v << 8) | (r.pos < r.buf.length ? r.buf[r.pos++] : r.readByte());
      this.n += 8;
    }
    this.n -= n;
    return (this.v >>> this.n) & ((1 << n) - 1);
  }

  unreadBits(n) {
    this.n += n;
  }

  /** Align to the next byte boundary. */
  alignByte() {
    this.n -= this.n % 8;
  }

  /** A RAR 3.x encoded uint32. */
  readUint32() {
    let n = this.readBits(2);
    if (n !== 1) return this.readBits(4 << n) >>> 0;
    n = this.readBits(4);
    if (n === 0) {
      n = this.readBits(8);
      return (n | (-1 << 8)) >>> 0;
    }
    const nlow = this.readBits(4);
    return ((n << 4) | nlow) >>> 0;
  }

  readByte() {
    if (this.n === 0) return this.r.readByte();
    return this.readBits(8);
  }

  /** Fill `p` with whole bytes (io.ReadFull through the bit reader). */
  readFull(p) {
    if (this.n === 0 && this.r.readFull) {
      this.r.readFull(p);
      return;
    }
    for (let i = 0; i < p.length; i++) p[i] = this.readBits(8);
  }
}

/** A byte source over a fixed array that ends with EOF (bytes.NewReader in the Go code). */
export class ArrayReader {
  constructor(b) {
    this.buf = b;
    this.pos = 0;
  }

  readByte() {
    if (this.pos >= this.buf.length) throw EOF;
    return this.buf[this.pos++];
  }
}
