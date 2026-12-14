// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode50.go.
//
// RAR5 (and RAR7) decompression: LZ with Huffman codes. The data comes in blocks; each starts with
// a small header giving its length in bits and, optionally, new code length tables. RAR7 only
// adds more distance codes (for dictionaries over 4 GB).

import { failed } from "../errors.js";
import { filterArm, filterDelta, filterE8 } from "./filters.js";
import { HuffmanDecoder, readCodeLengthTable } from "./huffman.js";
import { Rar5BitReader } from "./bit_reader.js";
import { EOF, OUT_OF_DATA } from "./input.js";

const MAIN_SIZE5 = 306;
const OFFSET_SIZE5 = 64;
const LOWOFFSET_SIZE5 = 16;
const LENGTH_SIZE5 = 44;
const TABLE_SIZE5 = MAIN_SIZE5 + OFFSET_SIZE5 + LOWOFFSET_SIZE5 + LENGTH_SIZE5;

const OFFSET_SIZE7 = 80;
const TABLE_SIZE7 = MAIN_SIZE5 + OFFSET_SIZE7 + LOWOFFSET_SIZE5 + LENGTH_SIZE5;

const errUnknownFilter = () => failed("the compressed data is corrupt (unknown RAR5 filter)");
const errCorruptDecodeHeader = () => failed("the compressed data is corrupt (bad block header)");
const errOutOfData = () => failed("the compressed data is corrupt (a block ends in the middle of a code)");

const POW2 = Array.from({ length: 64 }, (_, i) => 2 ** i);

function slotToLength(br, n) {
  if (n >= 8) {
    const bits = (n >> 2) - 1;
    n = (4 | (n & 3)) << bits;
    if (bits > 0) n |= br.readBits(bits);
  }
  return n + 2;
}

/** An encoded integer used in filters: 1 to 4 bytes, low byte first. */
function readFilter5Data(br) {
  const bytes = br.readBits(2) + 1;
  let data = 0;
  for (let i = 0; i < bytes; i++) data += br.readBits(8) * POW2[i * 8];
  return data;
}

export class Decoder50 {
  constructor() {
    this.br = new Rar5BitReader(null);
    this.buf = new Uint8Array(TABLE_SIZE7);
    this.codeLength = this.buf.subarray(0, TABLE_SIZE5);
    this.offsetSize = OFFSET_SIZE5;
    this.emptySolid = false; // current file is an empty solid file
    this.lastBlock = false; // current block is the last block of the file

    this.mainDecoder = new HuffmanDecoder();
    this.offsetDecoder = new HuffmanDecoder();
    this.lowoffsetDecoder = new HuffmanDecoder();
    this.lengthDecoder = new HuffmanDecoder();

    this.offset = [0, 0, 0, 0];
    this.length = 0;
  }

  version() {
    return 50;
  }

  init(input, reset, size, ver, packedSize, arcSolid) {
    this.emptySolid = arcSolid && packedSize === 0;
    this.br.reset(input);
    this.lastBlock = false;
    if (ver === 70) {
      this.codeLength = this.buf;
      this.offsetSize = OFFSET_SIZE7;
    } else {
      this.codeLength = this.buf.subarray(0, TABLE_SIZE5);
      this.offsetSize = OFFSET_SIZE5;
    }
    if (reset) {
      this.offset.fill(0);
      this.length = 0;
      this.codeLength.fill(0);
    }
  }

  readBlockHeader() {
    const br = this.br;
    const flags = br.readByte();
    const bytecount = ((flags >> 3) & 3) + 1;
    if (bytecount === 4) throw errCorruptDecodeHeader();

    const hsum = br.readByte();
    let blockBits = (flags & 0x07) + 1;
    let blockBytes = 0;
    let sum = 0x5a ^ flags;
    for (let i = 0; i < bytecount; i++) {
      const n = br.readByte();
      sum ^= n;
      blockBytes |= n << (i * 8);
    }
    if (sum !== hsum) throw errCorruptDecodeHeader(); // bad header checksum
    blockBits += (blockBytes - 1) * 8;
    if (blockBits < 0) throw errCorruptDecodeHeader(); // (a zero size: the Go code would misread)

    // reset the bits limit
    br.setLimit(blockBits);
    this.lastBlock = (flags & 0x40) !== 0;

    if (flags & 0x80) {
      // new code length tables: reinitialize the Huffman decoders
      let cl = this.codeLength;
      readCodeLengthTable(br, cl, false);
      this.mainDecoder.init(cl.subarray(0, MAIN_SIZE5));
      cl = cl.subarray(MAIN_SIZE5);
      this.offsetDecoder.init(cl.subarray(0, this.offsetSize));
      cl = cl.subarray(this.offsetSize);
      this.lowoffsetDecoder.init(cl.subarray(0, LOWOFFSET_SIZE5));
      cl = cl.subarray(LOWOFFSET_SIZE5);
      this.lengthDecoder.init(cl);
    }
  }

  readFilter(dr) {
    const br = this.br;
    const fb = { offset: readFilter5Data(br), length: readFilter5Data(br), filter: null };
    const ftype = br.readBits(3);
    switch (ftype) {
      case 0: {
        const n = br.readBits(5);
        fb.filter = (buf) => filterDelta(n + 1, buf);
        break;
      }
      case 1:
        fb.filter = (buf, offset) => filterE8(0xe8, true, buf, offset);
        break;
      case 2:
        fb.filter = (buf, offset) => filterE8(0xe9, true, buf, offset);
        break;
      case 3:
        fb.filter = filterArm;
        break;
      default:
        throw errUnknownFilter();
    }
    dr.queueFilter(fb);
  }

  decodeLength(dr, i) {
    const o = this.offset;
    const offset = o[i];
    for (let j = i; j > 0; j--) o[j] = o[j - 1];
    o[0] = offset;

    const sl = this.lengthDecoder.readSym(this.br);
    this.length = slotToLength(this.br, sl);
    dr.copyBytes(this.length, o[0]);
  }

  decodeOffset(dr, i) {
    const br = this.br;
    let length = slotToLength(br, i);

    let offset = 1;
    const slot = this.offsetDecoder.readSym(br);
    if (slot < 4) {
      offset += slot;
    } else {
      let bitCount = (slot >> 1) - 1;
      // (a shift while it fits 32 bits; Math.pow here costs more than all the rest)
      offset += bitCount < 29 ? (2 | (slot & 1)) << bitCount : (2 | (slot & 1)) * POW2[bitCount];
      if (bitCount >= 4) {
        bitCount -= 4;
        if (bitCount > 0) offset += br.readBits(bitCount) * 16; // readBits splits reads over 24 bits
        offset += this.lowoffsetDecoder.readSym(br);
      } else {
        offset += br.readBits(bitCount);
      }
    }
    if (offset > 0x100) {
      length++;
      if (offset > 0x2000) {
        length++;
        if (offset > 0x40000) length++;
      }
    }
    const o = this.offset;
    o[3] = o[2];
    o[2] = o[1];
    o[1] = o[0];
    o[0] = offset;
    this.length = length;
    dr.copyBytes(length, offset);
  }

  /** Fill the window; true at the end of the file's data. */
  fill(dr, input) {
    const br = this.br;
    const main = this.mainDecoder;
    while (dr.notFull()) {
      if (input.low()) return false;
      let sym;
      try {
        sym = main.readSym(br);
      } catch (e) {
        if (e !== EOF) throw e;
        // reached the end of the block
        if (this.lastBlock) return true;
        try {
          this.readBlockHeader();
        } catch (e2) {
          if (e2 === OUT_OF_DATA && this.emptySolid) return true;
          if (e2 === EOF) throw errOutOfData();
          throw e2;
        }
        continue;
      }
      if (sym < 256) {
        // literal
        dr.writeByte(sym);
        continue;
      }
      try {
        if (sym >= 262) this.decodeOffset(dr, sym - 262);
        else if (sym >= 258) this.decodeLength(dr, sym - 258);
        else if (sym === 257) dr.copyBytes(this.length, this.offset[0]); // previous offset and length
        else this.readFilter(dr); // sym === 256
      } catch (e) {
        if (e === EOF) throw errOutOfData();
        throw e;
      }
    }
    return false;
  }
}
