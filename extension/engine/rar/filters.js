// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), filters.go.
//
// Filters undo a transform the compressor applied to make data easier to pack: x86 call addresses
// (E8, E8E9), ARM branches, delta coding of byte channels, and in RAR 3.x the Itanium, RGB image
// and audio predictors. RAR 3.x sends its filters as VM programs; the standard ones are known by
// the CRC-32 and length of their code and replaced by the functions here.

import { crc32 } from "../crc32.js";
import { failed } from "../errors.js";
import { ArrayReader, RarBitReader } from "./bit_reader.js";
import { EOF } from "./input.js";
import { readCommands, VM, VM_MASK, VM_REGS, VM_SIZE } from "./vm.js";

const FILE_SIZE = 0x1000000;

const VM_GLOBAL_ADDR = 0x3c000;
export const VM_GLOBAL_SIZE = 0x02000;
export const VM_FIXED_GLOBAL_SIZE = 0x40;

export const errInvalidFilter = () => failed("the compressed data is corrupt (invalid filter)");

const rd32 = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
function wr32(b, i, n) {
  b[i] = n;
  b[i + 1] = n >>> 8;
  b[i + 2] = n >>> 16;
  b[i + 3] = n >>> 24;
}

// itanium filter byte masks
const BYTE_MASK = [4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0];

/** x86 CALL (0xe8) and, when c is 0xe9, JMP targets turned back from absolute to relative. */
export function filterE8(c, v5, buf, offset) {
  let off = offset | 0; // int32 in the Go code
  const n = buf.length;
  let i = 0;
  while (n - i >= 5) {
    const ch = buf[i];
    i++;
    off = (off + 1) | 0;
    if (ch !== 0xe8 && ch !== c) continue;
    if (v5) off %= FILE_SIZE;
    const addr = rd32(buf, i);
    if (addr < 0) {
      if (((addr + off) | 0) >= 0) wr32(buf, i, addr + FILE_SIZE);
    } else if (addr < FILE_SIZE) {
      wr32(buf, i, addr - off);
    }
    off = (off + 4) | 0;
    i += 4;
  }
  return buf;
}

const e8FilterV3 = (r, global, buf, offset) => filterE8(0xe8, false, buf, offset);
const e8e9FilterV3 = (r, global, buf, offset) => filterE8(0xe9, false, buf, offset);

function getBits(buf, pos, count) {
  let n = rd32(buf, pos >>> 3) >>> 0;
  n >>>= pos & 7;
  const mask = 0xffffffff >>> (32 - count);
  return (n & mask) >>> 0;
}

function setBits(buf, pos, count, bits) {
  let mask = 0xffffffff >>> (32 - count);
  mask = (mask << (pos & 7)) >>> 0;
  bits = (bits << (pos & 7)) >>> 0;
  let n = rd32(buf, pos >>> 3) >>> 0;
  n = ((n & ~mask) | (bits & mask)) >>> 0;
  wr32(buf, pos >>> 3, n);
}

function itaniumFilterV3(r, global, buf, offset) {
  let fileOffset = (offset >>> 0) >>> 4;
  for (let b = 0; buf.length - b > 21; b += 16) {
    const c = (buf[b] & 0x1f) - 0x10;
    if (c >= 0) {
      const mask = BYTE_MASK[c];
      if (mask !== 0) {
        const view = buf.subarray(b);
        for (let i = 0; i <= 2; i++) {
          if ((mask & (1 << i)) === 0) continue;
          const pos = i * 41 + 18;
          if (getBits(view, pos + 24, 4) === 5) {
            const n = (getBits(view, pos, 20) - fileOffset) >>> 0;
            setBits(view, pos, 20, n);
          }
        }
      }
    }
    fileOffset = (fileOffset + 1) >>> 0;
  }
  return buf;
}

/** Delta coding over `n` interleaved byte channels. */
export function filterDelta(n, buf) {
  const res = new Uint8Array(buf.length);
  let i = 0;
  const channels = Math.min(n, buf.length); // channels past the data hold nothing
  for (let j = 0; j < channels; j++) {
    let c = 0;
    for (let k = j; k < res.length; k += n) {
      c = (c - buf[i++]) & 0xff;
      res[k] = c;
    }
  }
  return res;
}

const deltaFilterV3 = (r, global, buf) => filterDelta(r[0] ?? 0, buf);

function filterRGBV3(r, global, buf) {
  const width = ((r[0] ?? 0) - 3) >>> 0;
  const posR = (r[1] ?? 0) >>> 0;
  const res = new Uint8Array(buf.length);
  let src = 0;
  for (let c = 0; c < 3; c++) {
    let prevByte = 0;
    for (let i = c; i < res.length; i += 3) {
      let predicted;
      const upperPos = i - width;
      if (upperPos >= 3) {
        const upperByte = res[upperPos];
        const upperLeftByte = res[upperPos - 3];
        predicted = prevByte + upperByte - upperLeftByte;
        const pa = Math.abs(predicted - prevByte);
        const pb = Math.abs(predicted - upperByte);
        const pc = Math.abs(predicted - upperLeftByte);
        if (pa <= pb && pa <= pc) predicted = prevByte;
        else if (pb <= pc) predicted = upperByte;
        else predicted = upperLeftByte;
      } else {
        predicted = prevByte;
      }
      prevByte = (predicted - buf[src++]) & 0xff;
      res[i] = prevByte;
    }
  }
  for (let i = posR; i < res.length - 2; i += 3) {
    const c = res[i + 1];
    res[i] += c;
    res[i + 2] += c;
  }
  return res;
}

const int8 = (x) => (x << 24) >> 24;

function filterAudioV3(r, global, buf) {
  const res = new Uint8Array(buf.length);
  const chans = (r[0] ?? 0) >>> 0;
  let src = 0;
  for (let c = 0; c < Math.min(chans, res.length); c++) {
    let prevByte = 0;
    let byteCount = 0;
    const diff = [0, 0, 0, 0, 0, 0, 0];
    const d = [0, 0, 0];
    const k = [0, 0, 0];
    for (let i = c; i < res.length; i += chans) {
      let predicted = (prevByte << 3) + k[0] * d[0] + k[1] * d[1] + k[2] * d[2];
      predicted = int8(predicted >> 3);

      const curByte = int8(buf[src++]);
      predicted -= curByte;
      res[i] = predicted;

      const dd = curByte << 3;
      diff[0] += Math.abs(dd);
      diff[1] += Math.abs(dd - d[0]);
      diff[2] += Math.abs(dd + d[0]);
      diff[3] += Math.abs(dd - d[1]);
      diff[4] += Math.abs(dd + d[1]);
      diff[5] += Math.abs(dd - d[2]);
      diff[6] += Math.abs(dd + d[2]);

      const prevDelta = int8(predicted - prevByte);
      prevByte = predicted;
      d[2] = d[1];
      d[1] = prevDelta - d[0];
      d[0] = prevDelta;

      if ((byteCount & 0x1f) === 0) {
        let min = diff[0];
        diff[0] = 0;
        let n = 0;
        for (let j = 1; j < diff.length; j++) {
          if (diff[j] < min) {
            min = diff[j];
            n = j;
          }
          diff[j] = 0;
        }
        n--;
        if (n >= 0) {
          const m = n >> 1;
          if (n % 2 === 0) {
            if (k[m] >= -16) k[m]--;
          } else if (k[m] < 16) {
            k[m]++;
          }
        }
      }
      byteCount++;
    }
  }
  return res;
}

/** ARM BL targets turned back from absolute to relative. */
export function filterArm(buf, offset) {
  for (let i = 0; buf.length - i > 3; i += 4) {
    if (buf[i + 3] === 0xeb) {
      let n = buf[i] + buf[i + 1] * 0x100 + buf[i + 2] * 0x10000;
      n = (n - Math.floor((offset + i) / 4)) >>> 0;
      buf[i] = n;
      buf[i + 1] = n >>> 8;
      buf[i + 2] = n >>> 16;
    }
  }
  return buf;
}

// The filters known by the CRC-32 and length of their VM code.
const STANDARD_V3_FILTERS = [
  { crc: 0xad576887, len: 53, f: e8FilterV3 },
  { crc: 0x3cd7e57e, len: 57, f: e8e9FilterV3 },
  { crc: 0x3769893f, len: 120, f: itaniumFilterV3 },
  { crc: 0x0e06077d, len: 29, f: deltaFilterV3 },
  { crc: 0x1c2c5dc8, len: 149, f: filterRGBV3 },
  { crc: 0xbc85e701, len: 216, f: filterAudioV3 },
];

/** A filter that runs on the VM, with the global data a program may keep between runs. */
class VMFilter {
  constructor() {
    this.execCount = 0;
    this.global = new Uint8Array(0);
    this.static = new Uint8Array(0);
    this.code = [];
  }

  /** `r` holds the initial registers that were given (missing ones stay as the VM sets them). */
  execute(r, global, buf, offset) {
    if (buf.length > VM_GLOBAL_ADDR) throw errInvalidFilter();
    const v = new VM(buf);

    // register setup
    v.r[3] = VM_GLOBAL_ADDR;
    v.r[4] = buf.length;
    v.r[5] = this.execCount;
    for (let i = 0; i < r.length; i++) if (r[i] !== undefined) v.r[i] = r[i];

    // vm global data memory block
    const vg = v.m.subarray(VM_GLOBAL_ADDR, VM_GLOBAL_ADDR + VM_GLOBAL_SIZE);

    // initialize fixed global memory
    for (let i = 0; i < VM_REGS - 1; i++) wr32(vg, i * 4, v.r[i]);
    wr32(vg, 0x1c, buf.length);
    wr32(vg, 0x24, offset >>> 0);
    wr32(vg, 0x28, Math.floor(offset / 0x100000000));
    wr32(vg, 0x2c, this.execCount);

    // registers
    v.r[6] = offset >>> 0;

    // copy program global memory (the saved global data wins over the new one)
    const g = this.global.length > 0 ? this.global : global;
    const n = Math.min(g.length, VM_GLOBAL_SIZE - VM_FIXED_GLOBAL_SIZE);
    vg.set(g.subarray(0, n), VM_FIXED_GLOBAL_SIZE);
    const s = Math.min(this.static.length, VM_GLOBAL_SIZE - VM_FIXED_GLOBAL_SIZE - n);
    vg.set(this.static.subarray(0, s), VM_FIXED_GLOBAL_SIZE + n);

    v.execute(this.code);

    this.execCount = (this.execCount + 1) >>> 0;

    // global data to be saved for the next run
    let globalSize = rd32(vg, 0x30) >>> 0;
    this.global = new Uint8Array(0);
    if (globalSize > 0) {
      if (globalSize > VM_GLOBAL_SIZE - VM_FIXED_GLOBAL_SIZE) globalSize = VM_GLOBAL_SIZE - VM_FIXED_GLOBAL_SIZE;
      this.global = vg.slice(VM_FIXED_GLOBAL_SIZE, VM_FIXED_GLOBAL_SIZE + globalSize);
    }

    // find program output
    let length = rd32(vg, 0x1c) & VM_MASK;
    let start = rd32(vg, 0x20) & VM_MASK;
    if (start + length > VM_SIZE) {
      start = 0;
      length = 0;
    }
    return v.m.slice(start, start + length);
  }
}

/** A V3 filter function `(r, global, buf, offset) => buf` from its code bytes. */
export function getV3Filter(code) {
  // a known standard filter?
  const c = crc32(0, code);
  for (const f of STANDARD_V3_FILTERS) if (f.crc === c && f.len === code.length) return f.f;

  // a new VM filter
  const f = new VMFilter();
  const r = new RarBitReader(new ArrayReader(code.subarray(1))); // skip the xor check byte

  // static data
  try {
    if (r.readBits(1) > 0) {
      const m = r.readUint32() + 1;
      if (m > VM_GLOBAL_SIZE - VM_FIXED_GLOBAL_SIZE) throw errInvalidFilter();
      f.static = new Uint8Array(m);
      r.readFull(f.static);
    }
  } catch (e) {
    if (e === EOF) throw errInvalidFilter();
    throw e;
  }
  f.code = readCommands(r);
  return (regs, global, buf, offset) => f.execute(regs, global, buf, offset);
}
