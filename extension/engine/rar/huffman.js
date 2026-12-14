// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), huffman.go.
//
// Canonical Huffman decoding with a lookup table for the short codes, and the code length tables
// RAR 3.x and RAR5 store before each block.

import { failed } from "../errors.js";
import { EOF, OUT_OF_DATA } from "./input.js";

const MAX_CODE_LENGTH = 15; // maximum code length in bits
const MAX_QUICK_BITS = 10;
const MAX_QUICK_SIZE = 1 << MAX_QUICK_BITS;

export const errHuffDecodeFailed = () => failed("the compressed data is corrupt (Huffman decode failed)");
export const errInvalidLengthTable = () => failed("the compressed data is corrupt (invalid Huffman code length table)");

export class HuffmanDecoder {
  constructor() {
    this.limit = new Uint16Array(MAX_CODE_LENGTH + 1);
    this.pos = new Uint16Array(MAX_CODE_LENGTH + 1);
    this.symbol = new Uint16Array(0);
    this.nsym = 0;
    this.min = 0;
    this.quickbits = 0;
    this.quicklen = new Uint8Array(MAX_QUICK_SIZE);
    this.quicksym = new Uint16Array(MAX_QUICK_SIZE);
  }

  init(codeLengths) {
    const count = new Uint16Array(MAX_CODE_LENGTH + 1);
    for (let i = 0; i < codeLengths.length; i++) {
      const n = codeLengths[i];
      if (n !== 0) count[n]++;
    }

    const limit = this.limit;
    const pos = this.pos;
    pos[0] = 0;
    limit[0] = 0;
    this.min = 0;
    for (let i = 1; i <= MAX_CODE_LENGTH; i++) {
      limit[i] = limit[i - 1] + (count[i] << (MAX_CODE_LENGTH - i));
      pos[i] = pos[i - 1] + count[i - 1];
      if (this.min === 0 && limit[i] > 0) this.min = i;
    }

    if (this.symbol.length < codeLengths.length) this.symbol = new Uint16Array(codeLengths.length);
    else this.symbol.fill(0);
    this.nsym = codeLengths.length;

    count.set(pos);
    for (let i = 0; i < codeLengths.length; i++) {
      const n = codeLengths[i];
      if (n !== 0) {
        this.symbol[count[n]] = i;
        count[n]++;
      }
    }

    this.quickbits = codeLengths.length >= 298 ? MAX_QUICK_BITS : MAX_QUICK_BITS - 3;

    let bits = 1;
    for (let i = 0; i < 1 << this.quickbits; i++) {
      const v = i << (MAX_CODE_LENGTH - this.quickbits);
      while (v >= limit[bits] && bits < MAX_CODE_LENGTH) bits++;
      this.quicklen[i] = bits;
      let dist = v - limit[bits - 1];
      dist >>= MAX_CODE_LENGTH - bits;
      const p = pos[bits] + dist;
      this.quicksym[i] = p < this.nsym ? this.symbol[p] : 0;
    }
  }

  readSym(r) {
    let bits = 0;
    let v = 0;
    let n;
    try {
      n = r.readBits(MAX_CODE_LENGTH);
    } catch (e) {
      // the packed data of a file ending (io.EOF in the Go code) or a block's bit limit
      if (e !== EOF && e !== OUT_OF_DATA) throw e;
      n = -1;
    }
    if (n < 0) {
      // fall back to 1 bit at a time if we read past EOF
      for (bits = 1; bits <= MAX_CODE_LENGTH; bits++) {
        const b = r.readBits(1); // not enough bits: the error goes up
        v |= b << (MAX_CODE_LENGTH - bits);
        if (v < this.limit[bits]) break;
      }
    } else {
      v = n;
      if (v < this.limit[this.quickbits]) {
        const i = v >> (MAX_CODE_LENGTH - this.quickbits);
        r.unreadBits(MAX_CODE_LENGTH - this.quicklen[i]);
        return this.quicksym[i];
      }
      for (bits = this.min; bits < MAX_CODE_LENGTH; bits++) {
        if (v < this.limit[bits]) {
          r.unreadBits(MAX_CODE_LENGTH - bits);
          break;
        }
      }
    }

    if (bits > MAX_CODE_LENGTH) throw errHuffDecodeFailed();
    const dist = (v - this.limit[bits - 1]) >> (MAX_CODE_LENGTH - bits);
    const p = this.pos[bits] + dist;
    // (a negative distance is the Go code's uint16 wrap-around: out of range there too)
    if (p < 0 || p >= this.nsym) throw errHuffDecodeFailed();
    return this.symbol[p];
  }
}

/** Read a new code length table into `codeLength`; with `addOld` the old table is added to it. */
export function readCodeLengthTable(br, codeLength, addOld) {
  const bitlength = new Uint8Array(20);
  for (let i = 0; i < bitlength.length; i++) {
    const n = br.readBits(4);
    if (n === 0xf) {
      const cnt = br.readBits(4);
      if (cnt > 0) {
        // array already zeroed, no need to set it
        i += cnt + 1;
        continue;
      }
    }
    bitlength[i] = n;
  }

  const bl = new HuffmanDecoder();
  bl.init(bitlength);

  for (let i = 0; i < codeLength.length; i++) {
    const l = bl.readSym(br);
    if (l < 16) {
      codeLength[i] = addOld ? (codeLength[i] + l) & 0xf : l;
      continue;
    }

    let count;
    let value = 0;
    if (l === 16 || l === 18) count = br.readBits(3) + 3;
    else count = br.readBits(7) + 11;
    if (l < 18) {
      if (i === 0) throw errInvalidLengthTable();
      value = codeLength[i - 1];
    }
    for (; count > 0 && i < codeLength.length; i++) {
      codeLength[i] = value;
      count--;
    }
    i--;
  }
}
