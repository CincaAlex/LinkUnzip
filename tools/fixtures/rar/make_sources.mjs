// Writes the plain files the RAR5 fixtures are made from, always the same bytes (a fixed seed),
// so make.ps1 can rebuild the archives and the SHA-256 manifest stays valid.
//
//   node tools/fixtures/rar/make_sources.mjs <out-dir>

import fs from "node:fs";
import path from "node:path";

const out = path.resolve(process.argv[2] || "src");
fs.mkdirSync(out, { recursive: true });

let seed = 0x2545f491;
function rnd() {
  // xorshift32: small and stable across Node versions
  seed ^= seed << 13;
  seed >>>= 0;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  seed >>>= 0;
  return seed;
}

const WORDS = (
  "the of and a to in is you that it he was for on are as with his they at be this have from or one had by " +
  "word but not what all were we when your can said there use an each which she do how their if will up other " +
  "about out many then them these so some her would make like him into time has look two more write go see " +
  "number no way could people my than first water been call who oil its now find long down day did get come " +
  "made may part archive range request header volume window filter dictionary solid block stream browser link"
).split(" ");

function text(bytes) {
  const parts = [];
  let n = 0;
  let line = 0;
  while (n < bytes) {
    const w = WORDS[rnd() % WORDS.length];
    const sep = ++line % 14 === 0 ? ".\n" : " ";
    parts.push(w + sep);
    n += w.length + sep.length;
  }
  return Buffer.from(parts.join("").slice(0, bytes), "utf8");
}

function random(bytes) {
  const b = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 4) b.writeUInt32LE(rnd(), i);
  return b;
}

/** Records of four slowly changing 8-bit channels, the kind of data the delta filter is for. */
function table(bytes) {
  const b = Buffer.alloc(bytes);
  const ch = [10, 80, 150, 220];
  for (let i = 0; i < bytes; i++) {
    const c = i & 3;
    ch[c] = (ch[c] + (rnd() % 5) - 2) & 0xff;
    b[i] = ch[c];
  }
  return b;
}

const write = (name, data) => {
  const p = path.join(out, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};

write("text.txt", text(200000));
write("random.bin", random(48 * 1024));
write("zeros.bin", Buffer.alloc(512 * 1024));
write("empty.txt", Buffer.alloc(0));
write("table.bin", table(64 * 1024));
write("ünïcødé/日本語 ファイル.txt", text(3000));
write("Ελληνικά/данные.txt", text(1500));
fs.mkdirSync(path.join(out, "emptydir"), { recursive: true });
console.log(`sources written to ${out}`);
