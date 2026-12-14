// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), decode29_ppm.go.
//
// The PPMd half of RAR 3.x compression. Decoded bytes go to the window, except after an escape
// byte, which introduces a block end, a filter, or a short LZ match.

import { END_OF_BLOCK, END_OF_BLOCK_AND_FILE } from "./decode29_lz.js";
import { Model } from "./ppmd.js";

export class Ppm29Decoder {
  constructor() {
    this.m = new Model(); // ppm model
    this.esc = 2; // escape character
    this.br = null;
    this.m.maxOrder = 2;
    this.m.a.init(1);
  }

  init(br) {
    let maxOrder = br.readBits(7);
    const reset = (maxOrder & 0x20) !== 0;
    this.br = br;

    let maxMB = 0;
    if (reset) maxMB = br.readByte() + 1;
    if (maxOrder & 0x40) this.esc = br.readByte();

    maxOrder = (maxOrder & 0x1f) + 1;
    if (maxOrder > 16) maxOrder = 16 + (maxOrder - 16) * 3;

    this.m.init(br, reset, maxOrder, maxMB);
  }

  reset() {
    this.esc = 2;
  }

  readFilterData() {
    const m = this.m;
    const c = m.readByte();
    let n = (c & 7) + 1;
    if (n === 7) n += m.readByte();
    else if (n === 8) {
      n = m.readByte() << 8;
      n |= m.readByte();
    }
    n++;
    const buf = new Uint8Array(n);
    buf[0] = c;
    for (let i = 1; i < n; i++) buf[i] = m.readByte();
    return buf;
  }

  /** As Lz29Decoder.fill. */
  fill(dr, input) {
    const m = this.m;
    while (dr.notFull()) {
      if (input.low()) return null;
      let c = m.readByte();
      if (c !== this.esc) {
        dr.writeByte(c);
        continue;
      }
      c = m.readByte();
      switch (c) {
        case 0:
          throw END_OF_BLOCK;
        case 2:
          throw END_OF_BLOCK_AND_FILE;
        case 3:
          return this.readFilterData();
        case 4: {
          let offset = 0;
          for (let i = 0; i < 3; i++) offset = (offset << 8) | m.readByte();
          const len = m.readByte();
          dr.copyBytes(len + 32, offset + 2);
          break;
        }
        case 5: {
          const len = m.readByte();
          dr.copyBytes(len + 4, 1);
          break;
        }
        default:
          dr.writeByte(this.esc);
      }
    }
    return null;
  }
}
