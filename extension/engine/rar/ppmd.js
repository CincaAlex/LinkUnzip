// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), ppm_model.go.
//
// The PPMd variant H model with its range decoder and sub-allocator, as RAR 3.x uses it. The Go
// code models memory as an array of 6-byte "states" (symbol, frequency, successor); here those
// are three parallel typed arrays, and a Go *state or []state becomes an index (and a length).
// A context takes two states: the first holds the number of states and the suffix context, the
// second either the only state or the frequency sum and where the states are.

import { failed } from "../errors.js";

const RANGE_BOTTOM = 1 << 15;
const RANGE_TOP = 1 << 24;

const MAX_FREQ = 124;

const INT_BITS = 7;
const PERIOD_BITS = 7;
const BIN_SCALE = 1 << (INT_BITS + PERIOD_BITS);

const N0 = 1;
const N1 = 4;
const N2 = 4;
const N3 = 4;
const N4 = Math.floor((128 + 3 - 1 * N1 - 2 * N2 - 3 * N3) / 4);
const N_INDEXES = N0 + N1 + N2 + N3 + N4;

// Memory is allocated in units of 12 bytes: one context or two states.
const UNIT_SIZE = 12;

const FREE_MARK = -1;

export const errCorruptPPM = () => failed("the compressed data is corrupt (bad PPM data)");

const EXP_ESCAPE = [25, 14, 9, 7, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2, 2];
const INIT_BIN_ESC = [0x3cdd, 0x1f3f, 0x59bf, 0x48f3, 0x64a1, 0x5abc, 0x6632, 0x6051];

const NS2_INDEX = new Uint8Array(256);
const NS2_BS_INDEX = new Uint8Array(256);
const UNITS2_INDEX = new Uint8Array(128 + 1); // number of units in a block -> free list index
const INDEX2_UNITS = new Int32Array(N_INDEXES); // free list index -> units in the block

(() => {
  NS2_BS_INDEX[0] = 2 * 0;
  NS2_BS_INDEX[1] = 2 * 1;
  for (let i = 2; i < 11; i++) NS2_BS_INDEX[i] = 2 * 2;
  for (let i = 11; i < 256; i++) NS2_BS_INDEX[i] = 2 * 3;

  let j = 0;
  let n = 0;
  for (let i = 0; i < 256; i++) {
    NS2_INDEX[i] = n;
    if (j <= 3) {
      n++;
      j = n;
    } else {
      j--;
    }
  }

  let ii = 0;
  let iu = 0;
  let units = 0;
  [N0, N1, N2, N3, N4].forEach((count, i) => {
    for (let k = 0; k < count; k++) {
      units += i;
      INDEX2_UNITS[ii] = units;
      while (iu <= units) {
        UNITS2_INDEX[iu] = ii;
        iu++;
      }
      ii++;
    }
  });
})();

class RangeCoder {
  constructor() {
    this.br = null;
    this.code = 0;
    this.low = 0;
    this.rnge = 0;
  }

  init(br) {
    this.br = br;
    this.low = 0;
    this.rnge = 0xffffffff;
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | br.readByte()) >>> 0;
  }

  currentCount(scale) {
    this.rnge = Math.floor(this.rnge / scale);
    if (this.rnge === 0) throw errCorruptPPM(); // a division by zero in the Go code
    return Math.floor(((this.code - this.low) >>> 0) / this.rnge);
  }

  normalize() {
    for (;;) {
      if ((this.low ^ ((this.low + this.rnge) >>> 0)) >>> 0 >= RANGE_TOP) {
        if (this.rnge >= RANGE_BOTTOM) return;
        this.rnge = -this.low & (RANGE_BOTTOM - 1);
      }
      this.code = ((this.code << 8) | this.br.readByte()) >>> 0;
      this.rnge = (this.rnge << 8) >>> 0;
      this.low = (this.low << 8) >>> 0;
    }
  }

  decode(lowCount, highCount) {
    this.low = (this.low + Math.imul(this.rnge, lowCount)) >>> 0;
    this.rnge = Math.imul(this.rnge, highCount - lowCount) >>> 0;
    this.normalize();
  }
}

class SubAllocator {
  constructor() {
    // memory for allocation is split into two heaps
    this.glueCount = 0;
    this.heap1MaxBytes = 0; // maximum bytes available in heap1
    this.heap1Lo = 0; // heap1 bottom in number of bytes
    this.heap1Hi = 0; // heap1 top in number of bytes
    this.heap2Lo = 0; // heap2 bottom index in states
    this.heap2Hi = 0; // heap2 top index in states
    // Each entry is the state index of a free block; its first state links to the next one.
    this.freeList = new Int32Array(N_INDEXES);
    this.n = 0; // states in use
    this.sym = new Uint8Array(0);
    this.freq = new Uint8Array(0);
    this.succ = new Int32Array(0);
  }

  init(maxMB) {
    const bytes = maxMB * 1048576;
    const heap2Units = Math.floor(bytes / 8 / UNIT_SIZE) * 7;
    this.heap1MaxBytes = bytes - heap2Units * UNIT_SIZE;
    // add one for when bytes are not a multiple of unitSize
    const heap1Units = Math.floor(this.heap1MaxBytes / UNIT_SIZE) + 1;
    // add one unit so the first can be reserved: index zero is the nil pointer
    const n = (1 + heap1Units + heap2Units) * 2;
    if (this.sym.length < n) {
      try {
        this.sym = new Uint8Array(n);
        this.freq = new Uint8Array(n);
        this.succ = new Int32Array(n);
      } catch {
        throw failed(`the PPM model needs ${maxMB} MB, more memory than is available`);
      }
    }
    this.n = n;
  }

  restart() {
    // pad heap1's start by one unit and enough bytes that heap1's end meets heap2's start
    this.heap1Lo = UNIT_SIZE + (UNIT_SIZE - (this.heap1MaxBytes % UNIT_SIZE));
    this.heap1Hi = UNIT_SIZE + (Math.floor(this.heap1MaxBytes / UNIT_SIZE) + 1) * UNIT_SIZE;
    this.heap2Lo = Math.floor(this.heap1Hi / UNIT_SIZE) * 2;
    this.heap2Hi = this.n;
    this.glueCount = 0;
    this.freeList.fill(0);
  }

  copyState(to, from) {
    this.sym[to] = this.sym[from];
    this.freq[to] = this.freq[from];
    this.succ[to] = this.succ[from];
  }

  clearState(i) {
    this.sym[i] = 0;
    this.freq[i] = 0;
    this.succ[i] = 0;
  }

  u16(i) {
    return this.sym[i] | (this.freq[i] << 8);
  }

  setU16(i, n) {
    this.sym[i] = n;
    this.freq[i] = n >> 8;
  }

  /** Put a byte on heap1; returns a successor value pointing just past it (0 when full). */
  pushByte(c) {
    const si = Math.floor(this.heap1Lo / 6); // state index
    const oi = this.heap1Lo % 6; // byte position in the state
    if (oi === 0) this.sym[si] = c;
    else if (oi === 1) this.freq[si] = c;
    else {
      const n = (oi - 2) * 8;
      this.succ[si] = (this.succ[si] & ~(0xff << n)) | (c << n);
    }
    this.heap1Lo++;
    if (this.heap1Lo >= this.heap1Hi) return 0;
    return -this.heap1Lo;
  }

  popByte() {
    this.heap1Lo--;
  }

  /** The byte a negative successor value points at. */
  succByte(i) {
    i = -i;
    const si = Math.floor(i / 6);
    const oi = i % 6;
    if (oi === 0) return this.sym[si];
    if (oi === 1) return this.freq[si];
    return (this.succ[si] >>> ((oi - 2) * 8)) & 0xff;
  }

  removeFreeBlock(i) {
    const n = this.freeList[i];
    if (n !== 0) {
      this.freeList[i] = this.succ[n];
      this.clearState(n);
    }
    return n;
  }

  addFreeBlock(n, i) {
    this.succ[n] = this.freeList[i];
    this.freeList[i] = n;
  }

  freeUnits(n, u) {
    let i = UNITS2_INDEX[u];
    if (u !== INDEX2_UNITS[i]) {
      i--;
      this.addFreeBlock(n, i);
      u -= INDEX2_UNITS[i];
      n += INDEX2_UNITS[i] << 1;
      i = UNITS2_INDEX[u];
    }
    this.addFreeBlock(n, i);
  }

  glueFreeBlocks() {
    const sym = this.sym;
    const freq = this.freq;
    const succ = this.succ;
    let freeIndex = 0;

    for (let i = 0; i < N_INDEXES; i++) {
      let n = this.freeList[i];
      const units = INDEX2_UNITS[i];
      while (n !== 0) {
        succ[n + 1] = freeIndex;
        freeIndex = n;
        const next = succ[n];
        succ[n] = FREE_MARK;
        sym[n] = units & 0xff;
        freq[n] = units >> 8;
        n = next;
      }
      this.freeList[i] = 0;
    }

    for (let i = freeIndex; i !== 0; i = succ[i + 1]) {
      if (succ[i] !== FREE_MARK) continue;
      let u = this.u16(i);
      let j = i + (u << 1);
      while (j < this.n && succ[j] === FREE_MARK) {
        u += this.u16(j);
        if (u > 0xffff) break;
        succ[j] = 0;
        this.setU16(i, u);
        j = i + (u << 1);
      }
    }

    for (let n = freeIndex; n !== 0; n = succ[n + 1]) {
      if (succ[n] !== FREE_MARK) continue;
      succ[n] = 0;
      let u = this.u16(n);
      let m = n;
      while (u > 128) {
        this.addFreeBlock(m, N_INDEXES - 1);
        u -= 128;
        m += 256;
      }
      this.freeUnits(m, u);
    }
  }

  allocUnitsRare(index) {
    if (this.glueCount === 0) {
      this.glueCount = 255;
      this.glueFreeBlocks();
      const n = this.removeFreeBlock(index);
      if (n > 0) return n;
    }
    // try to find a larger free block and split it
    for (let i = index + 1; i < N_INDEXES; i++) {
      const n = this.removeFreeBlock(i);
      if (n > 0) {
        const u = INDEX2_UNITS[i] - INDEX2_UNITS[index];
        this.freeUnits(n + (INDEX2_UNITS[index] << 1), u);
        return n;
      }
    }
    this.glueCount--;

    // try to allocate units from the top of heap1
    const n = this.heap1Hi - INDEX2_UNITS[index] * UNIT_SIZE;
    if (n > this.heap1Lo) {
      this.heap1Hi = n;
      return Math.floor(this.heap1Hi / UNIT_SIZE) * 2;
    }
    return 0;
  }

  allocUnits(i) {
    // a free block?
    const f = this.removeFreeBlock(i);
    if (f > 0) return f;
    // the bottom of heap2?
    const n = INDEX2_UNITS[i] << 1;
    if (this.heap2Lo + n <= this.heap2Hi) {
      const lo = this.heap2Lo;
      this.heap2Lo += n;
      return lo;
    }
    return this.allocUnitsRare(i);
  }

  /** A new context with one state (sym, freq, succ) and the given suffix; 0 when memory is out. */
  newContext(sSym, sFreq, sSucc, suffix) {
    let n;
    if (this.heap2Lo < this.heap2Hi) {
      // allocate from the top of heap2
      this.heap2Hi -= 2;
      n = this.heap2Hi;
    } else if ((n = this.removeFreeBlock(1)) === 0) {
      if ((n = this.allocUnitsRare(1)) === 0) return 0;
    }
    // numStates is the sym field plus one, so a zero there means one state
    this.sym[n] = 0;
    this.freq[n] = 0;
    this.succ[n] = suffix;
    this.sym[n + 1] = sSym;
    this.freq[n + 1] = sFreq;
    this.succ[n + 1] = sSucc;
    return n;
  }

  newContextSize(ns) {
    const c = this.newContext(0, 0, 0, 0);
    this.setNumStates(c, ns);
    const i = UNITS2_INDEX[(ns + 1) >> 1];
    const n = this.allocUnits(i);
    this.setStatesIndex(c, n);
    return c;
  }

  // the number of states is 1..256, so it fits the sym byte as n - 1
  numStates(c) {
    return this.sym[c] + 1;
  }
  setNumStates(c, n) {
    this.sym[c] = n - 1;
  }

  summFreq(c) {
    return this.u16(c + 1);
  }
  setSummFreq(c, n) {
    this.setU16(c + 1, n & 0xffff);
  }
  incSummFreq(c, n) {
    this.setU16(c + 1, (this.u16(c + 1) + n) & 0xffff);
  }

  suffix(c) {
    const s = this.succ[c];
    return s <= 0 ? 0 : s;
  }

  statesIndex(c) {
    return this.succ[c + 1];
  }
  setStatesIndex(c, n) {
    this.succ[c + 1] = n;
  }

  /** Where a context's states start (their number is numStates). */
  statesStart(c) {
    return this.sym[c] !== 0 ? this.succ[c + 1] : c + 1;
  }

  /** Shrink a context's `len` states at `start` down to `size`; returns where they now start. */
  shrinkStates(c, start, len, size) {
    const i1 = UNITS2_INDEX[(len + 1) >> 1];
    const i2 = UNITS2_INDEX[(size + 1) >> 1];
    if (size === 1) {
      // keep the state in the context and free the states block
      const n = this.statesIndex(c);
      this.copyState(c + 1, start);
      start = c + 1;
      this.addFreeBlock(n, i1);
    } else if (i1 !== i2) {
      const n = this.removeFreeBlock(i2);
      if (n > 0) {
        // allocate a new block and copy
        for (let k = 0; k < size; k++) this.copyState(n + k, start + k);
        start = n;
        this.addFreeBlock(this.statesIndex(c), i1);
        this.setStatesIndex(c, n);
      } else {
        // split the current block and free the units not needed
        const m = this.statesIndex(c) + (INDEX2_UNITS[i2] << 1);
        const u = INDEX2_UNITS[i1] - INDEX2_UNITS[i2];
        this.freeUnits(m, u);
      }
    }
    this.setNumStates(c, size);
    return start;
  }

  /** Add room for one more state; returns where the states start, or -1 when memory is out. */
  expandStates(c) {
    let start = this.statesStart(c);
    const ns = this.numStates(c);
    if (ns === 1) {
      const sSym = this.sym[start];
      const sFreq = this.freq[start];
      const sSucc = this.succ[start];
      const n = this.allocUnits(1);
      if (n === 0) return -1;
      this.setStatesIndex(c, n);
      start = n;
      this.sym[n] = sSym;
      this.freq[n] = sFreq;
      this.succ[n] = sSucc;
    } else if ((ns & 1) === 0) {
      const u = ns >> 1;
      const i1 = UNITS2_INDEX[u];
      const i2 = UNITS2_INDEX[u + 1];
      if (i1 !== i2) {
        const n = this.allocUnits(i2);
        if (n === 0) return -1;
        for (let k = 0; k < ns; k++) this.copyState(n + k, start + k);
        this.addFreeBlock(this.statesIndex(c), i1);
        this.setStatesIndex(c, n);
        start = n;
      }
    }
    this.setNumStates(c, ns + 1);
    return start;
  }

  /** The state for `sym` in context c (the last one when there is none, as in the Go code). */
  findState(c, sym) {
    const start = this.statesStart(c);
    const ns = this.numStates(c);
    let i = 0;
    for (; i < ns; i++) if (this.sym[start + i] === sym) return start + i;
    return start + ns - 1;
  }
}

export class Model {
  constructor() {
    this.maxOrder = 0;
    this.orderFall = 0;
    this.initRL = 0;
    this.runLength = 0;
    this.prevSuccess = 0;
    this.escCount = 0;
    this.prevSym = 0;
    this.initEsc = 0;
    this.c = 0;
    this.rc = new RangeCoder();
    this.a = new SubAllocator();
    this.charMask = new Uint8Array(256);
    this.binSumm = new Uint16Array(128 * 64);
    // see2 contexts, 25 x 16: summ, shift, count
    this.seeSumm = new Uint16Array(25 * 16);
    this.seeShift = new Uint8Array(25 * 16);
    this.seeCount = new Uint8Array(25 * 16);
    this.ibuf = new Int32Array(256);
    this.sbuf = new Int32Array(256);
  }

  seeMean(i) {
    if (i < 0) return 1;
    const n = this.seeSumm[i] >> this.seeShift[i];
    if (n === 0) return 1;
    this.seeSumm[i] -= n;
    return n;
  }

  seeUpdate(i) {
    if (i < 0 || this.seeShift[i] >= PERIOD_BITS) return;
    this.seeCount[i]--;
    if (this.seeCount[i] === 0) {
      this.seeSumm[i] += this.seeSumm[i];
      this.seeCount[i] = 3 << this.seeShift[i];
      this.seeShift[i]++;
    }
  }

  restart() {
    const a = this.a;
    this.charMask.fill(0);
    this.escCount = 1;
    this.initRL = this.maxOrder < 12 ? -this.maxOrder - 1 : -12 - 1;
    this.orderFall = this.maxOrder;
    this.runLength = this.initRL;
    this.prevSuccess = 0;

    a.restart();

    this.c = a.newContextSize(256);
    a.setSummFreq(this.c, 257);
    const start = a.statesStart(this.c);
    for (let i = 0; i < 256; i++) {
      a.sym[start + i] = i;
      a.freq[start + i] = 1;
      a.succ[start + i] = 0;
    }

    for (let i = 0; i < 128; i++) {
      for (let j = 0; j < INIT_BIN_ESC.length; j++) {
        const n = (BIN_SCALE - Math.floor(INIT_BIN_ESC[j] / (i + 2))) & 0xffff;
        for (let k = j; k < 64; k += INIT_BIN_ESC.length) this.binSumm[i * 64 + k] = n;
      }
    }

    for (let i = 0; i < 25; i++) {
      for (let j = 0; j < 16; j++) {
        this.seeSumm[i * 16 + j] = (5 * i + 10) << (PERIOD_BITS - 4);
        this.seeShift[i * 16 + j] = PERIOD_BITS - 4;
        this.seeCount[i * 16 + j] = 4;
      }
    }
  }

  init(br, reset, maxOrder, maxMB) {
    this.rc.init(br);
    if (!reset) return;
    this.a.init(maxMB);
    if (maxOrder === 1) throw errCorruptPPM();
    this.maxOrder = maxOrder;
    this.prevSym = 0;
    this.c = 0;
  }

  rescale(c, s) {
    const a = this.a;
    const freq = a.freq;
    if (freq[s] <= MAX_FREQ) return s;

    let summFreq = 0;
    freq[s] += 4;
    let start = a.statesStart(c);
    const ns = a.numStates(c);
    let escFreq = (a.summFreq(c) + 4) & 0xffff;

    for (let i = 0; i < ns; i++) {
      let f = freq[start + i];
      escFreq = (escFreq - f) & 0xffff;
      if (this.orderFall !== 0) f = (f + 1) & 0xff;
      f >>= 1;
      summFreq = (summFreq + f) & 0xffff;
      freq[start + i] = f;

      if (i === 0 || f <= freq[start + i - 1]) continue;
      let j = i - 1;
      while (j > 0 && f > freq[start + j - 1]) j--;
      const tSym = a.sym[start + i];
      const tFreq = freq[start + i];
      const tSucc = a.succ[start + i];
      for (let k = i; k > j; k--) a.copyState(start + k, start + k - 1);
      a.sym[start + j] = tSym;
      freq[start + j] = tFreq;
      a.succ[start + j] = tSucc;
    }

    let i = ns - 1;
    while (freq[start + i] === 0) {
      i--;
      escFreq = (escFreq + 1) & 0xffff;
    }
    if (i !== ns - 1) start = a.shrinkStates(c, start, ns, i + 1);
    s = start;
    if (i === 0) {
      for (;;) {
        freq[s] -= freq[s] >> 1;
        escFreq >>= 1;
        if (escFreq <= 1) return s;
      }
    }
    summFreq = (summFreq + escFreq - (escFreq >> 1)) & 0xffff;
    a.setSummFreq(c, summFreq);
    return s;
  }

  decodeBinSymbol(c) {
    const a = this.a;
    const s = a.statesStart(c);
    const ns = a.numStates(a.suffix(c));
    let i = this.prevSuccess + NS2_BS_INDEX[ns - 1] + ((this.runLength >> 26) & 0x20);
    if (this.prevSym >= 64) i += 8;
    if (a.sym[s] >= 64) i += 2 * 8;
    const bi = (a.freq[s] - 1) * 64 + i;
    if (bi < 0) throw errCorruptPPM();
    const bs = this.binSumm[bi];
    const mean = (bs + (1 << (PERIOD_BITS - 2))) >> PERIOD_BITS;

    if (this.rc.currentCount(BIN_SCALE) < bs) {
      this.rc.decode(0, bs);
      if (a.freq[s] < 128) a.freq[s]++;
      this.binSumm[bi] = bs + (1 << INT_BITS) - mean;
      this.prevSuccess = 1;
      this.runLength++;
      return s;
    }
    this.rc.decode(bs, BIN_SCALE);
    this.binSumm[bi] = bs - mean;
    this.initEsc = EXP_ESCAPE[this.binSumm[bi] >> 10];
    if (this.initEsc === undefined) throw errCorruptPPM(); // an index out of range in the Go code
    this.charMask[a.sym[s]] = this.escCount;
    this.prevSuccess = 0;
    return -1;
  }

  decodeSymbol1(c) {
    const a = this.a;
    const freq = a.freq;
    const start = a.statesStart(c);
    const ns = a.numStates(c);
    const scale = a.summFreq(c);
    // protect against a division by zero
    if (scale === 0) throw errCorruptPPM();
    const count = this.rc.currentCount(scale);
    this.prevSuccess = 0;

    let n = 0;
    for (let i = 0; i < ns; i++) {
      let s = start + i;
      n += freq[s];
      if (n <= count) continue;
      this.rc.decode(n - freq[s], n);
      freq[s] += 4;
      a.setSummFreq(c, scale + 4);
      if (i === 0) {
        if (2 * n > scale) {
          this.prevSuccess = 1;
          this.runLength++;
        }
      } else {
        if (freq[s] <= freq[s - 1]) return s;
        // swap with the state before
        const tSym = a.sym[s];
        const tFreq = freq[s];
        const tSucc = a.succ[s];
        a.copyState(s, s - 1);
        a.sym[s - 1] = tSym;
        freq[s - 1] = tFreq;
        a.succ[s - 1] = tSucc;
        s--;
      }
      return this.rescale(c, s);
    }

    for (let i = 0; i < ns; i++) this.charMask[a.sym[start + i]] = this.escCount;
    this.rc.decode(n, scale);
    return -1;
  }

  makeEscFreq(c, numMasked) {
    const a = this.a;
    const ns = a.numStates(c);
    if (ns === 256) return -1;
    const diff = ns - numMasked;
    let i = this.prevSym >= 64 ? 8 : 0;
    if (diff < a.numStates(a.suffix(c)) - ns) i++;
    if (a.summFreq(c) < 11 * ns) i += 2;
    if (numMasked > diff) i += 4;
    if (diff < 1) throw errCorruptPPM();
    return NS2_INDEX[diff - 1] * 16 + i;
  }

  decodeSymbol2(c, numMasked) {
    const a = this.a;
    const freq = a.freq;
    const see = this.makeEscFreq(c, numMasked);
    let scale = this.seeMean(see);

    let i = 0;
    let hi = 0;
    const start = a.statesStart(c);
    const ns = a.numStates(c);
    const n = ns - numMasked;
    const sl = this.ibuf;
    for (let j = 0; j < n; j++) {
      while (i < ns && this.charMask[a.sym[start + i]] === this.escCount) i++;
      if (i >= ns) throw errCorruptPPM(); // an index out of range in the Go code
      hi += freq[start + i];
      sl[j] = i;
      i++;
    }

    scale += hi;
    const count = this.rc.currentCount(scale);
    if (count >= scale) throw errCorruptPPM();
    if (count >= hi) {
      this.rc.decode(hi, scale);
      if (see >= 0) this.seeSumm[see] += scale;
      for (let j = 0; j < n; j++) this.charMask[a.sym[start + sl[j]]] = this.escCount;
      return -1;
    }

    hi = freq[start + sl[0]];
    let k = 0;
    while (hi <= count) {
      k++;
      hi += freq[start + sl[k]];
    }
    const s = start + sl[k];
    this.rc.decode(hi - freq[s], hi);
    this.seeUpdate(see);
    this.escCount = (this.escCount + 1) & 0xff;
    this.runLength = this.initRL;
    freq[s] += 4;
    a.incSummFreq(c, 4);
    return this.rescale(c, s);
  }

  createSuccessors(c, s, ss) {
    const a = this.a;
    const sl = this.sbuf;
    let nsl = 0;
    if (this.orderFall !== 0) sl[nsl++] = s;

    for (let suff = a.suffix(c); suff > 0; suff = a.suffix(c)) {
      c = suff;
      if (ss < 0) ss = a.findState(c, a.sym[s]);
      if (a.succ[ss] !== a.succ[s]) {
        c = a.succ[ss] <= 0 ? 0 : a.succ[ss];
        break;
      }
      if (nsl >= sl.length) throw errCorruptPPM();
      sl[nsl++] = ss;
      ss = -1;
    }
    if (nsl === 0) return c;

    const upSym = a.succByte(a.succ[s]);
    const upSucc = a.succ[s] - 1; // the next byte's address
    let upFreq;
    const ns = a.numStates(c);
    if (ns > 1) {
      const s2 = a.findState(c, upSym);
      const cf = (a.freq[s2] - 1) & 0xffff;
      const s0 = (a.summFreq(c) - ns - cf) & 0xffff;
      if (((2 * cf) & 0xffff) <= s0) {
        upFreq = ((5 * cf) & 0xffff) > s0 ? 2 : 1;
      } else {
        const d = (2 * s0) & 0xffff;
        if (d === 0) throw errCorruptPPM(); // a division by zero in the Go code
        upFreq = (1 + Math.floor(((2 * cf + 3 * s0 - 1) & 0xffff) / d)) & 0xff;
      }
    } else {
      upFreq = a.freq[a.statesStart(c)];
    }

    for (let i = nsl - 1; i >= 0; i--) {
      c = a.newContext(upSym, upFreq, upSucc, c);
      if (c === 0) return 0;
      a.succ[sl[i]] = c;
    }
    return c;
  }

  update(minC, maxC, s) {
    const a = this.a;
    const freq = a.freq;
    if (this.orderFall === 0 && a.succ[s] > 0) return a.succ[s];

    if (this.escCount === 0) {
      this.escCount = 1;
      this.charMask.fill(0);
    }

    let ss = -1; // the matching state in minC's suffix
    if (freq[s] < MAX_FREQ / 4 && a.suffix(minC) > 0) {
      const c = a.suffix(minC);
      const start = a.statesStart(c);
      const ns = a.numStates(c);
      let i = 0;
      if (ns > 1) {
        while (a.sym[start + i] !== a.sym[s]) {
          i++;
          if (i >= ns) throw errCorruptPPM();
        }
        if (i > 0 && freq[start + i] >= freq[start + i - 1]) {
          const tSym = a.sym[start + i];
          const tFreq = freq[start + i];
          const tSucc = a.succ[start + i];
          a.copyState(start + i, start + i - 1);
          a.sym[start + i - 1] = tSym;
          freq[start + i - 1] = tFreq;
          a.succ[start + i - 1] = tSucc;
          i--;
        }
        if (freq[start + i] < MAX_FREQ - 9) {
          freq[start + i] += 2;
          a.incSummFreq(c, 2);
        }
      } else if (freq[start] < 32) {
        freq[start]++;
      }
      ss = start + i; // for createSuccessors
    }

    if (this.orderFall === 0) {
      minC = this.createSuccessors(minC, s, ss);
      a.succ[s] = minC;
      return minC;
    }

    let succ = a.pushByte(a.sym[s]);
    if (succ === 0) return 0;

    let newC;
    if (a.succ[s] === 0) {
      a.succ[s] = succ;
      newC = minC;
    } else {
      if (a.succ[s] > 0) {
        newC = a.succ[s];
      } else {
        newC = this.createSuccessors(minC, s, ss);
        if (newC === 0) return 0;
      }
      this.orderFall--;
      if (this.orderFall === 0) {
        succ = newC;
        if (maxC !== minC) a.popByte();
      }
    }

    const n = a.numStates(minC);
    const s0 = a.summFreq(minC) - n - ((freq[s] - 1) & 0xff);
    for (let c = maxC; c !== minC; c = a.suffix(c)) {
      let summFreq;
      const start = a.expandStates(c);
      if (start < 0) return 0;
      const ns = a.numStates(c) - 1;
      if (ns !== 1) {
        summFreq = a.summFreq(c);
        if (4 * ns <= n && summFreq <= 8 * ns) summFreq += 2;
        if (2 * ns < n) summFreq++;
      } else {
        const p = start;
        if (freq[p] < MAX_FREQ / 4 - 1) freq[p] += freq[p];
        else freq[p] = MAX_FREQ - 4;
        summFreq = freq[p] + this.initEsc;
        if (n > 3) summFreq++;
      }
      summFreq &= 0xffff;

      const cf = 2 * freq[s] * ((summFreq + 6) & 0xffff);
      const sf = s0 + summFreq;
      let f;
      if (cf >= 6 * sf) {
        if (cf >= 15 * sf) f = 7;
        else if (cf >= 12 * sf) f = 6;
        else if (cf >= 9 * sf) f = 5;
        else f = 4;
        summFreq += f;
      } else {
        if (cf >= 4 * sf) f = 3;
        else if (cf > sf) f = 2;
        else f = 1;
        summFreq += 3;
      }
      const last = start + ns;
      a.sym[last] = a.sym[s];
      freq[last] = f;
      a.succ[last] = succ;
      a.setSummFreq(c, summFreq);
    }
    return newC;
  }

  /** The next decoded byte. */
  readByte() {
    const a = this.a;
    if (this.c === 0) this.restart();
    let minC = this.c;
    const maxC = minC;
    let s = a.numStates(minC) === 1 ? this.decodeBinSymbol(minC) : this.decodeSymbol1(minC);
    while (s < 0) {
      const n = a.numStates(minC);
      do {
        this.orderFall++;
        minC = a.suffix(minC);
        if (minC <= 0) throw errCorruptPPM();
      } while (a.numStates(minC) === n);
      s = this.decodeSymbol2(minC, n);
    }
    const sym = a.sym[s];
    this.c = this.update(minC, maxC, s);
    this.prevSym = sym;
    return sym;
  }
}
