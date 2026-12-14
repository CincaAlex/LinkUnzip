// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode20.go.
//
// RAR 2.0 compression (unpack versions 20 and 26): blocks of LZ or of audio prediction. There is
// no end marker; decoding stops at the file's unpacked size.

import { failed } from "../errors.js";
import { RarBitReader } from "./bit_reader.js";
import { Audio20Decoder, AUDIO_SIZE } from "./decode20_audio.js";
import { END_OF_BLOCK20, Lz20Decoder } from "./decode20_lz.js";
import { errInvalidLengthTable, HuffmanDecoder } from "./huffman.js";
import { EOF } from "./input.js";

const errOutOfData = () => failed("the compressed data is corrupt (a block ends early)");

/** The RAR 2.0 code length table, added to the previous one. */
export function readCodeLengthTable20(br, table) {
  const bitlength = new Uint8Array(19);
  for (let i = 0; i < bitlength.length; i++) bitlength[i] = br.readBits(4);

  const bl = new HuffmanDecoder();
  bl.init(bitlength);

  for (let i = 0; i < table.length; ) {
    const l = bl.readSym(br);
    if (l < 16) {
      table[i] = (table[i] + l) & 0xf;
      i++;
      continue;
    }
    if (l === 16) {
      if (i === 0) throw errInvalidLengthTable();
      const n = Math.min(i + br.readBits(2) + 3, table.length);
      const v = table[i - 1];
      while (i < n) table[i++] = v;
      continue;
    }
    const n = Math.min(i + (l === 17 ? br.readBits(3) + 3 : br.readBits(7) + 11), table.length);
    table.fill(0, i, n);
    i = n;
  }
}

export class Decoder20 {
  constructor() {
    this.br = null;
    this.size = 0; // unpacked bytes left to decompress
    this.hdrRead = false; // block header has been read
    this.isAudio = false; // current block is audio
    this.codeLength = new Uint8Array(AUDIO_SIZE * 4);
    this.lz = null;
    this.audio = null;
  }

  version() {
    return 20;
  }

  init(input, reset, size) {
    if (this.br === null) this.br = new RarBitReader(input);
    else this.br.reset(input);
    this.size = size;
    if (reset) {
      this.hdrRead = false;
      this.isAudio = false;
      if (this.audio) this.audio.reset();
      this.codeLength.fill(0);
    }
  }

  readBlockHeader() {
    this.isAudio = this.br.readBits(1) > 0;
    if (this.br.readBits(1) === 0) this.codeLength.fill(0);
    if (this.isAudio) {
      if (!this.audio) this.audio = new Audio20Decoder();
      this.audio.init(this.br, this.codeLength);
    } else {
      if (!this.lz) this.lz = new Lz20Decoder();
      this.lz.init(this.br, this.codeLength);
    }
    this.hdrRead = true;
  }

  /** Fill the window; true once the file's size has been decoded. */
  fill(dr, input) {
    while (this.size > 0 && dr.notFull()) {
      if (input.low()) return false;
      const d = this.isAudio ? this.audio : this.lz;
      try {
        if (!this.hdrRead) {
          this.readBlockHeader();
          continue;
        }
        this.size -= d.fill(dr, this.size, input);
      } catch (e) {
        if (e === END_OF_BLOCK20) {
          this.size -= d.pending;
          this.hdrRead = false;
          continue;
        }
        if (e === EOF) throw errOutOfData();
        throw e;
      }
    }
    return this.size <= 0;
  }
}
