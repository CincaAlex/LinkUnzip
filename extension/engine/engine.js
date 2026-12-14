// The browser engine: answers the same messages as the native helper (src/host.rs), so the
// popup and the background treat both alike.
//
// Requests: hello, inspect, list, search, measure, extract, cancel, entry, neighbors,
// tick_matches, sample. Replies: hello, index_progress, inspected, listing, search_results,
// measured, started, progress, done, cancelled, entry, neighbors, ticked, sampled, error. Every
// reply carries the request's `id`.
//
// The file list's selection comes as its ticks (`select: {marks}`, the nearest mark wins); the
// helper's `{paths, exclude}` still works.
//
// `inspect` and `extract` may name a zip inside the zip (`inner: [path, ...]`, a zip in a zip in
// a zip as a longer list). A stored inner zip is read with Range requests like any other; a
// compressed one only in one pass (`extract` with `stream: true`), as is a server without Range
// support. `extract` takes the zip's `password` when files in it are encrypted.

import { formatOfIndex, indexFromCache, readArchiveIndex } from "./archive.js";
import { Coded, describe } from "./errors.js";
import { extract } from "./extract.js";
import { Filter, listPath } from "./plan.js";
import { findParts, missingPart, partScheme, rarOldFromFirst, zipSplitFromLast } from "./parts.js";
import { MultiSource, Source, SubSource } from "./source.js";
import { streamExtract } from "./stream.js";
import { gzStreamExtract, tarGzList, tarGzStreamExtract, tarStreamExtract } from "./tar-pass.js";
import { zipSink } from "./zipwrite.js";
import { hostOf } from "../fmt.js";
import { needsParts } from "../names.js";
import { Tree, heldBack } from "./tree.js";
import { isEncrypted } from "./zip.js";

export const PROTOCOL = 2;
export const FEATURES = ["list", "search", "measure", "select", "resume", "error_codes", "preview", "marks", "neighbors", "tick_matches", "index_progress", "stream", "password", "inner", "sample"];
/** Inspected archives kept for browsing; older ones are read again when asked about. */
const KEEP_INSPECTED = 8;
/** Zips inside zips, at most this deep (which also stops a zip that holds itself). */
const MAX_INNER = 4;
/** index_progress messages, at most this often. */
const INDEX_PROGRESS_MS = 250;

/** The `n` biggest files, in one pass (sorting every entry for five of them costs far more). */
function largestFiles(entries, n, isDir) {
  const top = [];
  for (const e of entries) {
    if (isDir(e) || (top.length === n && e.usize <= top[n - 1].usize)) continue;
    let i = top.length < n ? top.length : n - 1;
    while (i > 0 && top[i - 1].usize < e.usize) i--;
    top.splice(i, 0, e);
    if (top.length > n) top.pop();
  }
  return top.map((e) => ({ name: e.name, size: e.usize }));
}

function report(src, index, tree) {
  const fmt = formatOfIndex(index);
  // The tree already added up files, sizes and the types Chrome's downloads hold back.
  const root = tree.folders[0];
  const files = root.files_count;
  const compressed = root.compressed;
  const extracted = root.size;
  let dirs = 0;
  const unsupported = [];
  const encryption = new Set();
  let encrypted = 0;
  let innerZips = 0;
  for (const e of index.entries) {
    if (fmt.isDir(e)) {
      dirs += 1;
      continue;
    }
    const why = fmt.unsupported(e);
    if (why) unsupported.push({ name: e.name, reason: why });
    else if (fmt.isLocked(e)) {
      encrypted += 1;
      encryption.add(fmt.encryption(e));
    }
    if (/\.zip$/i.test(e.name)) innerZips += 1;
  }
  const largest = largestFiles(index.entries, 5, fmt.isDir);
  return {
    url: src.url,
    mode: "range",
    format: fmt.kind,
    parts: src.parts?.length || 1,
    archive_size: src.size,
    etag: src.etag,
    last_modified: src.lastModified,
    files,
    dirs,
    entries_total: index.entries.length,
    dirs_total: tree.folderCount,
    index_bytes: src.indexBytes,
    compressed,
    extracted,
    normal_needs: src.size + extracted,
    linkunzip_needs: extracted,
    free: null,
    drive: null,
    normal_fits: null,
    linkunzip_fits: null,
    unsupported: unsupported.length,
    unsupported_sample: unsupported.slice(0, 3),
    encrypted,
    encryption: [...encryption],
    inner_zips: innerZips,
    inner: src.path ? innerPath(src) : [],
    largest,
    extensions: tree.extensions,
    index_cached: Boolean(index.cached),
    ...heldBack(new Map(Object.entries(root.held || {}))),
  };
}

/**
 * A measure with the blocks that can only be read from their start (7z folders, RAR solid
 * groups, a scanned .tar.gz as one block): each one's size and how much of it is read to reach
 * the last picked file. `compressed` becomes what the pick really costs to download.
 */
function withBlocks(m, src, index, filter, scanned) {
  const fmt = formatOfIndex(index);
  if (!fmt.blocks && !scanned) return m;
  const picked = index.entries.filter((e) => !fmt.isDir(e) && filter.matches(e.name));
  if (scanned) {
    const need = picked.reduce((end, e) => Math.max(end, e.zEnd || 0), 0);
    return { ...m, compressed: need, blocks: [{ packed: src.size, need, files: picked.length, picked: need }] };
  }
  const blocks = fmt.blocks(index, picked);
  if (!blocks.length) return m;
  const compressed = blocks.reduce((sum, b) => sum - b.picked + b.need, m.compressed);
  return { ...m, compressed: Math.max(0, compressed), blocks };
}

/** The chain of inner zip paths a SubSource stands for, outermost first. */
function innerPath(src) {
  const chain = [];
  for (let s = src; s?.path; s = s.outer) chain.unshift(s.path);
  return chain;
}

/** The inner zip's entry: by its path as the file list shows it. */
function findEntry(index, path) {
  const fmt = formatOfIndex(index);
  return index.entries.find((e) => !fmt.isDir(e) && listPath(e.name) === path) || null;
}

/**
 * A compressed (or encrypted) zip inside the zip as a body to read once from its first byte, the
 * way streamExtract wants it. Its CRC-32 is checked at the end like any file's.
 */
function entryStream(src, index, entry, password, signal) {
  const fmt = formatOfIndex(index);
  const body = fmt.body(src, { ...(fmt.previewEntry ? fmt.previewEntry(index, entry) : entry), regionEnd: fmt.regionEnd(index, entry) }, password, { signal });
  return { body, length: entry.usize, etag: src.etag, lastModified: src.lastModified, contentType: "application/zip" };
}

/** The one-pass reader a link's name asks for, when the request doesn't say. */
function onePassFormat(url) {
  let name = "";
  try {
    name = new URL(url).pathname.toLowerCase();
  } catch {
    // not a link: zip
  }
  if (/\.(tgz|tar\.gz)$/.test(name)) return "tar.gz";
  if (/\.gz$/.test(name)) return "gz";
  if (/\.tar$/.test(name)) return "tar";
  return "zip";
}

/** The name of the last entry `filter` picks, in archive order (a one pass can stop after it). */
function lastPicked(entries, filter) {
  for (let i = entries.length - 1; i >= 0; i--) if (filter.matches(entries[i].name)) return entries[i].name;
  return undefined;
}

/**
 * `post(message)` sends a reply; `openSink(target, job)` turns an extract request's `target` into
 * a sink (fsa-sink.js or dl-sink.js), with a `label` for messages. `job` is the job's id.
 * `indexCache` ({get, put}, store.js) keeps indexes read before, so they aren't downloaded again.
 */
export function createEngine({ post, openSink, version = "0", indexCache = null }) {
  const inspected = new Map(); // id -> { src, index, tree }
  const running = new Map(); // id -> AbortController

  const reply = (type, id, body = {}) => post({ ...body, type, id });
  const fail = (id, e, url) => {
    const d = describe(e);
    post({ type: "error", id, ...d, host: (url && hostOf(url)) || undefined });
  };

  function keep(id, value) {
    inspected.delete(id);
    inspected.set(id, value);
    while (inspected.size > KEEP_INSPECTED) inspected.delete(inspected.keys().next().value);
  }

  function withTree(id, answer) {
    const known = inspected.get(id);
    if (!known) return fail(id, new Coded("unknown_job", `no inspected archive with id ${JSON.stringify(id)}`));
    try {
      answer(known);
    } catch (e) {
      fail(id, e);
    }
  }

  /** The index of `src`: from the cache when this exact version was read before, else fetched. */
  async function loadIndex(src, onProgress, password = null) {
    const key = src.identityKey();
    if (key && indexCache) {
      const raw = await indexCache.get(key).catch(() => null);
      if (raw) {
        try {
          return { ...indexFromCache(raw), cached: true };
        } catch {
          // A damaged entry: read the index again.
        }
      }
    }
    const index = await readArchiveIndex(src, { onProgress, password });
    // A list that needed the password to read is not kept on disk.
    if (key && indexCache && !index.raw.encryptedList) indexCache.put(key, index.raw, { url: src.url, size: src.size }).catch(() => {});
    return index;
  }

  /**
   * The archive at the request's link: one file, or every part of an archive in several files
   * (`m.parts` when the page listed them, else found from the link's name).
   */
  async function openArchive(m, signal) {
    const opts = { credentials: m.credentials, signal };
    if (m.parts?.length > 1) return MultiSource.probe(m.parts, { ...opts, split: m.split || "cut" });
    const scheme = partScheme(m.url);
    if (!scheme) return Source.probe(m.url, opts);
    // x.z03 of a split zip: its .zip holds the index, and says how many parts there are.
    if (scheme.scheme === "zipsplit") return Source.probe(scheme.last, opts);
    // Cut files and RAR volumes: every part from the first, whichever one the link names.
    const probed = new Map();
    const exists = async (url) => {
      try {
        probed.set(url, await Source.probe(url, opts));
        return true;
      } catch (e) {
        if (e?.code === "not_found") return false;
        throw e;
      }
    };
    const urls = await findParts(scheme, { exists });
    if (urls.length === 1) return probed.get(urls[0]);
    return new MultiSource(urls.map((u) => probed.get(u)), scheme.scheme === "cut" ? "cut" : "volumes");
  }

  /** The volumes found end with one that says another follows: name the one that's missing. */
  function nextVolumeMissing(multi, e) {
    const first = multi.parts[0].url;
    const scheme = partScheme(first) || rarOldFromFirst(first);
    if (!scheme) return e;
    return missingPart(multi.parts.length, scheme.nameAt(multi.parts.length));
  }

  /**
   * The index of `src`; a split zip's last part, or the first volume of a RAR archive with the
   * old names (x.rar, x.r00 ...), brings in its other parts first.
   */
  async function indexOf(src, m, signal, onProgress) {
    try {
      return { src, index: await loadIndex(src, onProgress, m.password ?? null) };
    } catch (e) {
      if (e?.code === "split_rar" && src.parts) throw nextVolumeMissing(src, e);
      if ((e?.code !== "split_zip" && e?.code !== "split_rar") || src.parts) throw e;
      const scheme = e.code === "split_zip" ? zipSplitFromLast(src.url, e.disks) : rarOldFromFirst(src.url);
      if (!scheme) {
        if (e.code === "split_rar") throw new Coded("part_missing", "This RAR archive continues in more volumes, and their names can't be worked out from this link.", { detail: e.message });
        throw e;
      }
      const opts = { credentials: m.credentials, signal };
      const exists = async (url) => {
        try {
          await Source.probe(url, opts);
          return true;
        } catch (err) {
          if (err?.code === "not_found") return false;
          throw err;
        }
      };
      const urls = await findParts(scheme, { exists, count: e.code === "split_zip" ? e.disks : null });
      const multi = await MultiSource.probe(urls, { ...opts, split: e.code === "split_zip" ? "disks" : "volumes" });
      try {
        return { src: multi, index: await loadIndex(multi, onProgress, m.password ?? null) };
      } catch (err) {
        throw err?.code === "split_rar" ? nextVolumeMissing(multi, err) : err;
      }
    }
  }

  /**
   * The zip a request is about: the link's, or the zip inside it that `inner` names. `{src,
   * index}`, or `{compressed: {src, index, entry}}` for an inner zip that can only be read in one
   * pass (compressed or encrypted inside the outer one).
   */
  async function resolve(m, signal, onProgress) {
    const inner = m.inner || [];
    if (inner.length > MAX_INNER) throw new Coded("bad_request", `zips inside zips are opened ${MAX_INNER} levels deep at most`);
    let src = await openArchive(m, signal);
    let first = await indexOf(src, m, signal, inner.length ? undefined : onProgress);
    src = first.src;
    for (let i = 0; i < inner.length; i++) {
      const index = first ? first.index : await loadIndex(src);
      first = null;
      const entry = findEntry(index, inner[i]);
      if (!entry) throw new Coded("bad_request", `there is no file ${JSON.stringify(inner[i])} in the zip`);
      const fmt = formatOfIndex(index);
      if (!fmt.storedAsIs(entry)) {
        if (i < inner.length - 1) {
          throw new Coded("unsupported_entries", `${inner[i]} is compressed inside its zip, so the zips inside it can't be opened one by one.`);
        }
        return { compressed: { src, index, entry } };
      }
      src = await SubSource.open(src, entry, inner[i], fmt.regionEnd(index, entry), fmt);
    }
    return first || { src, index: await loadIndex(src, onProgress) };
  }

  const compressedInner = (entry) =>
    new Coded(
      "inner_compressed",
      `${listPath(entry.name).split("/").pop()} is ${isEncrypted(entry) ? "encrypted" : "compressed"} inside the zip, so it can only be read from start to end: no file list, but LinkUnzip can extract all of it in one pass.`,
      { detail: `${entry.name}: method ${entry.method}, flags ${entry.flags}` },
    );

  /**
   * A read of the index under `id`. One still going under the same id stops: it would keep
   * downloading, and a cancel could no longer reach it.
   */
  function startRead(id) {
    const ctl = new AbortController();
    running.get(id)?.abort("replaced");
    running.set(id, ctl);
    return ctl;
  }

  /** A newer read took this one's place: it says nothing more, or it would overwrite that one. */
  const replaced = (id, ctl) => running.get(id) !== ctl || ctl.signal.reason === "replaced";

  async function inspect(m) {
    const { id, url } = m;
    const ctl = startRead(id);
    try {
      let last = 0;
      const r = await resolve(m, ctl.signal, (received, total) => {
        if (replaced(id, ctl)) return;
        const now = Date.now();
        if (received && received < total && now - last < INDEX_PROGRESS_MS) return;
        last = now;
        reply("index_progress", id, { received, total });
      });
      if (r.compressed) throw compressedInner(r.compressed.entry);
      const { src, index } = r;
      if (replaced(id, ctl)) return;
      const tree = new Tree(index.entries, formatOfIndex(index));
      keep(id, { src, index, tree, inner: (m.inner || []).join("\n") });
      reply("inspected", id, { report: withBlocks(report(src, index, tree), src, index, new Filter(), false) });
    } catch (e) {
      if (!replaced(id, ctl)) fail(id, e, url);
    } finally {
      // A second read under the same id may have started meanwhile: its entry stays.
      if (running.get(id) === ctl) running.delete(id);
    }
  }

  /** The link's zip and its index for an extraction, reusing the one read for the Cost Analysis. */
  async function sourceForExtract(m, signal) {
    if (m.inner?.length) {
      const r = await resolve(m, signal);
      if (r.compressed) throw compressedInner(r.compressed.entry);
      return r;
    }
    const src = await openArchive(m, signal);
    // The index read for the Cost Analysis is still good if the file didn't change since.
    const known = inspected.get(String(m.id).split(":")[0]);
    const same = known && !known.inner && known.src.url === m.url && known.src.size === src.size && known.src.etag === src.etag && known.src.lastModified === src.lastModified;
    if (!same) return indexOf(src, m, signal);
    // Still part of what this job downloaded, just earlier.
    src.indexBytes += known.src.indexBytes;
    src.indexRequests += known.src.indexRequests;
    return { src, index: known.index };
  }

  /** One pass from the first byte: a server without Range support, or a compressed inner zip. */
  async function runStream(m, sink, filter, signal, onProgress) {
    let open;
    if (m.inner?.length) {
      const r = await resolve(m, signal);
      if (!r.compressed) {
        // Stored inside: Range requests work after all.
        return extract({ src: r.src, index: r.index, filter, sink, jobs: m.jobs || 4, resume: Boolean(m.resume), password: m.password ?? null, signal, onProgress });
      }
      const { src, index, entry } = r.compressed;
      open = () => entryStream(src, index, entry, m.password ?? null, signal);
    }
    const opts = { url: m.url, credentials: m.credentials, open, sink, filter, resume: Boolean(m.resume), password: m.password ?? null, signal, onProgress };
    // 7z, RAR, ISO and archives in parts have no one-pass reader: never the zip one for them.
    if (!m.inner?.length && !m.format && (needsParts(m.url) || m.parts?.length)) {
      throw new Coded("no_range", "this archive can only be read with Range requests (parts of the file), and it can't be extracted in one pass");
    }
    const format = m.inner?.length ? "zip" : m.format || onePassFormat(m.url);
    if (format === "tar.gz") {
      // After "Show the file list first": stop once the last picked file is in.
      const scanned = inspected.get(String(m.id).split(":")[0]);
      const stopAfter = scanned?.scanned ? lastPicked(scanned.index.entries, filter) : undefined;
      return tarGzStreamExtract({ ...opts, stopAfter });
    }
    if (format === "gz") return gzStreamExtract(opts);
    if (format === "tar") return tarStreamExtract(opts);
    return streamExtract(opts);
  }

  /**
   * "Show the file list first" for a .tar.gz: read it once from its first byte, listing every file
   * and where its data ends in the compressed file. The list then works like any other; extracting
   * from it reads from the first byte again, up to the last picked file.
   */
  async function scan(m) {
    const { id, url } = m;
    const ctl = startRead(id);
    try {
      let last = 0;
      const r = await tarGzList({
        url,
        credentials: m.credentials,
        signal: ctl.signal,
        onProgress: (received, total, files) => {
          if (replaced(id, ctl)) return;
          const now = Date.now();
          if (now - last < INDEX_PROGRESS_MS) return;
          last = now;
          reply("index_progress", id, { received, total, files });
        },
      });
      const index = { kind: "tar", entries: r.entries, raw: null };
      const src = { url, size: r.compressedEnd, indexBytes: r.compressedEnd, toJSON: () => ({ url }) };
      if (replaced(id, ctl)) return;
      const tree = new Tree(index.entries, formatOfIndex(index));
      keep(id, { src, index, tree, inner: "", scanned: true });
      reply("inspected", id, { report: { ...withBlocks(report(src, index, tree), src, index, new Filter(), true), mode: "one_pass", format: "tar.gz", unpacked_size: r.unpacked } });
    } catch (e) {
      if (!replaced(id, ctl)) fail(id, e, url);
    } finally {
      if (running.get(id) === ctl) running.delete(id);
    }
  }

  async function runExtract(m) {
    const ctl = new AbortController();
    running.set(m.id, ctl);
    let sink = null;
    let last = null;
    try {
      sink = await openSink(m.target, String(m.id).split(":")[0]);
      // "Save as one zip": the files go into one new zip in that folder (or Downloads).
      if (m.asZip) sink = zipSink(sink, m.asZip.name, `${sink.label} > ${m.asZip.name}`);
      reply("started", m.id, { output: sink.label });
      const filter = new Filter(m.include || [], m.select);
      const onProgress = (p) => {
        last = p;
        post({ ...p, id: m.id });
      };
      let summary;
      if (m.stream) summary = await runStream(m, sink, filter, ctl.signal, onProgress);
      else {
        const { src, index } = await sourceForExtract(m, ctl.signal);
        summary = await extract({
          src,
          index,
          filter,
          sink,
          jobs: m.jobs || 4,
          resume: Boolean(m.resume),
          password: m.password ?? null,
          signal: ctl.signal,
          onProgress,
        });
      }
      reply("done", m.id, { ...summary, output: sink.label });
    } catch (e) {
      if (ctl.signal.aborted && ctl.signal.reason === "cancel") {
        reply("cancelled", m.id, { output: sink?.label, files_done: last?.files_done || 0, extracted_bytes: last?.extracted || 0 });
      } else {
        fail(m.id, e, m.url);
      }
    } finally {
      if (running.get(m.id) === ctl) running.delete(m.id);
    }
  }

  return {
    get busy() {
      return running.size > 0;
    },

    handle(m) {
      switch (m?.type) {
        case "hello":
          return post({ type: "hello", version, protocol: PROTOCOL, features: FEATURES, os: "browser", engine: "browser", downloads_dir: "", running: [...running.keys()] });
        case "inspect":
          return inspect(m);
        case "scan":
          return scan(m);
        case "extract":
          return runExtract(m);
        case "cancel":
          running.get(m.id)?.abort("cancel");
          return;
        case "list":
          return withTree(m.id, ({ tree }) => {
            const page = tree.list(m.dir || "", m.offset || 0, m.limit || 500);
            if (!page) throw new Coded("bad_request", `there is no folder ${JSON.stringify(m.dir)} in the archive`);
            reply("listing", m.id, page);
          });
        case "search":
          return withTree(m.id, ({ tree }) => {
            const r = tree.find(m.query || "", m.limit || 200);
            reply("search_results", m.id, { query: m.query, ...r });
          });
        case "measure":
          return withTree(m.id, ({ src, index, tree, scanned }) => {
            const filter = new Filter([], m.select);
            reply("measured", m.id, withBlocks(tree.measure(filter), src, index, filter, scanned));
          });
        case "entry":
          // What the viewer needs to read one file itself: where it is and how it's stored.
          return withTree(m.id, ({ src, index, tree, scanned }) => {
            if (scanned) throw new Coded("one_pass", "Files in a .tar.gz can't be previewed: it can only be read from its first byte.");
            const e = tree.entryAt(m.path);
            if (!e) throw new Coded("bad_request", `there is no file ${JSON.stringify(m.path)} in the archive`);
            const fmt = formatOfIndex(index);
            reply("entry", m.id, { path: m.path, format: fmt.kind, source: src.toJSON(), entry: { ...(fmt.previewEntry ? fmt.previewEntry(index, e) : e), regionEnd: fmt.regionEnd(index, e) }, unsupported: fmt.unsupported(e), encrypted: fmt.isLocked(e) });
          });
        case "neighbors":
          // The viewer's Previous / Next: the files around this one in its folder.
          return withTree(m.id, ({ tree }) => {
            const n = tree.neighbors(m.path);
            if (!n) throw new Coded("bad_request", `there is no file ${JSON.stringify(m.path)} in the archive`);
            reply("neighbors", m.id, { path: m.path, ...n });
          });
        case "tick_matches":
          // "Select all results": every file the search finds, ticked (or not) on top of the
          // marks, said with as few marks as possible.
          return withTree(m.id, ({ tree }) => {
            reply("ticked", m.id, { query: m.query, ...tree.tickMatches(m.marks, m.query || "", m.ticked !== false) });
          });
        case "sample":
          // "Pick N at random": a reproducible sample (same seed, same files), as marks.
          return withTree(m.id, ({ tree }) => {
            const scope = typeof m.scope === "string" ? m.scope : "";
            if (!tree.byPath.has(scope)) throw new Coded("bad_request", `there is no folder ${JSON.stringify(scope)} in the archive`);
            const r = tree.sample({ scope, query: String(m.query || ""), ext: String(m.ext || ""), n: m.n, seed: m.seed });
            reply("sampled", m.id, { scope, query: m.query || "", ext: m.ext || "", ...r });
          });
        default:
          return fail(m?.id, new Coded("bad_request", `unknown request ${JSON.stringify(m?.type)}`));
      }
    },
  };
}
