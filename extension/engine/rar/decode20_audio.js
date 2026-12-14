// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode20_audio.go.
//
// RAR 2.0 multimedia (audio) compression: up to four channels, each a Huffman coded difference
// from an adaptive linear prediction.

import { HuffmanDecoder } from "./huffman.js";
import { readCodeLengthTable20 } from "./decode20.js";
import { END_OF_BLOCK20 } from "./decode20_lz.js";

export const AUDIO_SIZE = 257;

const int8 = (x) => (x << 24) >> 24;

function newAudioVar() {
  return { k: [0, 0, 0, 0, 0], d: [0, 0, 0, 0], lastDelta: 0, dif: new Array(11).fill(0), byteCount: 0, lastChar: 0 };
}

export class Audio20Decoder {
  constructor() {
    this.chans = 1; // number of audio channels
    this.curChan = 0; // current audio channel
    this.chanDelta = 0;
    this.decoders = [new HuffmanDecoder(), new HuffmanDecoder(), new HuffmanDecoder(), new HuffmanDecoder()];
    this.vars = [newAudioVar(), newAudioVar(), newAudioVar(), newAudioVar()];
    this.br = null;
  }

  reset() {
    this.chans = 1;
    this.curChan = 0;
    this.chanDelta = 0;
    for (let i = 0; i < this.vars.length; i++) this.vars[i] = newAudioVar();
  }

  init(br, table) {
    this.br = br;
    this.chans = br.readBits(2) + 1;
    if (this.curChan >= this.chans) this.curChan = 0;
    table = table.subarray(0, AUDIO_SIZE * this.chans);
    readCodeLengthTable20(br, table);
    for (let i = 0; i < this.chans; i++) {
      this.decoders[i].init(table.subarray(0, AUDIO_SIZE));
      table = table.subarray(AUDIO_SIZE);
    }
  }

  decode(delta) {
    const v = this.vars[this.curChan];
    v.byteCount++;
    v.d[3] = v.d[2];
    v.d[2] = v.d[1];
    v.d[1] = v.lastDelta - v.d[0];
    v.d[0] = v.lastDelta;
    let pch = 8 * v.lastChar + v.k[0] * v.d[0] + v.k[1] * v.d[1] + v.k[2] * v.d[2] + v.k[3] * v.d[3] + v.k[4] * this.chanDelta;
    pch = (pch >> 3) & 0xff;
    const ch = pch - delta;
    delta = int8(delta) << 3;

    const dif = v.dif;
    dif[0] += Math.abs(delta);
    dif[1] += Math.abs(delta - v.d[0]);
    dif[2] += Math.abs(delta + v.d[0]);
    dif[3] += Math.abs(delta - v.d[1]);
    dif[4] += Math.abs(delta + v.d[1]);
    dif[5] += Math.abs(delta - v.d[2]);
    dif[6] += Math.abs(delta + v.d[2]);
    dif[7] += Math.abs(delta - v.d[3]);
    dif[8] += Math.abs(delta + v.d[3]);
    dif[9] += Math.abs(delta - this.chanDelta);
    dif[10] += Math.abs(delta + this.chanDelta);

    this.chanDelta = int8(ch - v.lastChar);
    v.lastDelta = this.chanDelta;
    v.lastChar = ch;

    if ((v.byteCount & 0x1f) !== 0) return ch & 0xff;

    let numMinDif = 0;
    let minDif = dif[0];
    dif[0] = 0;
    for (let i = 1; i < dif.length; i++) {
      if (dif[i] < minDif) {
        minDif = dif[i];
        numMinDif = i;
      }
      dif[i] = 0;
    }
    if (numMinDif > 0) {
      numMinDif--;
      const i = numMinDif >> 1;
      if (numMinDif % 2 === 0) {
        if (v.k[i] >= -16) v.k[i]--;
      } else if (v.k[i] < 16) {
        v.k[i]++;
      }
    }
    return ch & 0xff;
  }

  /** As Lz20Decoder.fill. */
  fill(dr, size, input) {
    let n = 0;
    while (n < size && dr.notFull()) {
      if (input.low()) return n;
      const sym = this.decoders[this.curChan].readSym(this.br);
      if (sym === 256) {
        this.pending = n;
        throw END_OF_BLOCK20;
      }
      dr.writeByte(this.decode(sym));
      n++;
      this.curChan++;
      if (this.curChan >= this.chans) this.curChan = 0;
    }
    return n;
  }
}
