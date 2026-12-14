// Deciding what to extract and which byte ranges to fetch, all before touching the disk. Same
// rules as the helper's src/plan.rs and src/safety.rs:
//
// * Unsafe names are refused before a single byte is written: `..` ("zip slip"), absolute paths,
//   drive letters, NUL bytes.
// * Names Windows can't store are renamed and reported: invalid characters, reserved device names
//   (CON, NUL, COM1, con.txt, ...), trailing dots and spaces.
// * Neighbouring files are grouped into spans, so one Range request fetches a whole run of them.

import { coded, failed } from "./errors.js";

/** Selected entries further apart than this go into separate requests. */
export const GAP_THRESHOLD = 1 << 20;
/** Don't cut spans smaller than this just to balance connections. */
export const MIN_SPAN_BYTES = 1 << 20;
/** The resume journal's name: an entry may not take it. */
export const JOURNAL_NAME = ".linkunzip-resume.jsonl";

// ------------------------------------------------------------------------------------------
// Names
// ------------------------------------------------------------------------------------------

/** An entry's path the way the file list shows it: `\` becomes `/`. */
export const listPath = (name) => (name.includes("\\") ? name.replaceAll("\\", "/") : name);

const INVALID = /[<>:"|?*\u0000-\u001f]/g;

function isReserved(stem) {
  const s = stem.toUpperCase();
  if (["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].includes(s)) return true;
  return /^(COM|LPT)[1-9¹²³]$/.test(s);
}

function sanitizeComponent(c) {
  let s = c.replace(INVALID, "_");
  const kept = s.replace(/[. ]+$/, "").length;
  if (kept !== s.length) s = s.slice(0, kept) + "_".repeat(s.length - kept);
  const stem = s.split(".")[0].trimEnd();
  if (isReserved(stem)) s = `_${s}`;
  return s;
}

/** `{parts, path, changed}` for a safe relative path, or throws the reason it must be refused. */
export function sanitizeEntryName(name) {
  if (name.includes("\0")) throw new Error("the name contains a NUL character");
  const unified = name.replaceAll("\\", "/");
  if (unified.startsWith("/")) throw new Error("absolute path (starts with a slash or backslash)");
  const parts = [];
  let changed = false;
  for (const raw of unified.split("/")) {
    if (raw === "" || raw === ".") continue;
    if (raw === "..") throw new Error('contains ".." (path traversal)');
    if (parts.length === 0 && /^[A-Za-z]:/.test(raw)) throw new Error('starts with a drive letter (e.g. "C:")');
    const fixed = sanitizeComponent(raw);
    if (fixed !== raw) changed = true;
    parts.push(fixed);
  }
  if (!parts.length) throw new Error("the name is empty");
  if (parts.length === 1 && parts[0].toLowerCase() === JOURNAL_NAME) {
    parts[0] = `_${parts[0]}`;
    changed = true;
  }
  return { parts, path: parts.join("/"), changed };
}

// ------------------------------------------------------------------------------------------
// The zip's own top folder
// ------------------------------------------------------------------------------------------

/** An entry name's first folder, as written in the zip, or null for a file at the top. */
export function topOf(name, dir) {
  const unified = listPath(name);
  const i = unified.indexOf("/");
  if (i < 0) return dir ? unified : null;
  return i > 0 && (i < unified.length - 1 || dir) ? unified.slice(0, i) : null;
}

/** Does a zip folder called `top` go into a folder called `folder` (blender-4.2 into blender-4.2)? */
export const sameFolder = (top, folder) => Boolean(top && folder) && top.toLowerCase() === folder.toLowerCase();

/**
 * The folder every entry of the archive sits in, when it has the name of the folder the zip goes
 * into (Downloads/blender-4.2 for blender-4.2.zip, which holds blender-4.2/...). Its contents
 * then go straight there instead of into Downloads/blender-4.2/blender-4.2. Null otherwise.
 */
export function wrappingFolder(entries, folder, isDir) {
  if (!folder || !entries.length) return null;
  const top = topOf(entries[0].name, isDir(entries[0]));
  if (!sameFolder(top, folder)) return null;
  for (const e of entries) if (topOf(e.name, isDir(e)) !== top) return null;
  return top;
}

/**
 * A sanitized path without its first folder. A file right in it may not take the journal's name
 * now that it lands at the top: then it gets a `_`, and `renamed` says so.
 */
export function withoutTop(parts) {
  const rest = parts.slice(1);
  const renamed = rest.length === 1 && rest[0].toLowerCase() === JOURNAL_NAME;
  if (renamed) rest[0] = `_${rest[0]}`;
  return Object.assign(rest, { renamed });
}

/** `check()`'s result with the wrapping folder left out of every output path. */
export function dropTop(checked) {
  const renames = checked.renames.map(([from, to]) => [from, withoutTop(to.split("/")).join("/")]);
  const files = checked.files.map((f) => {
    const parts = withoutTop(f.parts);
    if (parts.renamed) renames.push([f.entry.name, parts.join("/")]);
    return { ...f, parts: [...parts], path: parts.join("/") };
  });
  const dirs = checked.dirs.filter((d) => d.length > 1).map((d) => [...withoutTop(d)]);
  return { files, dirs, renames };
}

// ------------------------------------------------------------------------------------------
// Selection
// ------------------------------------------------------------------------------------------

/** `*` (crossing `/`), `?` and `[...]` like the helper's --include, case-insensitive. */
export function globToRegExp(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c === "[") {
      const close = pattern.indexOf("]", i + 2);
      if (close < 0) throw coded("bad_request", `invalid pattern ${JSON.stringify(pattern)}: unclosed [`);
      let body = pattern.slice(i + 1, close);
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      re += `[${body.replace(/\\/g, "\\\\")}]`;
      i = close;
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "is");
}

function inSet(set, path) {
  if (set.has(path)) return true;
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
    if (set.has(path.slice(0, i + 1))) return true;
  }
  return false;
}

/**
 * The file list's ticks: path -> ticked, where a path is a file, a folder ending in "/", or "" for
 * the whole zip. Each entry follows its nearest marked parent (or its own mark); with no mark on
 * the way up it is ticked.
 */
export function nearestMark(marks, path) {
  if (marks.has(path)) return marks.get(path);
  for (let i = path.lastIndexOf("/", path.length - 2); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const folder = path.slice(0, i + 1);
    if (marks.has(folder)) return marks.get(folder);
  }
  return marks.has("") ? marks.get("") : true;
}

/** `{marks: {path: ticked}}` as a Map, keeping only well-formed marks. */
function marksOf(select) {
  if (!select?.marks || typeof select.marks !== "object") return null;
  const marks = new Map();
  for (const [k, v] of Object.entries(select.marks)) if (typeof v === "boolean") marks.set(k, v);
  return marks;
}

/**
 * Which entries to extract: patterns (empty = all) and the file list's selection, either its
 * ticks (`{marks}`, nearest mark wins) or the helper's `{paths, exclude}` (exclude wins).
 */
// Types that run when opened (programs and scripts), named on the Done screen so the user knows
// what came out before opening anything.
const PROGRAM = /\.(exe|msi|bat|cmd|com|scr|pif|ps1|vbs|vbe|wsf|hta|lnk|reg|jar|sh|app|dmg|pkg|deb|rpm|apk|appimage)$/i;

/**
 * What the Done screen says about the written files: how many were checked against a checksum
 * and how many by their size only (tar, iso), and how many are programs, with their types.
 */
export class Safety {
  constructor() {
    this.crc = 0;
    this.sizeOnly = 0;
    this.programs = 0;
    this.types = new Map();
  }

  add(name, withCrc) {
    if (withCrc) this.crc += 1;
    else this.sizeOnly += 1;
    const m = PROGRAM.exec(name);
    if (!m) return;
    this.programs += 1;
    const ext = m[1].toLowerCase();
    this.types.set(ext, (this.types.get(ext) || 0) + 1);
  }

  summary() {
    const types = [...this.types].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([ext]) => ext);
    return { crc_checked: this.crc, size_checked: this.sizeOnly, programs: this.programs, program_types: types };
  }
}

export class Filter {
  constructor(includes = [], select = null) {
    this.includes = includes.filter(Boolean);
    this.patterns = this.includes.map(globToRegExp);
    this.marks = marksOf(select);
    this.paths = new Set(select?.paths || []);
    this.exclude = new Set(select?.exclude || []);
  }

  /** Only ticks, no patterns: what the file list's totals can add up folder by folder. */
  get marksOnly() {
    return !this.patterns.length && !this.paths.size && !this.exclude.size;
  }

  matches(name) {
    if (this.patterns.length && !this.patterns.some((p) => p.test(name))) return false;
    if (this.marks) return nearestMark(this.marks, listPath(name));
    if (!this.paths.size && !this.exclude.size) return true;
    const path = listPath(name);
    return (!this.paths.size || inSet(this.paths, path)) && !inSet(this.exclude, path);
  }

  nothingSelected() {
    if (this.marks?.size || this.paths.size || this.exclude.size) return "nothing in the archive matches the selection";
    if (!this.patterns.length) return "the archive contains no entries";
    return `no entries in the archive match ${this.includes.join(", ")}`;
  }
}

// ------------------------------------------------------------------------------------------
// Checks and spans
// ------------------------------------------------------------------------------------------

function describeProblems(problems) {
  const shown = problems.slice(0, 10).map((p) => `  - ${p}`);
  if (problems.length > 10) shown.push(`  ... and ${problems.length - 10} more`);
  const n = problems.length;
  return `${n} selected entr${n === 1 ? "y" : "ies"} cannot be extracted:\n${shown.join("\n")}\nNothing was written.`;
}

function unsupportedMessage(list) {
  const n = list.length;
  let names = list
    .slice(0, 5)
    .map(([name, reason]) => `${name} (${reason})`)
    .join(", ");
  if (n > 5) names += ` and ${n - 5} more`;
  const count = n === 1 ? "1 of the selected files" : `${n} of the selected files`;
  return `${count} can't be extracted by LinkUnzip: ${names}. Leave ${n === 1 ? "it" : "them"} out and try again.`;
}

/**
 * Select the entries and refuse anything unsafe or unsupported. Returns the files sorted by their
 * position in the archive (each with its safe path and where its region ends), folders to create
 * and every rename. `fmt` is the archive's format (archive.js): it knows folders, unsupported
 * entries and its own corrupt or hostile cases.
 */
export function check(index, filter, fmt) {
  const problems = [];
  const unsupported = [];
  const files = [];
  const dirs = [];
  const renames = [];
  const leftOut = []; // links and the like: listed, not written, not an error
  const taken = new Map(); // lower-cased output path -> entry name

  for (const entry of index.entries) {
    if (!filter.matches(entry.name)) continue;
    const skip = fmt.leftOut?.(entry);
    if (skip) {
      leftOut.push([entry.name, skip]);
      continue;
    }
    const reason = fmt.unsupported(entry);
    if (reason) {
      problems.push(`${entry.name}: ${reason}`);
      unsupported.push([entry.name, reason]);
      continue;
    }
    let safe;
    try {
      safe = sanitizeEntryName(entry.name);
    } catch (e) {
      problems.push(`${JSON.stringify(entry.name)}: unsafe path, ${e.message}`);
      continue;
    }
    if (safe.changed) renames.push([entry.name, safe.path]);
    const key = safe.path.toLowerCase();
    const dir = fmt.isDir(entry);
    const keys = dir ? [key] : [key, `${key}.part`];
    let clash = null;
    for (const k of keys) {
      if (taken.has(k)) clash = taken.get(k);
      taken.set(k, entry.name);
    }
    if (clash != null) {
      problems.push(`${JSON.stringify(entry.name)} and ${JSON.stringify(clash)} would be written to the same file`);
      continue;
    }
    if (dir) {
      dirs.push(safe.parts);
      continue;
    }
    const placed = fmt.checkFile(index, entry);
    if (placed.problem) {
      problems.push(`${JSON.stringify(entry.name)}: ${placed.problem}`);
      continue;
    }
    files.push({ entry, parts: safe.parts, path: safe.path, regionEnd: placed.regionEnd });
  }

  if (problems.length) {
    const detail = describeProblems(problems);
    if (unsupported.length === problems.length) {
      throw coded("unsupported_entries", unsupportedMessage(unsupported), { detail });
    }
    throw failed(detail);
  }
  if (!files.length && !dirs.length) throw failed(filter.nothingSelected());
  files.sort((a, b) => a.entry.offset - b.entry.offset);
  fmt.checkFiles(files);
  return { files, dirs, renames, leftOut };
}

const regionLen = (f) => f.regionEnd - f.entry.offset;

/** Group files (sorted, non-overlapping) into about `jobs` spans, never bridging a big gap. */
export function splitSpans(files, jobs) {
  jobs = Math.max(1, jobs);
  const total = files.reduce((n, f) => n + regionLen(f), 0);
  const spans = [];
  let current = [];
  let currentBytes = 0;
  let closedBytes = 0;
  const close = () => {
    spans.push({ files: current, start: current[0].entry.offset, end: current[current.length - 1].regionEnd - 1 });
    current = [];
  };
  for (const file of files) {
    const prev = current[current.length - 1];
    if (prev) {
      const gap = Math.max(0, file.entry.offset - prev.regionEnd);
      const share = (total * (spans.length + 1)) / jobs;
      const balanced = spans.length + 1 < jobs && currentBytes >= MIN_SPAN_BYTES && closedBytes + currentBytes >= share;
      if (gap > GAP_THRESHOLD || balanced) {
        closedBytes += currentBytes;
        close();
        currentBytes = 0;
      }
    }
    currentBytes += regionLen(file);
    current.push(file);
  }
  if (current.length) close();
  return spans;
}
