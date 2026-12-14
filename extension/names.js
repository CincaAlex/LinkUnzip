// Archives known by their link's name: which links on a page and which downloads LinkUnzip
// offers to open, and the parts of an archive in several files, which make one row on the page
// scan. The names follow engine/parts.js (the engine finds the other parts the same way).

/** Every name below in one pattern, for the page scan (it runs in the page, without imports). */
export const ARCHIVE_PATTERN = String.raw`\.(zip|7z|rar|tar|tgz|tar\.gz|gz|iso)$|\.(zip|7z|rar|tar|iso|gz)\.\d{3,}$|\.z\d{2,}$|\.part\d+\.rar$|\.r\d{2,}$`;

/** One-file archives LinkUnzip opens, by the end of the name. */
const SINGLE = /\.(zip|7z|rar|tar|tgz|tar\.gz|gz|iso)$/i;

/**
 * A part of an archive in several files: `{key, name, n, split}`. `key` is the same for every
 * part of one archive, `n` orders them (the first is the lowest), `name` is the archive's own
 * name and `split` is how the engine reads them (MultiSource in engine/source.js).
 */
export function partOf(path) {
  let m = /^(.*\.(zip|7z|rar|tar|iso|gz))\.(\d{3,})$/i.exec(path);
  if (m) return { key: `cut:${m[1].toLowerCase()}`, name: tail(m[1]), n: Number(m[3]), split: "cut" };
  m = /^(.*)\.z(\d{2,})$/i.exec(path);
  if (m) return { key: `zip:${m[1].toLowerCase()}`, name: `${tail(m[1])}.zip`, n: Number(m[2]), split: "disks" };
  m = /^(.*)\.part(\d+)\.rar$/i.exec(path);
  if (m) return { key: `rarpart:${m[1].toLowerCase()}`, name: `${tail(m[1])}.rar`, n: Number(m[2]), split: "volumes" };
  m = /^(.*)\.r(\d{2,})$/i.exec(path);
  if (m) return { key: `rarold:${m[1].toLowerCase()}`, name: `${tail(m[1])}.rar`, n: Number(m[2]) + 1, split: "volumes" };
  return null;
}

const tail = (path) => decodeName(path.slice(path.lastIndexOf("/") + 1));

function decodeName(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const pathOf = (url) => {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
};

/** Whether a link or file name is an archive LinkUnzip opens (one file, or a part of one). */
export const isArchiveName = (path) => SINGLE.test(path) || Boolean(partOf(path));

/** The same, for a link. */
export const isArchiveUrl = (url) => isArchiveName(pathOf(url));

/**
 * Archives LinkUnzip can only read by asking for parts of the file (Range requests): a 7z keeps
 * its file list at the end, RAR and ISO are read by their lists, and an archive in several files
 * is read across them. On a server that sends a file only from its start they can't be
 * extracted in one pass the way a zip, a tar or a .tar.gz can. True for a name or a link.
 */
export function needsParts(nameOrUrl) {
  const path = /^[a-z]+:\/\//i.test(nameOrUrl) ? pathOf(nameOrUrl) : nameOrUrl;
  return /\.(7z|rar|iso)$/i.test(path) || Boolean(partOf(path));
}

/**
 * The links found on a page, `[{href, text}]`, as rows: one per archive, with the parts of an
 * archive in several files folded into the row of its first part. A row of parts carries
 * `parts` (every link in order) when the page lists all of them from the first, and `count`.
 * A plain x.zip next to x.z01 is the last part of that split zip; a plain x.rar next to x.r00
 * is the first part of those volumes.
 */
export function archiveRows(links) {
  const groups = new Map();
  const rows = [];
  for (const l of links) {
    const path = pathOf(l.href);
    const p = partOf(path);
    if (!p) {
      rows.push({ ...l, path });
      continue;
    }
    if (!groups.has(p.key)) {
      const row = { ...l, path, name: p.name, split: p.split, old: p.key.startsWith("rarold:"), members: [] };
      groups.set(p.key, row);
      rows.push(row);
    }
    groups.get(p.key).members.push({ href: l.href, n: p.n, text: l.text });
  }
  // The plain .zip of a split zip comes last, the plain .rar of old volumes first.
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.members) continue;
    const zip = /^(.*)\.zip$/i.exec(r.path);
    const rar = /^(.*)\.rar$/i.exec(r.path);
    const g = zip ? groups.get(`zip:${zip[1].toLowerCase()}`) : rar ? groups.get(`rarold:${rar[1].toLowerCase()}`) : null;
    if (!g) continue;
    g.members.push({ href: r.href, n: zip ? Infinity : 0, text: r.text });
    rows.splice(i, 1);
  }
  return rows.map((r) => {
    if (!r.members) return { href: r.href, text: r.text };
    const members = r.members.sort((a, b) => a.n - b.n);
    const first = members[0];
    // Every part from the first, none missing between (a split zip also needs its .zip).
    const start = r.old ? 0 : 1;
    const complete = members.every((m, i) => m.n === Infinity || m.n === start + i) && (r.split !== "disks" || members[members.length - 1].n === Infinity);
    // A split zip opens at its .zip (its index is there); the rest at the first part.
    const open = r.split === "disks" ? members.find((m) => m.n === Infinity) || first : first;
    return {
      href: open.href,
      text: first.text,
      name: r.name,
      count: members.length,
      ...(complete && members.length > 1 ? { parts: members.map((m) => m.href), split: r.split } : {}),
    };
  });
}
