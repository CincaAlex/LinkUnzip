// Branch filters and Delta, the 7z preprocessing coders that sit after LZMA/LZMA2 in a folder.
// A branch filter turns the absolute addresses the compressor wrote into executable code back
// into the relative ones the CPU uses: x86 BCJ (7z id 03030103), ARM (03030501), ARM Thumb
// (03030701), ARM64 (0A), PowerPC (03030205), SPARC (03030805), IA-64 (03030401) and RISC-V
// (0B). Delta (03) undoes byte-wise differences.
//
// Ported from the LZMA SDK's C/Bra.c, C/Bra86.c, C/Delta.c (public domain, Igor Pavlov) by way
// of the equivalent liblzma filters in xz's src/liblzma/simple (Igor Pavlov and Lasse Collin,
// public domain / 0BSD), whose single-function form is easier to follow. Both produce the same
// bytes.
//
// Interface, as in lzma.js:
//
//   const d = createX86Decoder(props, { unpackSize });  // props: the 7z coder properties
//   d.push(chunk, final) -> Uint8Array[]
//
// Branch filters keep the last few bytes of a push back until they know what follows (an
// instruction can straddle two chunks); `final` lets them go. The optional 4-byte property is
// the start offset (7-Zip writes it for ARM64 and RISC-V when it is not 0). `BRANCH_CODERS` maps
// 7z method ids (hex) to the factories.

import { failed } from "../errors.js";

const corrupt = (why) => failed(`the compressed data is corrupt (${why})`);
const expands = (size) => failed(`the data expands beyond the ${size} bytes declared for it (zip bomb or corrupt archive)`);

const read32le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
function write32le(b, i, v) {
  b[i] = v;
  b[i + 1] = v >>> 8;
  b[i + 2] = v >>> 16;
  b[i + 3] = v >>> 24;
}

// Each converter works in place on buf[0, size) whose first byte sits at stream offset `pos`,
// and returns how many bytes it is done with. The rest waits for more data.

/** x86 CALL/JMP (E8/E9 rel32). `st.mask` carries the "recent E8 bytes" state across calls. */
export function x86Convert(buf, size, pos, encoding, st) {
  if (size <= 4) return 0;
  size -= 4;
  pos += 5; // the displacement is relative to the next instruction
  let mask = st.mask;
  let prev = 0;
  let i;
  for (i = 0; i < size; i++) {
    if ((buf[i] & 0xfe) !== 0xe8) continue;
    prev = i - prev;
    mask = prev > 3 ? 0 : mask >>> prev;
    prev = i;
    if (
      ((buf[i + 4] + 1) & 0xfe) === 0 &&
      (mask === 0 || (mask <= 4 && mask !== 3 && ((buf[i + 1 + (mask >>> 1)] + 1) & 0xfe) !== 0))
    ) {
      const src = read32le(buf, i + 1);
      let pc = (pos + i) | 0;
      if (!encoding) pc = -pc | 0;
      let dest = (src + pc) | 0;
      if (mask !== 0) {
        // keep the protected byte away from 00/FF (see xz's x86.c for the long story)
        const j = (mask & 6) << 2;
        if ((((dest >>> j) + 1) & 0xfe) === 0) {
          dest ^= (0x100 << j) - 1;
          dest = (dest + pc) | 0;
        }
      }
      dest &= 0x01ffffff;
      dest |= -(dest & 0x01000000);
      write32le(buf, i + 1, dest);
      i += 4;
    } else {
      mask |= 8;
    }
  }
  prev = i - prev;
  st.mask = prev > 3 ? 0 : mask >>> prev;
  return i;
}

/** ARM BL (little-endian, 4-byte aligned). */
export function armConvert(buf, size, pos, encoding) {
  size &= ~3;
  let i;
  for (i = 0; i < size; i += 4) {
    if (buf[i + 3] !== 0xeb) continue;
    const src = ((buf[i + 2] << 16) | (buf[i + 1] << 8) | buf[i]) << 2;
    const pc = pos + i + 8;
    const dest = ((encoding ? pc + src : src - pc) | 0) >>> 2;
    buf[i + 2] = dest >>> 16;
    buf[i + 1] = dest >>> 8;
    buf[i] = dest;
  }
  return i;
}

/** ARM Thumb BL (two 16-bit halves). */
export function armtConvert(buf, size, pos, encoding) {
  if (size < 4) return 0;
  size -= 4;
  let i;
  for (i = 0; i <= size; i += 2) {
    if ((buf[i + 1] & 0xf8) !== 0xf0 || (buf[i + 3] & 0xf8) !== 0xf8) continue;
    const src = (((buf[i + 1] & 7) << 19) | (buf[i] << 11) | ((buf[i + 3] & 7) << 8) | buf[i + 2]) << 1;
    const pc = pos + i + 4;
    const dest = ((encoding ? pc + src : src - pc) | 0) >>> 1;
    buf[i + 1] = 0xf0 | ((dest >>> 19) & 7);
    buf[i] = dest >>> 11;
    buf[i + 3] = 0xf8 | ((dest >>> 8) & 7);
    buf[i + 2] = dest;
    i += 2;
  }
  return i;
}

/** PowerPC "bl" (big-endian). */
export function ppcConvert(buf, size, pos, encoding) {
  size &= ~3;
  let i;
  for (i = 0; i < size; i += 4) {
    if (buf[i] >>> 2 !== 0x12 || (buf[i + 3] & 3) !== 1) continue;
    const src = ((buf[i] & 3) << 24) | (buf[i + 1] << 16) | (buf[i + 2] << 8) | (buf[i + 3] & ~3);
    const pc = pos + i;
    const dest = (encoding ? pc + src : src - pc) | 0;
    buf[i] = 0x48 | ((dest >>> 24) & 3);
    buf[i + 1] = dest >>> 16;
    buf[i + 2] = dest >>> 8;
    buf[i + 3] = (buf[i + 3] & 3) | dest;
  }
  return i;
}

/** SPARC "call" (big-endian). */
export function sparcConvert(buf, size, pos, encoding) {
  size &= ~3;
  let i;
  for (i = 0; i < size; i += 4) {
    if (!((buf[i] === 0x40 && (buf[i + 1] & 0xc0) === 0) || (buf[i] === 0x7f && (buf[i + 1] & 0xc0) === 0xc0))) continue;
    const src = ((buf[i] << 24) | (buf[i + 1] << 16) | (buf[i + 2] << 8) | buf[i + 3]) << 2;
    const pc = pos + i;
    let dest = ((encoding ? pc + src : src - pc) | 0) >>> 2;
    dest = ((-((dest >>> 22) & 1) << 22) & 0x3fffffff) | (dest & 0x3fffff) | 0x40000000;
    buf[i] = dest >>> 24;
    buf[i + 1] = dest >>> 16;
    buf[i + 2] = dest >>> 8;
    buf[i + 3] = dest;
  }
  return i;
}

const IA64_BRANCH = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0];

/** IA-64 bundles (16 bytes, three 41-bit slots). Rare, so it uses BigInt for the 41-bit fields. */
export function ia64Convert(buf, size, pos, encoding) {
  size &= ~15;
  let i;
  for (i = 0; i < size; i += 16) {
    const mask = IA64_BRANCH[buf[i] & 0x1f];
    for (let slot = 0, bitPos = 5; slot < 3; slot++, bitPos += 41) {
      if (((mask >>> slot) & 1) === 0) continue;
      const bytePos = i + (bitPos >>> 3);
      const bitRes = BigInt(bitPos & 7);
      let instruction = 0n;
      for (let j = 0; j < 6; j++) instruction |= BigInt(buf[bytePos + j]) << BigInt(8 * j);
      let norm = instruction >> bitRes;
      if (((norm >> 37n) & 0xfn) !== 5n || ((norm >> 9n) & 7n) !== 0n) continue;
      let src = Number((norm >> 13n) & 0xfffffn);
      src |= Number((norm >> 36n) & 1n) << 20;
      src <<= 4;
      const pc = pos + i;
      const dest = ((encoding ? pc + src : src - pc) | 0) >>> 4;
      norm &= ~(0x8fffffn << 13n);
      norm |= BigInt(dest & 0xfffff) << 13n;
      norm |= BigInt(dest & 0x100000) << 16n;
      instruction &= (1n << bitRes) - 1n;
      instruction |= norm << bitRes;
      for (let j = 0; j < 6; j++) buf[bytePos + j] = Number((instruction >> BigInt(8 * j)) & 0xffn);
    }
  }
  return i;
}

/** ARM64 BL and ADRP. */
export function arm64Convert(buf, size, pos, encoding) {
  size &= ~3;
  let i;
  for (i = 0; i < size; i += 4) {
    const pc = (pos + i) | 0;
    let instr = read32le(buf, i);
    if (instr >>> 26 === 0x25) {
      // BL: the full 26-bit immediate
      let off = pc >>> 2;
      if (!encoding) off = -off;
      write32le(buf, i, 0x94000000 | ((instr + off) & 0x03ffffff));
    } else if ((instr & 0x9f000000) === (0x90000000 | 0)) {
      // ADRP, only within +/-512 MiB
      const src = ((instr >>> 29) & 3) | ((instr >>> 3) & 0x001ffffc);
      if ((src + 0x00020000) & 0x001c0000) continue;
      instr &= 0x9000001f;
      let off = pc >>> 12;
      if (!encoding) off = -off;
      const dest = (src + off) | 0;
      instr |= (dest & 3) << 29;
      instr |= (dest & 0x0003fffc) << 3;
      instr |= -(dest & 0x00020000) & 0x00e00000;
      write32le(buf, i, instr);
    }
  }
  return i;
}

/** RISC-V JAL and AUIPC pairs (decoding only; the encoder is a different function). */
export function riscvDecode(buf, size, pos) {
  if (size < 8) return 0;
  size -= 8;
  let i;
  for (i = 0; i <= size; i += 2) {
    let inst = buf[i];
    if (inst === 0xef) {
      // JAL
      const b1 = buf[i + 1];
      if ((b1 & 0x0d) !== 0) continue;
      const b2 = buf[i + 2];
      const b3 = buf[i + 3];
      let addr = ((b1 & 0xf0) << 13) | (b2 << 9) | (b3 << 1);
      addr = (addr - (pos + i)) | 0;
      buf[i + 1] = (b1 & 0x0f) | ((addr >>> 8) & 0xf0);
      buf[i + 2] = ((addr >>> 16) & 0x0f) | ((addr >>> 7) & 0x10) | ((addr << 4) & 0xe0);
      buf[i + 3] = ((addr >>> 4) & 0x7f) | ((addr >>> 13) & 0x80);
      i += 2;
    } else if ((inst & 0x7f) === 0x17) {
      // AUIPC
      inst |= (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
      let inst2;
      if (inst & 0xe80) {
        // AUIPC with rd not x0/x2: an unconverted pair, possibly
        inst2 = read32le(buf, i + 4);
        if (((inst << 8) ^ (inst2 - 3)) & 0xf8003) {
          i += 4;
          continue;
        }
        const addr = ((inst & 0xfffff000) + (inst2 >>> 20)) | 0;
        inst = 0x17 | (2 << 7) | (inst2 << 12);
        inst2 = addr;
      } else {
        // the encoder's converted form: the address is stored big-endian
        const rs1 = inst >>> 27;
        if (((inst - 0x3117) << 18) >>> 0 >= (rs1 & 0x1d)) {
          i += 2;
          continue;
        }
        let addr = (buf[i + 4] << 24) | (buf[i + 5] << 16) | (buf[i + 6] << 8) | buf[i + 7];
        addr = (addr - (pos + i)) | 0;
        inst2 = (inst >>> 12) | (addr << 20);
        inst = 0x17 | (rs1 << 7) | ((addr + 0x800) & 0xfffff000);
      }
      write32le(buf, i, inst);
      write32le(buf, i + 4, inst2);
      i += 6;
    }
  }
  return i;
}

function sizeOption(unpackSize) {
  if (unpackSize === undefined || unpackSize === null) return Infinity;
  return Number(unpackSize);
}

function startOffset(props, align) {
  if (!props || props.length === 0) return 0;
  if (props.length !== 4) throw corrupt("bad branch filter properties");
  const pos = read32le(props, 0) >>> 0;
  if (pos % align) throw failed("unsupported branch filter start offset");
  return pos;
}

/** Runs a converter over a stream, holding back the bytes it has not finished with. */
class BranchDecoder {
  constructor(convert, props, align, { unpackSize } = {}) {
    this.convert = convert;
    this.pos = startOffset(props, align);
    this.size = sizeOption(unpackSize);
    this.total = 0;
    this.st = { mask: 0 };
    this.rest = new Uint8Array(0);
    this.pending = false;
  }

  push(chunk, final) {
    if (this.total + this.rest.length + chunk.length > this.size) throw expands(this.size);
    // work on a copy: the caller's chunk stays untouched
    const buf = new Uint8Array(this.rest.length + chunk.length);
    buf.set(this.rest);
    buf.set(chunk, this.rest.length);
    const converted = Math.min(buf.length, this.convert(buf, buf.length, this.pos, false, this.st));
    // at the end, the last few bytes cannot hold a whole instruction and pass through as they are
    const done = final ? buf.length : converted;
    this.pos += done;
    this.total += done;
    this.rest = buf.slice(done);
    return done ? [done === buf.length ? buf : buf.subarray(0, done)] : [];
  }
}

/** Delta: each byte is stored as the difference to the one `distance` bytes back. */
class DeltaDecoder {
  constructor(props, { unpackSize } = {}) {
    if (!props || props.length !== 1) throw corrupt("bad Delta properties");
    this.dist = props[0] + 1;
    this.hist = new Uint8Array(256);
    this.at = 0;
    this.size = sizeOption(unpackSize);
    this.total = 0;
    this.pending = false;
  }

  push(chunk) {
    this.total += chunk.length;
    if (this.total > this.size) throw expands(this.size);
    const out = new Uint8Array(chunk.length);
    const hist = this.hist;
    const dist = this.dist;
    let at = this.at;
    for (let i = 0; i < chunk.length; i++) {
      const b = (chunk[i] + hist[(at - dist) & 255]) & 255;
      hist[at & 255] = b;
      out[i] = b;
      at++;
    }
    this.at = at & 255;
    return out.length ? [out] : [];
  }
}

export const createX86Decoder = (props, o) => new BranchDecoder(x86Convert, props, 1, o);
export const createArmDecoder = (props, o) => new BranchDecoder(armConvert, props, 4, o);
export const createArmtDecoder = (props, o) => new BranchDecoder(armtConvert, props, 2, o);
export const createPpcDecoder = (props, o) => new BranchDecoder(ppcConvert, props, 4, o);
export const createSparcDecoder = (props, o) => new BranchDecoder(sparcConvert, props, 4, o);
export const createIa64Decoder = (props, o) => new BranchDecoder(ia64Convert, props, 16, o);
export const createArm64Decoder = (props, o) => new BranchDecoder(arm64Convert, props, 4, o);
export const createRiscvDecoder = (props, o) => new BranchDecoder(riscvDecode, props, 2, o);
export const createDeltaDecoder = (props, o) => new DeltaDecoder(props, o);

/** 7z method id (hex) to factory. */
export const BRANCH_CODERS = {
  "03030103": createX86Decoder,
  "03030501": createArmDecoder,
  "03030701": createArmtDecoder,
  "03030205": createPpcDecoder,
  "03030805": createSparcDecoder,
  "03030401": createIa64Decoder,
  "0a": createArm64Decoder,
  "0b": createRiscvDecoder,
  "03": createDeltaDecoder,
};
