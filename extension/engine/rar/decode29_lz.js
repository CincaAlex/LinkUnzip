// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode29_lz.go.
//
// The LZ half of RAR 3.x compression: Huffman coded literals, lengths and distances, with four
// remembered distances and a repeated low distance code.

import { HuffmanDecoder, readCodeLengthTable } from "./huffman.js";

const MAIN_SIZE = 299;
const OFFSET_SIZE = 60;
const LOW_OFFSET_SIZE = 17;
const LENGTH_SIZE = 28;
const TABLE_SIZE = MAIN_SIZE + OFFSET_SIZE + LOW_OFFSET_SIZE + LENGTH_SIZE;

export const LENGTH_BASE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224];
export const LENGTH_EXTRA_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5];

export const OFFSET_BASE = [
  0, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 12288,
  16384, 24576, 32768, 49152, 65536, 98304, 131072, 196608, 262144, 327680, 393216, 458752, 524288, 589824, 655360, 720896,
  786432, 851968, 917504, 983040, 1048576, 1310720, 1572864, 1835008, 2097152, 2359296, 2621440, 2883584, 3145728, 3407872,
  3670016, 3932160,
];
export const OFFSET_EXTRA_BITS = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15, 16, 16, 16, 16,
  16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18,
];

export const SHORT_OFFSET_BASE = [0, 4, 8, 16, 32, 64, 128, 192];
export const SHORT_OFFSET_EXTRA_BITS = [2, 2, 3, 4, 5, 6, 6, 6];

// Signals that end a fill, as the error values of the Go code.
export const END_OF_FILE = { rar: "end of file" };
export const END_OF_BLOCK = { rar: "end of block" };
export const END_OF_BLOCK_AND_FILE = { rar: "end of block and file" };

export class Lz29Decoder {
  constructor() {
    this.codeLength = new Uint8Array(TABLE_SIZE);
    this.mainDecoder = new HuffmanDecoder();
    this.offsetDecoder = new HuffmanDecoder();
    this.lowOffsetDecoder = new HuffmanDecoder();
    this.lengthDecoder = new HuffmanDecoder();
    this.offset = [0, 0, 0, 0]; // history of previous offsets
    this.length = 0; // previous length
    this.lowOffset = 0;
    this.lowOffsetRepeats = 0;
    this.br = null;
  }

  reset() {
    this.offset.fill(0);
    this.length = 0;
    this.codeLength.fill(0);
  }

  init(br) {
    this.br = br;
    this.lowOffset = 0;
    this.lowOffsetRepeats = 0;

    const addOld = br.readBits(1) > 0;
    let cl = this.codeLength;
    readCodeLengthTable(br, cl, addOld);

    this.mainDecoder.init(cl.subarray(0, MAIN_SIZE));
    cl = cl.subarray(MAIN_SIZE);
    this.offsetDecoder.init(cl.subarray(0, OFFSET_SIZE));
    cl = cl.subarray(OFFSET_SIZE);
    this.lowOffsetDecoder.init(cl.subarray(0, LOW_OFFSET_SIZE));
    cl = cl.subarray(LOW_OFFSET_SIZE);
    this.lengthDecoder.init(cl);
  }

  readFilterData() {
    const br = this.br;
    const flags = br.readBits(8);
    let n = (flags & 7) + 1;
    if (n === 7) n = br.readBits(8) + 7;
    else if (n === 8) n = br.readBits(16);
    const buf = new Uint8Array(n + 1);
    buf[0] = flags;
    br.readFull(buf.subarray(1));
    return buf;
  }

  readEndOfBlock() {
    if (this.br.readBits(1) > 0) return END_OF_BLOCK;
    if (this.br.readBits(1) > 0) return END_OF_BLOCK_AND_FILE;
    return END_OF_FILE;
  }

  decodeLength(i) {
    const o = this.offset;
    const offset = o[i];
    for (let j = i; j > 0; j--) o[j] = o[j - 1];
    o[0] = offset;

    i = this.lengthDecoder.readSym(this.br);
    this.length = LENGTH_BASE[i] + 2;
    const bits = LENGTH_EXTRA_BITS[i];
    if (bits > 0) this.length += this.br.readBits(bits);
  }

  decodeShortOffset(i) {
    const o = this.offset;
    o[3] = o[2];
    o[2] = o[1];
    o[1] = o[0];
    let offset = SHORT_OFFSET_BASE[i] + 1;
    const bits = SHORT_OFFSET_EXTRA_BITS[i];
    if (bits > 0) offset += this.br.readBits(bits);
    o[0] = offset;
    this.length = 2;
  }

  decodeOffset(i) {
    const br = this.br;
    this.length = LENGTH_BASE[i] + 3;
    let bits = LENGTH_EXTRA_BITS[i];
    if (bits > 0) this.length += br.readBits(bits);

    i = this.offsetDecoder.readSym(br);
    let offset = OFFSET_BASE[i] + 1;
    bits = OFFSET_EXTRA_BITS[i];

    if (bits >= 4) {
      if (bits > 4) offset += br.readBits(bits - 4) << 4;
      if (this.lowOffsetRepeats > 0) {
        this.lowOffsetRepeats--;
        offset += this.lowOffset;
      } else {
        const n = this.lowOffsetDecoder.readSym(br);
        if (n === 16) {
          this.lowOffsetRepeats = 15;
          offset += this.lowOffset;
        } else {
          offset += n;
          this.lowOffset = n;
        }
      }
    } else if (bits > 0) {
      offset += br.readBits(bits);
    }

    if (offset >= 0x2000) {
      this.length++;
      if (offset >= 0x40000) this.length++;
    }
    const o = this.offset;
    o[3] = o[2];
    o[2] = o[1];
    o[1] = o[0];
    o[0] = offset;
  }

  /**
   * Fill the window until it is full, the input runs low, a filter turns up (its data is
   * returned) or the block ends (a signal is thrown). Returns null otherwise.
   */
  fill(dr, input) {
    const br = this.br;
    const main = this.mainDecoder;
    while (dr.notFull()) {
      if (input.low()) return null;
      const sym = main.readSym(br);
      if (sym < 256) {
        // literal
        dr.writeByte(sym);
        continue;
      }
      if (sym === 258) {
        // previous offset and length
        dr.copyBytes(this.length, this.offset[0]);
        continue;
      }
      if (sym >= 271) this.decodeOffset(sym - 271);
      else if (sym >= 263) this.decodeShortOffset(sym - 263);
      else if (sym >= 259) this.decodeLength(sym - 259);
      else if (sym === 256) throw this.readEndOfBlock();
      else return this.readFilterData(); // sym === 257
      dr.copyBytes(this.length, this.offset[0]);
    }
    return null;
  }
}
