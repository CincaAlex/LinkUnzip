// Archives in several files: which naming scheme a link follows, and the links of its other
// parts. Names are built from the link that was opened (x.zip.001 -> x.zip.002, ...) and each
// part is asked for until one is missing. When the page lists the parts, their links are given
// instead (`known`), so signed links whose names can't be built work too.
//
// Schemes:
//   cut     x.zip.001, x.7z.001, x.rar.001 ... a file cut into pieces (7-Zip, HJSplit)
//   zipsplit x.z01, x.z02 ... x.zip           a split zip (WinZip, Info-ZIP): the .zip is last
//   rarpart x.part1.rar, x.part2.rar ...      RAR volumes (part numbers may be 01, 001)
//   rarold  x.rar, x.r00, x.r01 ...           RAR volumes, the old names

import { Coded } from "./errors.js";

/** At most this many parts are looked for. */
export const MAX_PARTS = 999;

/** A link's path and the rest of it (query and fragment stay on every part's link). */
function splitUrl(url) {
  const u = new URL(url);
  const path = u.pathname;
  return { u, path };
}

const withPath = (u, path) => {
  const v = new URL(u.href);
  v.pathname = path;
  return v.href;
};

/**
 * The scheme a link's name follows: `{scheme, index, nameAt(i), first}` where `index` is this
 * link's own place (0 = first part) and `nameAt(i)` is part i's link. null for a single file.
 * `x.zip` alone is not a split zip until its index says so (`zipSplitFromLast`).
 */
export function partScheme(url) {
  let u;
  let path;
  try {
    ({ u, path } = splitUrl(url));
  } catch {
    return null;
  }
  let m = /^(.*\.(?:zip|7z|rar|tar|iso|gz))\.(\d{3,})$/i.exec(path);
  if (m) {
    const [, base, num] = m;
    const width = num.length;
    return { scheme: "cut", index: Number(num) - 1, nameAt: (i) => withPath(u, `${base}.${String(i + 1).padStart(width, "0")}`) };
  }
  m = /^(.*)\.z(\d{2,})$/i.exec(path);
  if (m) {
    const [, base, num] = m;
    const zSuffix = path[path.length - num.length - 1]; // keep "z" or "Z" as written
    return zipSplitScheme(u, base, zSuffix, Number(num) - 1, num.length);
  }
  m = /^(.*\.part)(\d+)\.rar$/i.exec(path);
  if (m) {
    const [, base, num] = m;
    const width = num.length;
    return { scheme: "rarpart", index: Number(num) - 1, nameAt: (i) => withPath(u, `${base}${String(i + 1).padStart(width, "0")}.rar`) };
  }
  m = /^(.*)\.r(\d{2,})$/i.exec(path);
  if (m) {
    const [, base, num] = m;
    return rarOldScheme(u, base, Number(num) + 1, num.length);
  }
  return null;
}

/** x.z01 ... x.zNN, x.zip: part i is .z(i+1) until the last, which only the index can tell. */
function zipSplitScheme(u, base, z, index, width) {
  return {
    scheme: "zipsplit",
    index,
    nameAt: (i) => withPath(u, `${base}.${z}${String(i + 1).padStart(width, "0")}`),
    last: withPath(u, `${base}.${z === "Z" ? "ZIP" : "zip"}`),
  };
}

/** Old RAR names: x.rar first, then x.r00, x.r01 ... */
function rarOldScheme(u, base, index, width) {
  return {
    scheme: "rarold",
    index,
    nameAt: (i) => (i === 0 ? withPath(u, `${base}.rar`) : withPath(u, `${base}.r${String(i - 1).padStart(width, "0")}`)),
  };
}

/** The scheme for `x.zip` once its index says it is the last of `disks` parts. */
export function zipSplitFromLast(url, disks) {
  const { u, path } = splitUrl(url);
  const m = /^(.*)\.(zip)$/i.exec(path);
  if (!m) return null;
  const z = m[2] === "ZIP" ? "Z" : "z";
  const scheme = zipSplitScheme(u, m[1], z, disks - 1, 2);
  return { ...scheme, count: disks };
}

/** The scheme for old-style `x.rar` once its header says more volumes follow. */
export function rarOldFromFirst(url) {
  const { u, path } = splitUrl(url);
  const m = /^(.*)\.rar$/i.exec(path);
  return m ? rarOldScheme(u, m[1], 0, 2) : null;
}

/**
 * Every part's link, in order. `exists(url)` says whether a part is there (a missing part is a
 * 404/410: anything else is an error and stops the search). `count`, when the archive already
 * says how many parts it has, saves the guessing; the zip scheme's last part is the .zip itself.
 */
export async function findParts(scheme, { exists, count = null, known = null }) {
  if (known?.length) return known;
  const links = [];
  if (scheme.scheme === "zipsplit") {
    const n = count ?? null;
    for (let i = 0; n == null ? i < MAX_PARTS : i < n - 1; i++) {
      const link = scheme.nameAt(i);
      if (!(await exists(link))) {
        if (n != null) throw missingPart(i, link);
        break;
      }
      links.push(link);
    }
    links.push(scheme.last);
    return links;
  }
  for (let i = 0; i < MAX_PARTS; i++) {
    if (count != null && i >= count) break;
    const link = scheme.nameAt(i);
    if (!(await exists(link))) {
      if (i <= scheme.index || (count != null && i < count)) throw missingPart(i, link);
      break;
    }
    links.push(link);
  }
  return links;
}

export function missingPart(i, link) {
  const name = decodeURIComponent(new URL(link).pathname.split("/").pop());
  return new Coded("part_missing", `Part ${i + 1} of this archive (${name}) isn't there.`, { detail: `looked for ${link}` });
}
