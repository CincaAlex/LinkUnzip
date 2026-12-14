// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), readBuf in
// archive.go.
//
// A cursor over one header's bytes. Unlike the Go version, reading past the end is an error (the
// header is corrupt) rather than a zero or a panic.

export class HeaderEnd extends Error {}

export class ReadBuf {
  constructor(b, start = 0, end = b.length) {
    this.b = b;
    this.i = start;
    this.end = end;
  }

  len() {
    return this.end - this.i;
  }

  need(n) {
    if (this.end - this.i < n) throw new HeaderEnd("header field past the end of the header");
  }

  byte() {
    this.need(1);
    return this.b[this.i++];
  }

  uint16() {
    this.need(2);
    const v = this.b[this.i] | (this.b[this.i + 1] << 8);
    this.i += 2;
    return v;
  }

  uint32() {
    this.need(4);
    const b = this.b;
    const i = this.i;
    this.i += 4;
    return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  }

  /** A 64-bit value as a double: exact up to 2^53, and only ever compared or rounded above that. */
  uint64() {
    const lo = this.uint32();
    const hi = this.uint32();
    return hi * 0x100000000 + lo;
  }

  bytes(n) {
    this.need(n);
    const v = this.b.subarray(this.i, this.i + n);
    this.i += n;
    return v;
  }

  /** A RAR5 variable-length integer: 7 bits a byte, low bits first, at most 10 bytes. */
  uvarint() {
    let v = 0;
    let mul = 1;
    for (let k = 0; k < 10; k++) {
      this.need(1);
      const c = this.b[this.i++];
      v += (c & 0x7f) * mul;
      if ((c & 0x80) === 0) return v;
      mul *= 128;
    }
    throw new HeaderEnd("a number in the header is longer than 10 bytes");
  }
}

/**
 * Read a RAR5 vint at `b[i]` without a header around it: `{value, size}`, or null when the
 * bytes end first. Over 10 bytes long is corrupt.
 */
export function vintAt(b, i, end = b.length) {
  let v = 0;
  let mul = 1;
  for (let k = 0; k < 10; k++) {
    if (i + k >= end) return null;
    const c = b[i + k];
    v += (c & 0x7f) * mul;
    if ((c & 0x80) === 0) return { value: v, size: k + 1 };
    mul *= 128;
  }
  return { value: -1, size: 11 };
}
