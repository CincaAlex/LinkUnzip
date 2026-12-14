// PPMd variant H (PPMdH): the context model, and the decoder 7z uses (method 030401, "Ppmd7z":
// PPMdH with the 7z range coder). Ported from the LZMA SDK's C/Ppmd7.c and C/Ppmd7Dec.c (public
// domain, Igor Pavlov), which are based on PPMd var.H (2001) by Dmitry Shkarin (public domain).
//
// The model (`Ppmd7Model`) and the range decoder are kept apart because RAR 3.x uses the same
// model with its own range coder ("Ppmd7a" in Ppmd7Dec.c of older SDKs): a decoder for that only
// needs another `decodeSymbol` on top of the same model.
//
// The model lives in one byte array, as in the C code: records are reached through offsets into
// it. Contexts are 12 bytes (NumStats u16, SummFreq u16 or a one-symbol State, Stats u32,
// Suffix u32) and States 6 bytes (Symbol, Freq, Successor as two u16 halves). Units are 4-byte
// aligned, so 16- and 32-bit views of the same buffer reach the fields directly.
//
// Interface, as in lzma.js:
//
//   const d = createPpmdDecoder(props, { unpackSize });  // props: order (1 byte), memory size (u32)
//   d.push(chunk, final) -> Uint8Array[]
//
// The model memory (up to 2 GiB) is only allocated when the first data arrives.

import { failed } from "../errors.js";

const corrupt = (why) => failed(`the compressed data is corrupt (${why})`);
const expands = (size) => failed(`the data expands beyond the ${size} bytes declared for it (zip bomb or corrupt archive)`);

export const PPMD7_MIN_ORDER = 2;
export const PPMD7_MAX_ORDER = 64;
export const PPMD7_MIN_MEM_SIZE = 1 << 11;
export const PPMD7_MAX_MEM_ALLOWED = 2 ** 31; // ours: refuse more than 2 GiB

const MAX_FREQ = 124;
const UNIT_SIZE = 12;
const NUM_INDEXES = 38; // 4 + 4 + 4 + 26
const BIN_SCALE = 1 << 14;
const PERIOD_BITS = 7;
const DUMMY_SEE = 25 * 16;

export const SYM_END = -1;
export const SYM_ERROR = -2;

const EXP_ESCAPE = new Uint8Array([25, 14, 9, 7, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2, 2]);
const INIT_BIN_ESC = [0x3cdd, 0x1f3f, 0x59bf, 0x48f3, 0x64a1, 0x5abc, 0x6632, 0x6051];

// Fixed tables (Ppmd7_Construct)
const I2U = new Uint8Array(NUM_INDEXES);
const U2I = new Uint8Array(128);
const NS2BS = new Uint8Array(256);
const NS2INDX = new Uint8Array(256);
{
  let k = 0;
  for (let i = 0; i < NUM_INDEXES; i++) {
    let step = i >= 12 ? 4 : (i >>> 2) + 1;
    do U2I[k++] = i;
    while (--step);
    I2U[i] = k;
  }
  NS2BS[0] = 0;
  NS2BS[1] = 2;
  NS2BS.fill(4, 2, 11);
  NS2BS.fill(6, 11);
  let i = 0;
  for (; i < 3; i++) NS2INDX[i] = i;
  for (let m = i, n = 1; i < 256; i++) {
    NS2INDX[i] = m;
    if (--n === 0) n = ++m - 2;
  }
}

const u2i = (nu) => U2I[nu - 1];

/** The PPMdH model: memory, allocator, statistics, and the update steps shared by all coders. */
export class Ppmd7Model {
  constructor(memSize) {
    this.size = memSize;
    this.alignOffset = (4 - memSize) & 3;
    const total = this.alignOffset + memSize + 16;
    let buf;
    try {
      buf = new ArrayBuffer(total);
    } catch {
      throw failed(`not enough memory for a PPMd model of ${memSize} bytes`);
    }
    this.m8 = new Uint8Array(buf);
    this.m16 = new Uint16Array(buf);
    this.m32 = new Uint32Array(buf);
    this.freeList = new Uint32Array(NUM_INDEXES);
    this.binSumm = new Uint16Array(128 * 64);
    this.seeSumm = new Uint16Array(25 * 16 + 1);
    this.seeShift = new Uint8Array(25 * 16 + 1);
    this.seeCount = new Uint8Array(25 * 16 + 1);
    this.ps = new Int32Array(PPMD7_MAX_ORDER + 1);
    this.minContext = 0;
    this.maxContext = 0;
    this.foundState = 0;
    this.orderFall = 0;
    this.initEsc = 0;
    this.prevSuccess = 0;
    this.maxOrder = 0;
    this.hiBitsFlag = 0;
    this.runLength = 0;
    this.initRL = 0;
    this.glueCount = 0;
    this.text = 0;
    this.unitsStart = 0;
    this.loUnit = 0;
    this.hiUnit = 0;
    this.escFreq = 0; // second result of makeEscFreq
  }

  init(maxOrder) {
    this.maxOrder = maxOrder;
    this.restartModel();
  }

  // ---- record fields ----
  numStats(c) {
    return this.m16[c >>> 1];
  }
  summFreq(c) {
    return this.m16[(c + 2) >>> 1];
  }
  stats(c) {
    return this.m32[(c + 4) >>> 2];
  }
  suffix(c) {
    return this.m32[(c + 8) >>> 2];
  }
  successor(s) {
    return (this.m16[(s + 2) >>> 1] | (this.m16[(s + 4) >>> 1] << 16)) >>> 0;
  }
  setSuccessor(s, v) {
    this.m16[(s + 2) >>> 1] = v;
    this.m16[(s + 4) >>> 1] = v >>> 16;
  }
  /** Swaps the 6-byte states at `a` and `b`. */
  swapStates(a, b) {
    const m16 = this.m16;
    const a1 = a >>> 1;
    const b1 = b >>> 1;
    for (let k = 0; k < 3; k++) {
      const t = m16[a1 + k];
      m16[a1 + k] = m16[b1 + k];
      m16[b1 + k] = t;
    }
  }
  copyState(dst, src) {
    const m16 = this.m16;
    m16[dst >>> 1] = m16[src >>> 1];
    m16[(dst >>> 1) + 1] = m16[(src >>> 1) + 1];
    m16[(dst >>> 1) + 2] = m16[(src >>> 1) + 2];
  }

  // ---- allocator ----
  insertNode(node, indx) {
    this.m32[node >>> 2] = this.freeList[indx];
    this.freeList[indx] = node;
  }
  removeNode(indx) {
    const node = this.freeList[indx];
    this.freeList[indx] = this.m32[node >>> 2];
    return node;
  }
  splitBlock(ptr, oldIndx, newIndx) {
    const nu = I2U[oldIndx] - I2U[newIndx];
    ptr += I2U[newIndx] * UNIT_SIZE;
    let i = u2i(nu);
    if (I2U[i] !== nu) {
      const k = I2U[--i];
      this.insertNode(ptr + k * UNIT_SIZE, nu - k - 1);
    }
    this.insertNode(ptr, i);
  }

  glueFreeBlocks() {
    const m16 = this.m16;
    const m32 = this.m32;
    const freeList = this.freeList;
    let n = 0;
    this.glueCount = 255;
    // a guard node at LoUnit stops the gluing
    if (this.loUnit !== this.hiUnit) m16[this.loUnit >>> 1] = 1;
    // one list of all free blocks: Stamp 0, NU, Next
    for (let i = 0; i < NUM_INDEXES; i++) {
      const nu = I2U[i];
      let next = freeList[i];
      freeList[i] = 0;
      while (next !== 0) {
        const un = next;
        next = m32[un >>> 2];
        m16[un >>> 1] = 0;
        m16[(un + 2) >>> 1] = nu;
        m32[(un + 4) >>> 2] = n;
        n = un;
      }
    }
    let head = n;
    // glue neighbours (-1 stands for `head` as the link to update)
    let prev = -1;
    while (n) {
      const node = n;
      let nu = m16[(node + 2) >>> 1];
      n = m32[(node + 4) >>> 2];
      if (nu === 0) {
        if (prev < 0) head = n;
        else m32[prev >>> 2] = n;
        continue;
      }
      prev = node + 4;
      for (;;) {
        const node2 = node + nu * UNIT_SIZE;
        nu += m16[(node2 + 2) >>> 1];
        if (m16[node2 >>> 1] !== 0 || nu >= 0x10000) break;
        m16[(node + 2) >>> 1] = nu;
        m16[(node2 + 2) >>> 1] = 0;
      }
    }
    // refill the free lists
    for (n = head; n !== 0; ) {
      let node = n;
      let nu = m16[(node + 2) >>> 1];
      n = m32[(node + 4) >>> 2];
      if (nu === 0) continue;
      for (; nu > 128; nu -= 128, node += 128 * UNIT_SIZE) this.insertNode(node, NUM_INDEXES - 1);
      let i = u2i(nu);
      if (I2U[i] !== nu) {
        const k = I2U[--i];
        this.insertNode(node + k * UNIT_SIZE, nu - k - 1);
      }
      this.insertNode(node, i);
    }
  }

  allocUnitsRare(indx) {
    if (this.glueCount === 0) {
      this.glueFreeBlocks();
      if (this.freeList[indx] !== 0) return this.removeNode(indx);
    }
    let i = indx;
    do {
      if (++i === NUM_INDEXES) {
        const numBytes = I2U[indx] * UNIT_SIZE;
        const us = this.unitsStart;
        this.glueCount--;
        return us - this.text > numBytes ? (this.unitsStart = us - numBytes) : 0;
      }
    } while (this.freeList[i] === 0);
    const block = this.removeNode(i);
    this.splitBlock(block, i, indx);
    return block;
  }

  allocUnits(indx) {
    if (this.freeList[indx] !== 0) return this.removeNode(indx);
    const numBytes = I2U[indx] * UNIT_SIZE;
    const lo = this.loUnit;
    if (this.hiUnit - lo >= numBytes) {
      this.loUnit = lo + numBytes;
      return lo;
    }
    return this.allocUnitsRare(indx);
  }

  // ---- model ----
  restartModel() {
    const m8 = this.m8;
    const m16 = this.m16;
    const m32 = this.m32;
    this.freeList.fill(0);
    this.text = this.alignOffset;
    this.hiUnit = this.text + this.size;
    this.loUnit = this.unitsStart = this.hiUnit - Math.floor(this.size / 8 / UNIT_SIZE) * 7 * UNIT_SIZE;
    this.glueCount = 0;
    this.orderFall = this.maxOrder;
    this.runLength = this.initRL = -(this.maxOrder < 12 ? this.maxOrder : 12) - 1;
    this.prevSuccess = 0;

    this.hiUnit -= UNIT_SIZE;
    const mc = this.hiUnit;
    let s = this.loUnit;
    this.loUnit += (256 / 2) * UNIT_SIZE;
    this.maxContext = this.minContext = mc;
    this.foundState = s;
    m16[mc >>> 1] = 256;
    m16[(mc + 2) >>> 1] = 256 + 1;
    m32[(mc + 4) >>> 2] = s;
    m32[(mc + 8) >>> 2] = 0;
    for (let i = 0; i < 256; i++, s += 6) {
      m8[s] = i;
      m8[s + 1] = 1;
      m16[(s + 2) >>> 1] = 0;
      m16[(s + 4) >>> 1] = 0;
    }

    for (let i = 0; i < 128; i++) {
      for (let k = 0; k < 8; k++) {
        const val = BIN_SCALE - Math.floor(INIT_BIN_ESC[k] / (i + 2));
        for (let m = 0; m < 64; m += 8) this.binSumm[i * 64 + k + m] = val;
      }
    }
    for (let i = 0; i < 25; i++) {
      const summ = (5 * i + 10) << (PERIOD_BITS - 4);
      for (let k = 0; k < 16; k++) {
        this.seeSumm[i * 16 + k] = summ;
        this.seeShift[i * 16 + k] = PERIOD_BITS - 4;
        this.seeCount[i * 16 + k] = 4;
      }
    }
    this.seeSumm[DUMMY_SEE] = 0;
    this.seeShift[DUMMY_SEE] = PERIOD_BITS;
    this.seeCount[DUMMY_SEE] = 64;
  }

  /** Makes real context records for a raw successor; returns 0 when memory runs out. */
  createSuccessors() {
    const m8 = this.m8;
    const m16 = this.m16;
    const m32 = this.m32;
    const ps = this.ps;
    let c = this.minContext;
    let upBranch = this.successor(this.foundState);
    let numPs = 0;
    if (this.orderFall !== 0) ps[numPs++] = this.foundState;
    while (m32[(c + 8) >>> 2]) {
      c = m32[(c + 8) >>> 2];
      let s;
      if (m16[c >>> 1] !== 1) {
        const sym = m8[this.foundState];
        for (s = m32[(c + 4) >>> 2]; m8[s] !== sym; s += 6);
      } else {
        s = c + 2;
      }
      const successor = this.successor(s);
      if (successor !== upBranch) {
        c = successor;
        if (numPs === 0) return c;
        break;
      }
      if (numPs > PPMD7_MAX_ORDER) return 0;
      ps[numPs++] = s;
    }

    const newSym = m8[upBranch];
    upBranch++;
    let newFreq;
    if (m16[c >>> 1] === 1) {
      newFreq = m8[c + 3];
    } else {
      let s;
      for (s = m32[(c + 4) >>> 2]; m8[s] !== newSym; s += 6);
      const cf = m8[s + 1] - 1;
      const s0 = (m16[(c + 2) >>> 1] - m16[c >>> 1] - cf) >>> 0;
      newFreq = 1 + (2 * cf <= s0 ? (5 * cf > s0 ? 1 : 0) : Math.floor((2 * cf + s0 - 1) / (2 * s0)) + 1);
    }

    do {
      let c1;
      if (this.hiUnit !== this.loUnit) {
        c1 = this.hiUnit -= UNIT_SIZE;
      } else if (this.freeList[0] !== 0) {
        c1 = this.removeNode(0);
      } else {
        c1 = this.allocUnitsRare(0);
        if (!c1) return 0;
      }
      m16[c1 >>> 1] = 1;
      m8[c1 + 2] = newSym;
      m8[c1 + 3] = newFreq;
      this.setSuccessor(c1 + 2, upBranch);
      m32[(c1 + 8) >>> 2] = c;
      this.setSuccessor(ps[--numPs], c1);
      c = c1;
    } while (numPs !== 0);
    return c;
  }

  updateModel() {
    const m8 = this.m8;
    const m16 = this.m16;
    const m32 = this.m32;
    const fs = this.foundState;
    const fsSym = m8[fs];

    if (m8[fs + 1] < MAX_FREQ / 4 && m32[(this.minContext + 8) >>> 2] !== 0) {
      // update the symbol's frequency in the suffix context
      const c = m32[(this.minContext + 8) >>> 2];
      if (m16[c >>> 1] === 1) {
        const s = c + 2;
        if (m8[s + 1] < 32) m8[s + 1]++;
      } else {
        let s = m32[(c + 4) >>> 2];
        if (m8[s] !== fsSym) {
          do s += 6;
          while (m8[s] !== fsSym);
          if (m8[s + 1] >= m8[s - 6 + 1]) {
            this.swapStates(s, s - 6);
            s -= 6;
          }
        }
        if (m8[s + 1] < MAX_FREQ - 9) {
          m8[s + 1] += 2;
          m16[(c + 2) >>> 1] += 2;
        }
      }
    }

    if (this.orderFall === 0) {
      // max order context: the found state's successor is a raw one
      this.maxContext = this.minContext = this.createSuccessors();
      if (!this.minContext) {
        this.restartModel();
        return;
      }
      this.setSuccessor(this.foundState, this.minContext);
      return;
    }

    m8[this.text++] = fsSym;
    if (this.text >= this.unitsStart) {
      this.restartModel();
      return;
    }
    let maxSuccessor = this.text;
    let minSuccessor = this.successor(fs);

    if (minSuccessor) {
      if (minSuccessor <= maxSuccessor) {
        const cs = this.createSuccessors();
        if (!cs) {
          this.restartModel();
          return;
        }
        minSuccessor = cs;
      }
      if (--this.orderFall === 0) {
        maxSuccessor = minSuccessor;
        if (this.maxContext !== this.minContext) this.text--;
      }
    } else {
      this.setSuccessor(fs, maxSuccessor);
      minSuccessor = this.minContext;
    }

    const mc = this.minContext;
    let c = this.maxContext;
    this.maxContext = this.minContext = minSuccessor;
    if (c === mc) return;

    const ns = m16[mc >>> 1];
    const fsFreq = m8[fs + 1];
    const s0 = (m16[(mc + 2) >>> 1] - ns - (fsFreq - 1)) >>> 0;
    do {
      const ns1 = m16[c >>> 1];
      let sum;
      if (ns1 !== 1) {
        if ((ns1 & 1) === 0) {
          // the stats vector is full: move it to a block one unit larger
          const oldNU = ns1 >>> 1;
          const i = u2i(oldNU);
          if (i !== u2i(oldNU + 1)) {
            const ptr = this.allocUnits(i + 1);
            if (!ptr) {
              this.restartModel();
              return;
            }
            const oldPtr = m32[(c + 4) >>> 2];
            m8.copyWithin(ptr, oldPtr, oldPtr + oldNU * UNIT_SIZE);
            this.insertNode(oldPtr, i);
            m32[(c + 4) >>> 2] = ptr;
          }
        }
        sum = m16[(c + 2) >>> 1];
        sum += (2 * ns1 < ns ? 1 : 0) + 2 * ((4 * ns1 <= ns ? 1 : 0) & (sum <= 8 * ns1 ? 1 : 0));
      } else {
        // a one-symbol context becomes a two-symbol one
        const s = this.allocUnits(0);
        if (!s) {
          this.restartModel();
          return;
        }
        let freq = m8[c + 3];
        m8[s] = m8[c + 2];
        m16[(s + 2) >>> 1] = m16[(c + 4) >>> 1];
        m16[(s + 4) >>> 1] = m16[(c + 6) >>> 1];
        m32[(c + 4) >>> 2] = s;
        if (freq < MAX_FREQ / 4 - 1) freq <<= 1;
        else freq = MAX_FREQ - 4;
        m8[s + 1] = freq;
        sum = freq + this.initEsc + (ns > 3 ? 1 : 0);
      }
      const s = m32[(c + 4) >>> 2] + ns1 * 6;
      let cf = 2 * (sum + 6) * fsFreq;
      const sf = s0 + sum;
      m8[s] = fsSym;
      m16[c >>> 1] = ns1 + 1;
      this.setSuccessor(s, maxSuccessor);
      if (cf < 6 * sf) {
        cf = 1 + (cf > sf ? 1 : 0) + (cf >= 4 * sf ? 1 : 0);
        sum += 3;
      } else {
        cf = 4 + (cf >= 9 * sf ? 1 : 0) + (cf >= 12 * sf ? 1 : 0) + (cf >= 15 * sf ? 1 : 0);
        sum += cf;
      }
      m16[(c + 2) >>> 1] = sum;
      m8[s + 1] = cf;
      c = m32[(c + 8) >>> 2];
    } while (c !== mc);
  }

  rescale() {
    const m8 = this.m8;
    const m16 = this.m16;
    const m32 = this.m32;
    const mc = this.minContext;
    const stats = m32[(mc + 4) >>> 2];
    let s = this.foundState;
    // move the found state to the front
    if (s !== stats) {
      const t0 = m16[s >>> 1];
      const t1 = m16[(s >>> 1) + 1];
      const t2 = m16[(s >>> 1) + 2];
      do {
        this.copyState(s, s - 6);
        s -= 6;
      } while (s !== stats);
      m16[s >>> 1] = t0;
      m16[(s >>> 1) + 1] = t1;
      m16[(s >>> 1) + 2] = t2;
    }
    let sumFreq = m8[s + 1];
    let escFreq = m16[(mc + 2) >>> 1] - sumFreq;
    const adder = this.orderFall !== 0 ? 1 : 0;
    sumFreq = (sumFreq + 4 + adder) >>> 1;
    let i = m16[mc >>> 1] - 1;
    m8[s + 1] = sumFreq;
    do {
      s += 6;
      let freq = m8[s + 1];
      escFreq -= freq;
      freq = (freq + adder) >>> 1;
      sumFreq += freq;
      m8[s + 1] = freq;
      if (freq > m8[s - 6 + 1]) {
        const t0 = m16[s >>> 1];
        const t1 = m16[(s >>> 1) + 1];
        const t2 = m16[(s >>> 1) + 2];
        let s1 = s;
        do {
          this.copyState(s1, s1 - 6);
          s1 -= 6;
        } while (s1 !== stats && freq > m8[s1 - 6 + 1]);
        m16[s1 >>> 1] = t0;
        m16[(s1 >>> 1) + 1] = t1;
        m16[(s1 >>> 1) + 2] = t2;
      }
    } while (--i);

    if (m8[s + 1] === 0) {
      // drop the symbols whose frequency fell to 0
      i = 0;
      do i++;
      while (m8[(s -= 6) + 1] === 0);
      escFreq += i;
      const numStats = m16[mc >>> 1];
      const numStatsNew = numStats - i;
      m16[mc >>> 1] = numStatsNew;
      const n0 = (numStats + 1) >>> 1;
      if (numStatsNew === 1) {
        let freq = m8[stats + 1];
        do {
          escFreq >>>= 1;
          freq = (freq + 1) >>> 1;
        } while (escFreq > 1);
        s = mc + 2;
        this.copyState(s, stats);
        m8[s + 1] = freq;
        this.foundState = s;
        this.insertNode(stats, u2i(n0));
        return;
      }
      const n1 = (numStatsNew + 1) >>> 1;
      if (n0 !== n1) {
        const i0 = u2i(n0);
        const i1 = u2i(n1);
        if (i0 !== i1) {
          if (this.freeList[i1] !== 0) {
            const ptr = this.removeNode(i1);
            m32[(mc + 4) >>> 2] = ptr;
            m8.copyWithin(ptr, stats, stats + n1 * UNIT_SIZE);
            this.insertNode(stats, i0);
          } else {
            this.splitBlock(stats, i0, i1);
          }
        }
      }
    }
    m16[(mc + 2) >>> 1] = sumFreq + escFreq - (escFreq >>> 1);
    this.foundState = m32[(mc + 4) >>> 2];
  }

  /** The SEE context for an escape from MinContext; sets `this.escFreq` and returns its index. */
  makeEscFreq(numMasked) {
    const mc = this.minContext;
    const numStats = this.m16[mc >>> 1];
    if (numStats === 256) {
      this.escFreq = 1;
      return DUMMY_SEE;
    }
    const nonMasked = numStats - numMasked;
    const see =
      NS2INDX[nonMasked - 1] * 16 +
      (nonMasked < ((this.m16[this.suffix(mc) >>> 1] - numStats) >>> 0) ? 1 : 0) +
      2 * (this.m16[(mc + 2) >>> 1] < 11 * numStats ? 1 : 0) +
      4 * (numMasked > nonMasked ? 1 : 0) +
      this.hiBitsFlag;
    const summ = this.seeSumm[see];
    const r = summ >>> this.seeShift[see];
    this.seeSumm[see] = summ - r;
    this.escFreq = r + (r === 0 ? 1 : 0);
    return see;
  }

  seeUpdate(see) {
    if (this.seeShift[see] < PERIOD_BITS && --this.seeCount[see] === 0) {
      this.seeSumm[see] <<= 1;
      this.seeCount[see] = 3 << this.seeShift[see]++;
    }
  }

  /** Index into binSumm for the one-symbol MinContext (also sets hiBitsFlag). */
  binSummIndex() {
    const m8 = this.m8;
    const mc = this.minContext;
    const sym = m8[mc + 2];
    this.hiBitsFlag = ((m8[this.foundState] + 0xc0) >>> 5) & 8;
    return (
      (m8[mc + 3] - 1) * 64 +
      this.prevSuccess +
      ((this.runLength >> 26) & 0x20) +
      NS2BS[this.m16[this.suffix(mc) >>> 1] - 1] +
      (((sym + 0xc0) >>> 4) & 16) +
      this.hiBitsFlag
    );
  }

  nextContext() {
    const c = this.successor(this.foundState);
    if (this.orderFall === 0 && c > this.text) this.maxContext = this.minContext = c;
    else this.updateModel();
  }

  update1() {
    const m8 = this.m8;
    let s = this.foundState;
    const freq = m8[s + 1] + 4;
    this.m16[(this.minContext + 2) >>> 1] += 4;
    m8[s + 1] = freq;
    if (freq > m8[s - 6 + 1]) {
      this.swapStates(s, s - 6);
      this.foundState = s -= 6;
      if (freq > MAX_FREQ) this.rescale();
    }
    this.nextContext();
  }

  update1_0() {
    const m8 = this.m8;
    const s = this.foundState;
    const mc = this.minContext;
    let freq = m8[s + 1];
    const summFreq = this.m16[(mc + 2) >>> 1];
    this.prevSuccess = 2 * freq > summFreq ? 1 : 0;
    this.runLength = (this.runLength + this.prevSuccess) | 0;
    this.m16[(mc + 2) >>> 1] = summFreq + 4;
    freq += 4;
    m8[s + 1] = freq;
    if (freq > MAX_FREQ) this.rescale();
    this.nextContext();
  }

  update2() {
    const m8 = this.m8;
    const s = this.foundState;
    const freq = m8[s + 1] + 4;
    this.runLength = this.initRL;
    this.m16[(this.minContext + 2) >>> 1] += 4;
    m8[s + 1] = freq;
    if (freq > MAX_FREQ) this.rescale();
    this.updateModel();
  }

  /** After a binary context decoded its symbol (Ppmd7_UpdateBin). */
  updateBin() {
    const m8 = this.m8;
    const s = this.foundState;
    const freq = m8[s + 1];
    m8[s + 1] = freq + (freq < 128 ? 1 : 0);
    this.prevSuccess = 1;
    this.runLength = (this.runLength + 1) | 0;
    this.nextContext();
  }
}

const TOP = 1 << 24;

/**
 * The 7z range decoder over a byte array. `inp`/`ip` are set by the caller; reads past the end
 * give 0 and the caller checks `ip` afterwards.
 */
export class Ppmd7zRangeDecoder {
  constructor() {
    this.range = 0;
    this.code = 0;
    this.inp = new Uint8Array(0);
    this.ip = 0;
  }

  init() {
    const inp = this.inp;
    this.code = 0;
    this.range = 0xffffffff;
    if (inp[this.ip++] !== 0) return false;
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | inp[this.ip++]) >>> 0;
    return this.code < 0xffffffff;
  }

  /** Two normalization steps (RC_NORM in Ppmd7Dec.c). */
  norm() {
    if (this.range < TOP) {
      this.code = ((this.code << 8) | this.inp[this.ip++]) >>> 0;
      this.range = (this.range << 8) >>> 0;
      if (this.range < TOP) {
        this.code = ((this.code << 8) | this.inp[this.ip++]) >>> 0;
        this.range = (this.range << 8) >>> 0;
      }
    }
  }

  /** Divides the range by `total` and returns the count the code falls on (-1 when broken). */
  threshold(total) {
    this.range = Math.floor(this.range / total);
    if (this.range === 0) return -1;
    return Math.floor(this.code / this.range);
  }

  decode(start, size) {
    this.code = (this.code - start * this.range) >>> 0;
    this.range = (this.range * size) >>> 0;
  }

  decodeFinal(start, size) {
    this.decode(start, size);
    this.norm();
  }
}

/** One symbol with the 7z range coder (Ppmd7z_DecodeSymbol): a byte, SYM_END or SYM_ERROR. */
export function decodeSymbol7z(p, rc, charMask) {
  const m8 = p.m8;
  const m16 = p.m16;
  const m32 = p.m32;
  let mc = p.minContext;
  if (m16[mc >>> 1] !== 1) {
    let s = m32[(mc + 4) >>> 2];
    const summFreq = m16[(mc + 2) >>> 1];
    let count = rc.threshold(summFreq);
    if (count < 0) return SYM_ERROR;
    let hiCnt = count;
    if ((count -= m8[s + 1]) < 0) {
      rc.decodeFinal(0, m8[s + 1]);
      p.foundState = s;
      const sym = m8[s];
      p.update1_0();
      return sym;
    }
    p.prevSuccess = 0;
    let i = m16[mc >>> 1] - 1;
    do {
      s += 6;
      if ((count -= m8[s + 1]) < 0) {
        rc.decodeFinal(hiCnt - count - m8[s + 1], m8[s + 1]);
        p.foundState = s;
        const sym = m8[s];
        p.update1();
        return sym;
      }
    } while (--i);
    if (hiCnt >= summFreq) return SYM_ERROR;
    hiCnt -= count;
    rc.decode(hiCnt, summFreq - hiCnt);
    p.hiBitsFlag = ((m8[p.foundState] + 0xc0) >>> 5) & 8;
    charMask.fill(0xff);
    for (let s2 = m32[(mc + 4) >>> 2]; s2 <= s; s2 += 6) charMask[m8[s2]] = 0;
  } else {
    const s = mc + 2;
    const bs = p.binSummIndex();
    let pr = p.binSumm[bs];
    const size0 = (rc.range >>> 14) * pr;
    pr -= (pr + 32) >>> 7;
    if (rc.code < size0) {
      p.binSumm[bs] = pr + 128;
      rc.range = size0;
      if (rc.range < TOP) {
        rc.code = ((rc.code << 8) | rc.inp[rc.ip++]) >>> 0;
        rc.range = (rc.range << 8) >>> 0;
      }
      p.foundState = s;
      const sym = m8[s];
      p.updateBin();
      return sym;
    }
    p.binSumm[bs] = pr;
    p.initEsc = EXP_ESCAPE[pr >>> 10];
    rc.code = (rc.code - size0) >>> 0;
    rc.range = (rc.range - size0) >>> 0;
    charMask.fill(0xff);
    charMask[m8[s]] = 0;
    p.prevSuccess = 0;
  }

  for (;;) {
    rc.norm();
    mc = p.minContext;
    const numMasked = m16[mc >>> 1];
    do {
      p.orderFall++;
      const suffix = m32[(mc + 8) >>> 2];
      if (!suffix) return SYM_END;
      mc = suffix;
    } while (m16[mc >>> 1] === numMasked);
    const stats = m32[(mc + 4) >>> 2];
    const num = m16[mc >>> 1];
    const end = stats + num * 6;
    let hiCnt = 0;
    for (let s = stats; s < end; s += 6) hiCnt += m8[s + 1] & charMask[m8[s]];
    p.minContext = mc;
    const see = p.makeEscFreq(numMasked);
    const freqSum = p.escFreq + hiCnt;
    let count = rc.threshold(freqSum);
    if (count < 0) return SYM_ERROR;
    if (count < hiCnt) {
      let s = stats;
      hiCnt = count;
      for (;;) {
        count -= m8[s + 1] & charMask[m8[s]];
        s += 6;
        if (count < 0) break;
      }
      s -= 6;
      rc.decodeFinal(hiCnt - count - m8[s + 1], m8[s + 1]);
      p.seeUpdate(see);
      p.foundState = s;
      const sym = m8[s];
      p.update2();
      return sym;
    }
    if (count >= freqSum) return SYM_ERROR;
    rc.decode(hiCnt, freqSum - hiCnt);
    p.seeSumm[see] += freqSum;
    for (let s = stats; s < end; s += 6) charMask[m8[s]] = 0;
  }
}

// One symbol never reads more than about 2 bytes per context it escapes from (at most 65), so
// 256 bytes of input ahead are always enough.
const MARGIN = 256;
const OUT_CHUNK = 1 << 16;

/** 7z PPMd: props are the model order (1 byte) and the memory size (u32 little-endian). */
export class Ppmd7zDecoder {
  constructor(props, { unpackSize, pauseAfter = Infinity } = {}) {
    if (!props || props.length < 5) throw corrupt("PPMd properties are missing");
    this.order = props[0];
    this.memSize = (props[1] | (props[2] << 8) | (props[3] << 16) | (props[4] << 24)) >>> 0;
    if (this.order < PPMD7_MIN_ORDER || this.order > PPMD7_MAX_ORDER || this.memSize < PPMD7_MIN_MEM_SIZE) {
      throw failed("unsupported PPMd properties");
    }
    if (this.memSize > PPMD7_MAX_MEM_ALLOWED) {
      throw failed(`this PPMd data needs ${this.memSize} bytes of model memory, more than the 2 GiB allowed`);
    }
    this.size = unpackSize === undefined || unpackSize === null ? Infinity : Number(unpackSize);
    this.pauseAfter = pauseAfter;
    this.model = null;
    this.rc = new Ppmd7zRangeDecoder();
    this.mask = new Uint8Array(256);
    this.scratch = new Uint8Array(OUT_CHUNK); // reused; what goes out is copied
    this.input = new Uint8Array(0);
    this.inPos = 0;
    this.total = 0;
    this.started = false;
    this.done = false;
    this.pending = false;
  }

  push(chunk, final) {
    this.pending = false;
    if (this.done) return [];
    let input = chunk;
    const rest = this.input.length - this.inPos;
    if (rest > 0) {
      input = new Uint8Array(rest + chunk.length);
      input.set(this.input.subarray(this.inPos));
      input.set(chunk, rest);
    }
    const len = input.length;
    const rc = this.rc;
    rc.inp = input;
    rc.ip = 0;
    const outs = [];
    if (!this.started) {
      if (this.size === 0) {
        this.done = true;
        return outs;
      }
      if (len < 5) {
        if (final) throw corrupt("the data ends early");
        this.input = input;
        this.inPos = 0;
        return outs;
      }
      if (!rc.init()) throw corrupt("bad range coder start");
      this.model = new Ppmd7Model(this.memSize);
      this.model.init(this.order);
      this.started = true;
    }

    const model = this.model;
    const mask = this.mask;
    const limit = final ? len : len - MARGIN;
    const stopAt = Math.min(this.size, this.total + this.pauseAfter);
    const out = this.scratch;
    let o = 0;
    while (this.total < stopAt && rc.ip <= limit) {
      const sym = decodeSymbol7z(model, rc, mask);
      if (rc.ip > len) throw corrupt("the data ends early");
      if (sym < 0) {
        if (sym === SYM_ERROR) throw corrupt("bad PPMd data");
        if (this.size !== Infinity) throw corrupt("the stream ends before its declared size");
        this.done = true;
        break;
      }
      out[o++] = sym;
      this.total++;
      if (o === out.length) {
        outs.push(out.slice());
        o = 0;
      }
    }
    if (o) outs.push(out.slice(0, o));

    if (!this.done && this.total >= this.size) {
      // At the declared size the stream must end: either the range coder is finished (code 0)
      // or an end marker follows. Anything else holds more data than declared.
      if (rc.code === 0) {
        this.done = true;
      } else if (final || len - rc.ip >= MARGIN) {
        const sym = decodeSymbol7z(model, rc, mask);
        if (sym !== SYM_END) throw expands(this.size);
        this.done = true;
      }
    } else if (!this.done && this.total >= stopAt) {
      this.pending = true;
    }
    if (final && !this.done && !this.pending) throw corrupt("the data ends early");
    this.input = input;
    this.inPos = Math.min(rc.ip, len);
    return outs;
  }
}

export const createPpmdDecoder = (props, options) => new Ppmd7zDecoder(props, options);
