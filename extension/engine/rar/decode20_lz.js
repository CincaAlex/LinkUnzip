// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode20_lz.go.
//
// The LZ part of RAR 2.0 compression; it shares its length and distance tables with RAR 3.x.

import { LENGTH_BASE, LENGTH_EXTRA_BITS, OFFSET_BASE, OFFSET_EXTRA_BITS, SHORT_OFFSET_BASE, SHORT_OFFSET_EXTRA_BITS } from "./decode29_lz.js";
import { HuffmanDecoder } from "./huffman.js";
import { readCodeLengthTable20 } from "./decode20.js";

const MAIN20_SIZE = 298;
const OFFSET20_SIZE = 48;
const LENGTH20_SIZE = 28;

export const END_OF_BLOCK20 = { rar: "end of block" };

export class Lz20Decoder {
  constructor() {
    this.length = 0; // previous length
    this.offset = [0, 0, 0, 0]; // history of previous offsets
    this.mainDecoder = new HuffmanDecoder();
    this.offsetDecoder = new HuffmanDecoder();
    this.lengthDecoder = new HuffmanDecoder();
    this.br = null;
  }

  init(br, table) {
    this.br = br;
    table = table.subarray(0, MAIN20_SIZE + OFFSET20_SIZE + LENGTH20_SIZE);
    readCodeLengthTable20(br, table);
    this.mainDecoder.init(table.subarray(0, MAIN20_SIZE));
    table = table.subarray(MAIN20_SIZE);
    this.offsetDecoder.init(table.subarray(0, OFFSET20_SIZE));
    table = table.subarray(OFFSET20_SIZE);
    this.lengthDecoder.init(table);
  }

  shiftOffsets() {
    const o = this.offset;
    o[3] = o[2];
    o[2] = o[1];
    o[1] = o[0];
  }

  decodeOffset(i) {
    const br = this.br;
    this.length = LENGTH_BASE[i] + 3;
    let bits = LENGTH_EXTRA_BITS[i];
    if (bits > 0) this.length += br.readBits(bits);

    i = this.offsetDecoder.readSym(br);
    let offset = OFFSET_BASE[i] + 1;
    bits = OFFSET_EXTRA_BITS[i];
    if (bits > 0) offset += br.readBits(bits);

    if (offset >= 0x2000) {
      this.length++;
      if (offset >= 0x40000) this.length++;
    }
    this.shiftOffsets();
    this.offset[0] = offset;
  }

  decodeLength(i) {
    const offset = this.offset[i];
    this.shiftOffsets();
    this.offset[0] = offset;

    i = this.lengthDecoder.readSym(this.br);
    this.length = LENGTH_BASE[i] + 2;
    const bits = LENGTH_EXTRA_BITS[i];
    if (bits > 0) this.length += this.br.readBits(bits);
    if (offset >= 0x101) {
      this.length++;
      if (offset >= 0x2000) {
        this.length++;
        if (offset >= 0x40000) this.length++;
      }
    }
  }

  decodeShortOffset(i) {
    this.shiftOffsets();
    let offset = SHORT_OFFSET_BASE[i] + 1;
    const bits = SHORT_OFFSET_EXTRA_BITS[i];
    if (bits > 0) offset += this.br.readBits(bits);
    this.offset[0] = offset;
    this.length = 2;
  }

  /** Decode up to `size` bytes; returns how many (a block end is thrown as END_OF_BLOCK20). */
  fill(dr, size, input) {
    let n = 0;
    while (n < size && dr.notFull()) {
      if (input.low()) return n;
      const sym = this.mainDecoder.readSym(this.br);
      if (sym < 256) {
        // literal
        dr.writeByte(sym);
        n++;
        continue;
      }
      if (sym > 269) this.decodeOffset(sym - 270);
      else if (sym === 269) {
        this.pending = n;
        throw END_OF_BLOCK20;
      } else if (sym === 256) this.shiftOffsets(); // previous offset and length
      else if (sym < 261) this.decodeLength(sym - 257);
      else this.decodeShortOffset(sym - 261);
      dr.copyBytes(this.length, this.offset[0]);
      n += this.length;
    }
    return n;
  }
}
