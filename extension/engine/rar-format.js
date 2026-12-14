// RAR archives (RAR 1.5 to 4.x and RAR5) behind the common format interface (archive.js). The
// headers and the decoders are in rar/ (see rar/index.js); this file reads the headers over Range
// requests, one volume after another, and maps RAR's entries onto the engine's.
//
// Two things differ from zips:
// * Volumes: an archive in several files (x.part1.rar ...) arrives as a MultiSource whose parts
//   are the volumes. A file may continue from one volume into the next ("pieces"); the headers
//   between its pieces are skipped while reading.
// * Solid archives: a file of a solid archive can only be decoded after every file before it in
//   its solid group (back to the last file that starts a new one). The group is fetched and
//   decoded from its start; files before the picked ones are decoded and dropped. The cost screen
//   shows what that costs.

import { Coded, coded, failed } from "./errors.js";
import { splitSpans } from "./plan.js";
import { ByteReader } from "./source.js";
import { collectEntries, createRarUnpacker, deriveRarKey, parseRarBlocks } from "./rar/index.js";

const FIRST_WINDOW = 64 * 1024;
// Headers far apart (big files): fetch just the next header. A header takes about 100 bytes, and
// on a slow server a 64 KB request takes about four times as long as a 4 KB one.
const HOP_WINDOW = 4 * 1024;
const MAX_WINDOW = 4 * 1024 * 1024;
const CHUNK = 256 * 1024;
const EMPTY = new Uint8Array(0);

/** `{volume, offset, size}` of one volume: where it starts in the source and how long it is. */
function volumesOf(src) {
  if (src.parts && src.split === "volumes") return src.parts.map((p, i) => ({ start: src.partStart(i), size: p.size }));
  return [{ start: 0, size: src.size }];
}

// Entries travel in messages (to the viewer, the preview worker, the index cache), so the byte
// arrays of the encryption record are kept as hex.
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));

function wireEncryption(enc) {
  if (!enc) return null;
  const out = {};
  for (const [k, v] of Object.entries(enc)) out[k] = v instanceof Uint8Array ? { hex: toHex(v) } : v;
  return out;
}

function liveEncryption(enc) {
  if (!enc) return null;
  const out = {};
  for (const [k, v] of Object.entries(enc)) out[k] = v && typeof v === "object" && typeof v.hex === "string" ? fromHex(v.hex) : v;
  return out;
}

/** The rar/ descriptor of an engine entry, with its byte arrays back. */
const descriptor = (e) => ({ ...e.rar, encryption: liveEncryption(e.rar.encryption) });

/** RAR's entry descriptors as engine entries, with absolute piece positions and solid groups. */
function toEntries(descs, vols) {
  let group = -1;
  return descs.map((d, i) => {
    const pieces = d.pieces.map((p) => {
      const v = vols[p.volume];
      if (!v || p.offset < 0 || p.offset + p.size > v.size) throw failed(`${JSON.stringify(d.name)}: its data lies outside the archive (corrupt archive)`);
      return [v.start + p.offset, p.size];
    });
    // A group starts at every file that doesn't need the one before it.
    if (!d.dir && !d.solid) group = i;
    const e = {
      name: d.dir ? `${d.name.replace(/\/+$/, "")}/` : d.name,
      offset: pieces[0][0],
      csize: d.packedSize,
      usize: d.dir ? 0 : d.size,
      // MAC checksums (keyed with the password) can't be compared with a file on disk.
      crc: d.mac || d.dir ? null : d.crc32,
      mtime: d.mtime ?? null,
      index: i,
      group: d.solid && group >= 0 ? group : i,
      pieces,
      rar: { ...d, pieces: undefined, encryption: wireEncryption(d.encryption) },
    };
    return e;
  });
}

/** Read every header of every volume, windows growing while they keep holding headers. */
async function readHeaders(src, { password = null, signal, onProgress } = {}) {
  const vols = volumesOf(src);
  const blocks = [];
  let requests = 0;
  let bytes = 0;
  let version = 0;
  let encryptedList = false;
  for (let v = 0; v < vols.length; v++) {
    const { start, size } = vols[v];
    let state = null;
    let offset = 0;
    let need = 0;
    let window = FIRST_WINDOW;
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      if (offset >= size) throw failed(`volume ${v + 1} of the RAR archive ends before its end header`);
      const len = Math.min(size - offset, Math.max(window, need));
      const buf = await src.getBytes(start + offset, start + offset + len - 1);
      requests += 1;
      bytes += buf.length;
      const r = await parseRarBlocks(buf, offset, { state, password, volume: v, size });
      state = r.state;
      version = r.version;
      encryptedList ||= Boolean(state.encrypted || state.blockKey);
      blocks.push(...r.blocks);
      onProgress?.(start + Math.min(r.next, size), src.size);
      if (r.end) {
        if (v === vols.length - 1 && r.moreVolumes) {
          throw Object.assign(new Coded("split_rar", "This RAR archive continues in more volumes."), { firstVolume: v === 0 });
        }
        break;
      }
      // Many headers in one window: the next can be larger (small files sit close together). Few,
      // far apart: the next window only needs to hold the next header.
      const apart = r.blocks.length ? (r.next - offset) / r.blocks.length : Infinity;
      window = r.blocks.length > 2 ? Math.min(MAX_WINDOW, Math.max(FIRST_WINDOW, window * 2)) : apart > FIRST_WINDOW ? HOP_WINDOW : FIRST_WINDOW;
      offset = r.next;
      need = r.need;
    }
  }
  return { blocks, vols, requests, bytes, version, encryptedList };
}

/** The bytes of one entry's pieces from `reader`, chunk by chunk, the headers between skipped. */
async function* packedChunks(reader, e, onData) {
  for (const [at, size] of e.pieces) {
    await reader.skipTo(at);
    let left = size;
    while (left > 0) {
      const c = await reader.next(Math.min(left, CHUNK));
      left -= c.length;
      onData(c.length);
      yield c;
    }
  }
}

/** Keys per encryption record: RAR5 derives with many rounds, and a solid group shares one salt. */
async function keyFor(unit, d, password) {
  if (!d.encrypted) return null;
  const k = JSON.stringify(d.encryption, (_, v) => (v instanceof Uint8Array ? toHex(v) : v));
  if (!unit) return deriveRarKey(d, password);
  if (!unit.keys.has(k)) unit.keys.set(k, await deriveRarKey(d, password));
  return unit.keys.get(k);
}

/** Decode `e` completely and drop the output (a file before the picked ones in a solid group). */
async function decodeAndDrop(reader, e, unit) {
  const d = descriptor(e);
  const u = createRarUnpacker(d, { solidState: unit.solidState, key: await keyFor(unit, d, unit.password) });
  for await (const c of packedChunks(reader, e, unit.onData)) u.push(c, false);
  u.push(EMPTY, true);
  unit.solidState = u.solidState;
}

export const rarFormat = {
  kind: "rar",

  async readIndex(src, opts = {}) {
    const { blocks, vols, version, encryptedList } = await readHeaders(src, opts);
    const entries = toEntries(collectEntries(blocks), vols);
    const raw = { entries, version, encryptedList, volumes: vols.length, solid: blocks.some((b) => b.kind === "main" && b.solid) || entries.some((e) => e.group !== e.index) };
    return this.indexFromRaw(raw);
  },

  indexFromRaw(raw) {
    return { kind: "rar", entries: raw.entries, version: raw.version, solid: raw.solid, raw };
  },

  isDir: (e) => e.name.endsWith("/"),
  isLocked: (e) => Boolean(e.rar.encrypted) && !e.rar.unsupported,

  unsupported: (e) => (e.rar.dir ? null : e.rar.unsupported || null),

  /** Links are listed and left out: making them needs the file system's own links. */
  leftOut: (e) => (e.rar.isLink ? (e.rar.linkType === 4 ? "a hard link" : "a link") : null),

  unsupportedShort(e) {
    if (e.rar.dir) return null;
    if (e.rar.isLink) return "link";
    if (!e.rar.unsupported) return null;
    return e.rar.encryption && (e.rar.encryption.unknown || e.rar.encryption.kind === "rar2") ? "encrypted" : "unsupported";
  },

  encryption: (e) => (e.rar.encrypted ? (e.rar.encryption?.kind === "rar5" ? "AES-256" : "AES-128") : null),

  /** Stored, not encrypted, in one piece: its bytes are a plain range of the archive. */
  storedAsIs: (e) => e.rar.method === 0 && !e.rar.encrypted && !e.rar.dir && !e.rar.isLink && e.pieces.length === 1,
  carriesOn: () => false,

  regionEnd: (index, e) => {
    const [at, size] = e.pieces[e.pieces.length - 1];
    return at + size;
  },

  checkFile(index, e) {
    if (e.group !== e.index && !index.entries[e.group]) return { problem: "its solid group starts at a file that isn't there (corrupt archive)" };
    return { regionEnd: rarFormat.regionEnd(index, e) };
  },

  checkFiles(files) {
    for (let i = 1; i < files.length; i++) {
      const a = files[i - 1].entry;
      const b = files[i].entry;
      if (a.offset === b.offset && a.csize > 0) {
        throw failed(`${JSON.stringify(a.name)} and ${JSON.stringify(b.name)} share the same data in the archive (hostile archive)`);
      }
    }
  },

  /**
   * Files that need no other file go in spans of neighbours, as zips do. Files of a solid group
   * go in one span per group, starting at the group's first file; `span.chain` lists every file
   * from there to the last picked one, all of which are decoded in order, and every request
   * for the span starts at `span.from`.
   */
  units(files, jobs, index) {
    const alone = [];
    const groups = new Map();
    for (const f of files) {
      const e = f.entry;
      if (e.group === e.index && !index?.solid) alone.push(f);
      else {
        if (!groups.has(e.group)) groups.set(e.group, []);
        groups.get(e.group).push(f);
      }
    }
    const spans = alone.length ? splitSpans(alone, jobs) : [];
    for (const [g, picked] of groups) {
      picked.sort((a, b) => a.entry.index - b.entry.index);
      const last = picked[picked.length - 1];
      const chain = index.entries.slice(g, last.entry.index + 1).filter((e) => !e.rar.dir);
      const from = index.entries[g].offset;
      spans.push({ files: picked, start: from, from, end: last.regionEnd - 1, chain });
    }
    return spans.sort((a, b) => a.start - b.start);
  },

  /** Check the password on one locked entry before anything is written (RAR5 has a check value). */
  async checkPassword(src, e, password) {
    if (!e.rar.encrypted) return;
    if (password == null || password === "") throw coded("password_needed", `${JSON.stringify(e.name)} is encrypted`);
    await deriveRarKey(descriptor(e), password);
  },

  /** A span of a solid group: the decoder state runs across its files. */
  async openUnit(reader, span, password) {
    if (!span.chain) return null;
    return { chain: span.chain, next: 0, solidState: null, password, keys: new Map(), onData: () => {} };
  },

  async openEntry(reader, e, password, unit) {
    if (unit) {
      while (unit.next < unit.chain.length && unit.chain[unit.next].index < e.index) {
        await decodeAndDrop(reader, unit.chain[unit.next], unit);
        unit.next += 1;
      }
    }
    const d = descriptor(e);
    const key = await keyFor(unit, d, password);
    return { u: createRarUnpacker(d, { solidState: unit ? unit.solidState : null, key }), unit };
  },

  /** The unpacked bytes; the decoder checks the CRC-32 or BLAKE2sp (keyed or not) at the end. */
  async *chunks(reader, e, onData, from, dec) {
    if (dec.unit) dec.unit.onData = onData;
    for await (const c of packedChunks(reader, e, onData)) {
      for (const out of dec.u.push(c, false)) yield out;
    }
    for (const out of dec.u.push(EMPTY, true)) yield out;
    if (dec.unit) {
      dec.unit.solidState = dec.u.solidState;
      dec.unit.next += 1;
    }
  },

  checkEnd(e, size) {
    if (size !== e.usize) throw failed(`size mismatch: the entry says ${e.usize} bytes, the data gave ${size}`);
  },

  /**
   * The entry's bytes as a stream, for the viewer and the preview worker. A file of a solid group
   * needs `e.chain` (the group's files before it, see previewEntry): they are decoded first.
   */
  body(src, e, password, { skip = 0, limit = Infinity, signal, onData = () => {} } = {}) {
    let reader = null;
    let gen = null;
    let size = 0;
    let sent = 0;
    const stop = () => {
      gen?.return();
      reader?.cancel();
    };
    return new ReadableStream({
      async pull(controller) {
        try {
          if (!gen) {
            const chain = e.chain || [];
            const start = chain.length ? chain[0].offset : e.offset;
            const resp = await src.openRange(start, rarFormat.regionEnd(null, e) - 1, signal);
            reader = new ByteReader(resp.body, start, onData);
            const unit = chain.length ? { chain, next: 0, solidState: null, password, keys: new Map(), onData: () => {} } : null;
            gen = rarFormat.chunks(reader, e, () => {}, 0, await rarFormat.openEntry(reader, e, password, unit));
          }
          for (;;) {
            const r = await gen.next();
            if (r.done) {
              rarFormat.checkEnd(e, size);
              return controller.close();
            }
            const at = size;
            size += r.value.length;
            if (size <= skip) continue;
            let part = at < skip ? r.value.subarray(skip - at) : r.value;
            if (sent + part.length > limit) part = part.subarray(0, limit - sent);
            sent += part.length;
            controller.enqueue(part);
            if (sent >= limit) {
              stop();
              return controller.close();
            }
            return;
          }
        } catch (err) {
          stop();
          controller.error(err);
        }
      },
      cancel: stop,
    });
  },

  /**
   * The solid groups the picked entries fall in, for the cost screen: each group's packed size
   * and how much of it is read to reach its last picked file (`need`, which replaces the picked
   * files' own sizes, `picked`, in the download total). Groups of one file are
   * left out: they cost what a file in a zip costs.
   */
  blocks(index, picked) {
    const last = new Map();
    for (const e of picked) {
      const c = last.get(e.group) || { at: -1, files: 0, own: 0 };
      c.files += 1;
      c.own += e.csize;
      c.at = Math.max(c.at, e.index);
      last.set(e.group, c);
    }
    const out = [];
    for (const [g, { at, files, own }] of last) {
      let packed = 0;
      let need = 0;
      let members = 0;
      for (let i = g; i < index.entries.length; i++) {
        const e = index.entries[i];
        if (i > g && e.group !== g) break;
        if (e.rar.dir) continue;
        members += 1;
        packed += e.csize;
        if (i <= at) need += e.csize;
      }
      if (members > 1) out.push({ packed, need, files, picked: own });
    }
    return out;
  },

  /** The entry as the viewer gets it: a file of a solid group carries the files it depends on. */
  previewEntry(index, e) {
    if (e.group === e.index && !index.solid) return e;
    return { ...e, chain: index.entries.slice(e.group, e.index).filter((x) => !x.rar.dir) };
  },

  dataStart: async (src, e) => e.pieces[0][0],
};
