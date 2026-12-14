// Ported from nwaples/rardecode (Copyright (c) 2015 Nicholas Waples, BSD-2-Clause), vm.go.
//
// The RAR 3.x virtual machine. Archives can carry small programs that undo a filter applied
// before compression. The usual ones are recognised by their checksum and run as plain functions
// (filters.js); anything else runs here. The program is decoded into a list of commands once and
// interpreted; memory is 256 KB plus 4 bytes, and a run is cut off after 25 million commands.

import { failed } from "../errors.js";
import { EOF } from "./input.js";

const FLAG_C = 1; // carry
const FLAG_Z = 2; // zero
const FLAG_S = 0x80000000; // sign

const MAX_COMMANDS = 25000000;

export const VM_REGS = 8;
export const VM_SIZE = 0x40000;
export const VM_MASK = VM_SIZE - 1;

const errInvalidVMInstruction = () => failed("the compressed data is corrupt (invalid RAR VM instruction)");

const rd32 = (m, i) => (m[i] | (m[i + 1] << 8) | (m[i + 2] << 16) | (m[i + 3] << 24)) >>> 0;
function wr32(m, i, n) {
  m[i] = n;
  m[i + 1] = n >>> 8;
  m[i + 2] = n >>> 16;
  m[i + 3] = n >>> 24;
}
// Go shifts of 32 or more give 0 (or the sign for signed values); JavaScript masks the count.
const shl = (x, s) => (s >= 32 ? 0 : (x << s) >>> 0);
const shr = (x, s) => (s >= 32 ? 0 : x >>> s);
const sar = (x, s) => (s >= 32 ? (x | 0) >> 31 : (x | 0) >> s) >>> 0;

export class VM {
  constructor(mem) {
    this.ip = 0; // instruction pointer
    this.ipMod = false; // ip was modified
    this.fl = 0; // flag bits
    this.r = new Uint32Array(VM_REGS);
    this.m = new Uint8Array(VM_SIZE + 4);
    this.m.set(mem.subarray(0, Math.min(mem.length, VM_SIZE + 4)));
    this.r[7] = VM_SIZE;
  }

  setIP(ip) {
    this.ip = ip >>> 0;
    this.ipMod = true;
  }

  /** Run a list of commands. */
  execute(cmd) {
    this.ip = 0;
    for (let n = 0; n < MAX_COMMANDS; n++) {
      const ip = this.ip;
      if (ip >= cmd.length) return;
      const ins = cmd[ip];
      ins.f(this, ins.bm, ins.op);
      if (this.ipMod) this.ipMod = false;
      else this.ip++;
    }
  }
}

// Operands: immediate, direct, register, register indirect, base plus index indirect.

class OpI {
  constructor(n) {
    this.n = n >>> 0;
  }
  get() {
    return this.n;
  }
  set() {}
}

class OpD {
  constructor(n) {
    this.n = n >>> 0;
  }
  get(v, bm) {
    return bm ? v.m[this.n] : rd32(v.m, this.n);
  }
  set(v, bm, n) {
    if (bm) v.m[this.n] = n;
    else wr32(v.m, this.n, n);
  }
}

class OpR {
  constructor(n) {
    this.n = n;
  }
  get(v, bm) {
    return bm ? v.r[this.n] & 0xff : v.r[this.n];
  }
  set(v, bm, n) {
    if (bm) v.r[this.n] = (v.r[this.n] & 0xffffff00) | (n & 0xff);
    else v.r[this.n] = n;
  }
}

class OpRI {
  constructor(n) {
    this.n = n;
  }
  get(v, bm) {
    const i = v.r[this.n] & VM_MASK;
    return bm ? v.m[i] : rd32(v.m, i);
  }
  set(v, bm, n) {
    const i = v.r[this.n] & VM_MASK;
    if (bm) v.m[i] = n;
    else wr32(v.m, i, n);
  }
}

class OpBI {
  constructor(r, i) {
    this.r = r;
    this.i = i >>> 0;
  }
  get(v, bm) {
    const i = (v.r[this.r] + this.i) & VM_MASK;
    return bm ? v.m[i] : rd32(v.m, i);
  }
  set(v, bm, n) {
    const i = (v.r[this.r] + this.i) & VM_MASK;
    if (bm) v.m[i] = n;
    else wr32(v.m, i, n);
  }
}

const SP = new OpRI(7);

/** Flags for a result: zero, or the sign bit. */
const zs = (r) => (r === 0 ? FLAG_Z : (r & FLAG_S) >>> 0);

function mov(v, bm, op) {
  op[0].set(v, bm, op[1].get(v, bm));
}

function cmp(v, bm, op) {
  const v1 = op[0].get(v, bm);
  const r = (v1 - op[1].get(v, bm)) >>> 0;
  if (r === 0) v.fl = FLAG_Z;
  else v.fl = ((r > v1 ? FLAG_C : 0) | (r & FLAG_S)) >>> 0;
}

function add(v, bm, op) {
  const v1 = op[0].get(v, bm);
  let r = (v1 + op[1].get(v, bm)) >>> 0;
  let signBit = FLAG_S;
  if (bm) {
    r &= 0xff;
    signBit = 0x80;
  }
  let fl = 0;
  if (r < v1) fl |= FLAG_C;
  if (r === 0) fl |= FLAG_Z;
  else if ((r & signBit) !== 0) fl |= FLAG_S;
  v.fl = fl >>> 0;
  op[0].set(v, bm, r);
}

function sub(v, bm, op) {
  const v1 = op[0].get(v, bm);
  const r = (v1 - op[1].get(v, bm)) >>> 0;
  if (r === 0) v.fl = FLAG_Z;
  else v.fl = ((r > v1 ? FLAG_C : 0) | (r & FLAG_S)) >>> 0;
  op[0].set(v, bm, r);
}

function jz(v, bm, op) {
  if (v.fl & FLAG_Z) v.setIP(op[0].get(v, false));
}

function jnz(v, bm, op) {
  if (!(v.fl & FLAG_Z)) v.setIP(op[0].get(v, false));
}

function inc(v, bm, op) {
  let r = (op[0].get(v, bm) + 1) >>> 0;
  if (bm) r &= 0xff;
  op[0].set(v, bm, r);
  v.fl = zs(r);
}

function dec(v, bm, op) {
  const r = (op[0].get(v, bm) - 1) >>> 0;
  op[0].set(v, bm, r);
  v.fl = zs(r);
}

function jmp(v, bm, op) {
  v.setIP(op[0].get(v, false));
}

function xor(v, bm, op) {
  const r = (op[0].get(v, bm) ^ op[1].get(v, bm)) >>> 0;
  op[0].set(v, bm, r);
  v.fl = zs(r);
}

function and(v, bm, op) {
  const r = (op[0].get(v, bm) & op[1].get(v, bm)) >>> 0;
  op[0].set(v, bm, r);
  v.fl = zs(r);
}

function or(v, bm, op) {
  const r = (op[0].get(v, bm) | op[1].get(v, bm)) >>> 0;
  op[0].set(v, bm, r);
  v.fl = zs(r);
}

function test(v, bm, op) {
  const r = (op[0].get(v, bm) & op[1].get(v, bm)) >>> 0;
  v.fl = zs(r);
}

function js(v, bm, op) {
  if (v.fl & FLAG_S) v.setIP(op[0].get(v, false));
}

function jns(v, bm, op) {
  if (!(v.fl & FLAG_S)) v.setIP(op[0].get(v, false));
}

function jb(v, bm, op) {
  if (v.fl & FLAG_C) v.setIP(op[0].get(v, false));
}

function jbe(v, bm, op) {
  if (v.fl & (FLAG_C | FLAG_Z)) v.setIP(op[0].get(v, false));
}

function ja(v, bm, op) {
  if (!(v.fl & (FLAG_C | FLAG_Z))) v.setIP(op[0].get(v, false));
}

function jae(v, bm, op) {
  if (!(v.fl & FLAG_C)) v.setIP(op[0].get(v, false));
}

function push(v, bm, op) {
  v.r[7] -= 4;
  SP.set(v, false, op[0].get(v, false));
}

function pop(v, bm, op) {
  op[0].set(v, false, SP.get(v, false));
  v.r[7] += 4;
}

function call(v, bm, op) {
  v.r[7] -= 4;
  SP.set(v, false, v.ip + 1);
  v.setIP(op[0].get(v, false));
}

function ret(v) {
  const r7 = v.r[7];
  if (r7 >= VM_SIZE) {
    v.setIP(0xffffffff); // end of program
  } else {
    v.setIP(rd32(v.m, r7));
    v.r[7] += 4;
  }
}

function not(v, bm, op) {
  op[0].set(v, bm, ~op[0].get(v, bm) >>> 0);
}

function shlOp(v, bm, op) {
  const v1 = op[0].get(v, bm);
  const v2 = op[1].get(v, bm);
  const r = shl(v1, v2);
  op[0].set(v, bm, r);
  v.fl = zs(r);
  if (shl(v1, (v2 - 1) >>> 0) & 0x80000000) v.fl = (v.fl | FLAG_C) >>> 0;
}

function shrOp(v, bm, op) {
  const v1 = op[0].get(v, bm);
  const v2 = op[1].get(v, bm);
  const r = shr(v1, v2);
  op[0].set(v, bm, r);
  v.fl = zs(r);
  if (shr(v1, (v2 - 1) >>> 0) & 1) v.fl = (v.fl | FLAG_C) >>> 0;
}

function sarOp(v, bm, op) {
  const v1 = op[0].get(v, bm);
  const v2 = op[1].get(v, bm);
  const r = sar(v1, v2);
  op[0].set(v, bm, r);
  v.fl = zs(r);
  if (shr(v1, (v2 - 1) >>> 0) & 1) v.fl = (v.fl | FLAG_C) >>> 0;
}

function neg(v, bm, op) {
  const r = (0 - op[0].get(v, bm)) >>> 0;
  op[0].set(v, bm, r);
  v.fl = r === 0 ? FLAG_Z : ((r & FLAG_S) | FLAG_C) >>> 0;
}

/** The stack pointer as a direct operand (Go reads it unmasked; past the memory it wraps here). */
const spAt = (n) => new OpD(n > VM_SIZE ? n & VM_MASK : n);

function pusha(v) {
  let sp = v.r[7];
  for (let i = 0; i < VM_REGS; i++) {
    sp = (sp - 4) & VM_MASK;
    spAt(sp).set(v, false, v.r[i]);
  }
  v.r[7] = sp;
}

function popa(v) {
  let sp = v.r[7];
  for (let i = 7; i >= 0; i--) {
    v.r[i] = spAt(sp).get(v, false);
    sp = (sp + 4) & VM_MASK;
  }
}

function pushf(v) {
  v.r[7] -= 4;
  SP.set(v, false, v.fl);
}

function popf(v) {
  v.fl = SP.get(v, false);
  v.r[7] += 4;
}

function movzx(v, bm, op) {
  op[0].set(v, false, op[1].get(v, true));
}

function movsx(v, bm, op) {
  op[0].set(v, false, ((op[1].get(v, true) << 24) >> 24) >>> 0);
}

function xchg(v, bm, op) {
  const v1 = op[0].get(v, bm);
  op[0].set(v, bm, op[1].get(v, bm));
  op[1].set(v, bm, v1);
}

function mul(v, bm, op) {
  op[0].set(v, bm, Math.imul(op[0].get(v, bm), op[1].get(v, bm)) >>> 0);
}

function div(v, bm, op) {
  const d = op[1].get(v, bm);
  if (d !== 0) op[0].set(v, bm, Math.floor(op[0].get(v, bm) / d) >>> 0);
}

function adc(v, bm, op) {
  const v1 = op[0].get(v, bm);
  const fc = v.fl & FLAG_C;
  let r = (v1 + op[1].get(v, bm) + fc) >>> 0;
  if (bm) r &= 0xff;
  op[0].set(v, bm, r);
  v.fl = zs(r);
  if (r < v1 || (r === v1 && fc)) v.fl = (v.fl | FLAG_C) >>> 0;
}

function sbb(v, bm, op) {
  const v1 = op[0].get(v, bm);
  const fc = v.fl & FLAG_C;
  let r = (v1 - op[1].get(v, bm) - fc) >>> 0;
  if (bm) r &= 0xff;
  op[0].set(v, bm, r);
  v.fl = zs(r);
  if (r > v1 || (r === v1 && fc)) v.fl = (v.fl | FLAG_C) >>> 0;
}

function print() {}

// [function, supports byte mode, number of operands, is a jump]
const OPS = [
  [mov, true, 2, false],
  [cmp, true, 2, false],
  [add, true, 2, false],
  [sub, true, 2, false],
  [jz, false, 1, true],
  [jnz, false, 1, true],
  [inc, true, 1, false],
  [dec, true, 1, false],
  [jmp, false, 1, true],
  [xor, true, 2, false],
  [and, true, 2, false],
  [or, true, 2, false],
  [test, true, 2, false],
  [js, false, 1, true],
  [jns, false, 1, true],
  [jb, false, 1, true],
  [jbe, false, 1, true],
  [ja, false, 1, true],
  [jae, false, 1, true],
  [push, false, 1, false],
  [pop, false, 1, false],
  [call, false, 1, true],
  [ret, false, 0, false],
  [not, true, 1, false],
  [shlOp, true, 2, false],
  [shrOp, true, 2, false],
  [sarOp, true, 2, false],
  [neg, true, 1, false],
  [pusha, false, 0, false],
  [popa, false, 0, false],
  [pushf, false, 0, false],
  [popf, false, 0, false],
  [movzx, false, 2, false],
  [movsx, false, 2, false],
  [xchg, true, 2, false],
  [mul, true, 2, false],
  [div, true, 2, false],
  [adc, true, 2, false],
  [sbb, true, 2, false],
  [print, false, 0, false],
];

function decodeArg(br, byteMode) {
  if (br.readBits(1) > 0) return new OpR(br.readBits(3)); // register
  if (br.readBits(1) === 0) {
    // immediate
    return new OpI(byteMode ? br.readBits(8) : br.readUint32());
  }
  if (br.readBits(1) === 0) return new OpRI(br.readBits(3)); // register indirect
  if (br.readBits(1) === 0) {
    // base + index indirect
    const n = br.readBits(3);
    return new OpBI(n, br.readUint32());
  }
  return new OpD(br.readUint32() & VM_MASK); // direct addressing
}

function fixJumpOp(op, off) {
  if (!(op instanceof OpI)) return op;
  let n = op.n;
  if (n >= 256) return new OpI(n - 256);
  if (n >= 136) n -= 264;
  else if (n >= 16) n -= 8;
  else if (n >= 8) n -= 16;
  return new OpI((n + off) >>> 0);
}

/** Decode commands until the code runs out (EOF ends the list normally, as in the Go code). */
export function readCommands(br) {
  const cmds = [];
  for (;;) {
    let code;
    try {
      code = br.readBits(4);
      if (code & 0x08) code = ((code << 2) | br.readBits(2)) - 24;
    } catch (e) {
      if (e === EOF) return cmds;
      throw e;
    }
    if (code >= OPS.length) throw errInvalidVMInstruction();
    const [f, byteMode, nops, jop] = OPS[code];
    const com = { f, bm: false, op: [] };
    try {
      if (byteMode) com.bm = br.readBits(1) > 0;
      if (nops > 0) {
        com.op = new Array(nops);
        com.op[0] = decodeArg(br, com.bm);
        if (nops === 2) com.op[1] = decodeArg(br, com.bm);
        else if (jop) com.op[0] = fixJumpOp(com.op[0], cmds.length);
      }
    } catch (e) {
      if (e === EOF) return cmds; // a command cut short is dropped, as in the Go code
      throw e;
    }
    cmds.push(com);
  }
}
