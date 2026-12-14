// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode29.go.
//
// RAR 3.x compression (unpack version 29). The data is a series of blocks, each either LZ or
// PPMd; block lengths are not stored, a block ends at an end marker. Filters arrive as RAR VM
// programs with their parameters and are queued on the window.

import { failed } from "../errors.js";
import { ArrayReader, RarBitReader } from "./bit_reader.js";
import { Lz29Decoder, END_OF_BLOCK, END_OF_BLOCK_AND_FILE, END_OF_FILE } from "./decode29_lz.js";
import { Ppm29Decoder } from "./decode29_ppm.js";
import { errInvalidFilter, getV3Filter, VM_FIXED_GLOBAL_SIZE, VM_GLOBAL_SIZE } from "./filters.js";
import { EOF } from "./input.js";
import { VM_REGS } from "./vm.js";

const MAX_CODE_SIZE = 0x10000;
const MAX_UNIQUE_FILTERS = 1024;

const errOutOfData = () => failed("the compressed data is corrupt (a block or filter ends early)");

/** The raw bytes of a VM filter's code, with their xor check. */
function readVMCode(br) {
  const n = br.readUint32();
  if (n > MAX_CODE_SIZE || n === 0) throw errInvalidFilter();
  const buf = new Uint8Array(n);
  br.readFull(buf);
  let x = 0;
  for (let i = 1; i < buf.length; i++) x ^= buf[i];
  if (x !== buf[0]) throw errInvalidFilter(); // simple xor checksum on the data
  return buf;
}

export class Decoder29 {
  constructor() {
    this.br = null;
    this.hdrRead = false; // block header has been read
    this.isPPM = false; // current block is PPM
    this.eof = false; // at the end of the file
    this.fnum = 0; // current filter number (index into filters)
    this.flen = []; // filter block length history
    this.filters = []; // filters used so far in the archive
    this.lz = null;
    this.ppm = null;
  }

  version() {
    return 29;
  }

  init(input, reset) {
    if (this.br === null) this.br = new RarBitReader(input);
    else this.br.reset(input);
    this.eof = false;
    if (reset) {
      this.initFilters();
      if (this.lz) this.lz.reset();
      if (this.ppm) this.ppm.reset();
      this.hdrRead = false;
    }
  }

  initFilters() {
    this.fnum = 0;
    this.flen = [];
    this.filters = [];
  }

  parseVMFilter(buf) {
    const flags = buf[0];
    const br = new RarBitReader(new ArrayReader(buf.subarray(1)));
    const fb = { offset: 0, length: 0, filter: null };

    // The filter number indexes this.filters; one equal to its length is a new filter.
    if (flags & 0x80) {
      let n = br.readUint32();
      if (n === 0) {
        this.initFilters();
      } else {
        n--;
        if (n > MAX_UNIQUE_FILTERS) throw errInvalidFilter();
        if (n > this.filters.length) throw errInvalidFilter();
      }
      this.fnum = n;
    }

    // filter offset
    let n = br.readUint32();
    if (flags & 0x40) n += 258;
    fb.offset = n;

    // filter length
    if (this.fnum === this.flen.length) this.flen.push(0);
    if (flags & 0x20) this.flen[this.fnum] = br.readUint32();
    fb.length = this.flen[this.fnum];

    // initial register values
    const r = new Array(VM_REGS - 1);
    if (flags & 0x10) {
      let bits = br.readBits(VM_REGS - 1);
      for (let i = 0; i < VM_REGS - 1; i++) {
        if (bits & 1) r[i] = br.readUint32();
        bits >>= 1;
      }
    }

    // a new filter: read its code
    if (this.fnum === this.filters.length) {
      const code = readVMCode(br);
      this.filters.push(getV3Filter(code));
      this.flen.push(fb.length);
    }

    // global data
    let g = new Uint8Array(0);
    if (flags & 0x08) {
      const gn = br.readUint32();
      if (gn > VM_GLOBAL_SIZE - VM_FIXED_GLOBAL_SIZE) throw errInvalidFilter();
      g = new Uint8Array(gn);
      br.readFull(g);
    }

    const f = this.filters[this.fnum];
    fb.filter = (b, offset) => f(r, g, b, offset);
    return fb;
  }

  /** Start a new block: PPM or LZ, with its tables or model parameters. */
  readBlockHeader() {
    this.br.alignByte();
    this.hdrRead = true;
    if (this.br.readBits(1) > 0) {
      this.isPPM = true;
      if (!this.ppm) this.ppm = new Ppm29Decoder();
      this.ppm.init(this.br);
    } else {
      this.isPPM = false;
      if (!this.lz) this.lz = new Lz29Decoder();
      this.lz.init(this.br);
    }
  }

  /** Fill the window; true at the end of the file's data. */
  fill(dr, input) {
    if (this.eof) return true;
    while (dr.notFull()) {
      if (input.low()) return false;
      try {
        if (!this.hdrRead) this.readBlockHeader();
        const b = this.isPPM ? this.ppm.fill(dr, input) : this.lz.fill(dr, input);
        if (b && b.length > 0) dr.queueFilter(this.parseVMFilter(b));
      } catch (e) {
        if (e === END_OF_BLOCK) {
          this.hdrRead = false;
          continue;
        }
        if (e === END_OF_FILE) {
          this.eof = true;
          return true;
        }
        if (e === END_OF_BLOCK_AND_FILE) {
          this.eof = true;
          this.hdrRead = false;
          return true;
        }
        if (e === EOF) throw errOutOfData();
        throw e;
      }
    }
    return false;
  }
}
