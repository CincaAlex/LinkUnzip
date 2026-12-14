// Writes manifest.json: the SHA-256 of every RAR5 source file (keyed by its name inside the
// archives, "/" separated) and of every file UnRAR.exe extracted from each RAR4 archive.
//
//   node make_manifest.mjs <rar5-sources> <rar4-extracted> <manifest.json>

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const [src, x4, dest] = process.argv.slice(2);

function walk(root, base = root, out = {}) {
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, d.name);
    const rel = path.relative(base, p).split(path.sep).join("/");
    if (d.isSymbolicLink()) continue;
    if (d.isDirectory()) {
      out[rel + "/"] = null;
      walk(p, base, out);
    } else {
      out[rel] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    }
  }
  return out;
}

const manifest = { rar5: walk(src), rar4: {} };
for (const d of fs.readdirSync(x4).sort()) manifest.rar4[d] = walk(path.join(x4, d));
fs.writeFileSync(dest, JSON.stringify(manifest, null, 2) + "\n");
console.log(`wrote ${dest}`);
