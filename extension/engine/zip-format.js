// The zip format as the rest of the engine sees it: one object with the same members every
// archive format has (archive.js lists them). The work itself stays in zip.js (the index),
// entry.js (one entry's data) and crypto.js (passwords); this file only puts them behind the
// common interface and holds the checks that only make sense for zips.

import { encryptionOf } from "./crypto.js";
import { checkEnd, checkPassword, dataStartOf, decryptorFor, entryBody, entryChunks, seekToData } from "./entry.js";
import { failed } from "./errors.js";
import { splitSpans } from "./plan.js";
import { LOCAL_FIXED_LEN, METHOD_STORED, indexFromRaw, isDir, isEncrypted, needsPassword, readIndex, unsupportedReason, unsupportedShort } from "./zip.js";

/**
 * `offset -> where that entry's region ends`: the next entry's start, or the central directory.
 * Built once per index (sorted offsets, binary search) and kept on it.
 */
export function regionEndOf(index) {
  if (!index.regionEnd) {
    const offsets = [...new Set([...index.entries.map((e) => e.offset), index.centralDirOffset])].sort((a, b) => a - b);
    index.regionEnd = (offset) => {
      let lo = 0;
      let hi = offsets.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (offsets[mid] <= offset) lo = mid + 1;
        else hi = mid;
      }
      return offsets[lo];
    };
  }
  return index.regionEnd;
}

export const zipFormat = {
  kind: "zip",

  async readIndex(src, opts) {
    return { ...(await readIndex(src, opts)), kind: "zip" };
  },

  indexFromRaw(raw) {
    return { ...indexFromRaw(raw), kind: "zip" };
  },

  isDir,
  isLocked: needsPassword,
  unsupported: unsupportedReason,
  unsupportedShort,
  /** "aes" or "zipcrypto" for a file LinkUnzip opens with the password, else null. */
  encryption: (e) => (needsPassword(e) ? encryptionOf(e) : null),
  /** Can this entry be read with Range requests on its own (a zip inside the zip)? */
  storedAsIs: (e) => e.method === METHOD_STORED && !isEncrypted(e),
  /** Can a dropped connection go on from the next byte of this entry's data? */
  carriesOn: (e) => e.method === METHOD_STORED && !needsPassword(e),

  /** Where `e`'s region ends, as the viewer and the preview worker need it. */
  regionEnd: (index, e) => regionEndOf(index)(e.offset),

  /** A problem with one picked file that makes the archive corrupt or hostile, else `{regionEnd}`. */
  checkFile(index, entry) {
    const end = regionEndOf(index)(entry.offset);
    if (end === undefined || entry.offset + LOCAL_FIXED_LEN + entry.csize > end) return { problem: "its data overlaps the next entry (corrupt or hostile archive)" };
    if (entry.method === 0 && !isEncrypted(entry) && entry.csize !== entry.usize) return { problem: "stored entry whose compressed and uncompressed sizes differ" };
    return { regionEnd: end };
  },

  /** Problems that only show across the picked files (sorted by position): two names, one piece of data. */
  checkFiles(files) {
    for (let i = 1; i < files.length; i++) {
      if (files[i].entry.offset === files[i - 1].entry.offset) {
        throw failed(`${JSON.stringify(files[i - 1].entry.name)} and ${JSON.stringify(files[i].entry.name)} share the same data in the archive (hostile archive)`);
      }
    }
  },

  /** The picked files as byte ranges to fetch, about `jobs` of them. */
  units: (files, jobs) => splitSpans(files, jobs),

  /** Check the password on one locked entry before anything is written. */
  checkPassword,

  /** `reader` is at the entry's region: move to its data and return its decryptor (or null). */
  async openEntry(reader, entry, password) {
    await seekToData(reader, entry);
    return decryptorFor(reader, entry, password);
  },

  chunks: entryChunks,
  checkEnd,

  /** The entry's bytes as a stream, read on its own (viewer, preview worker, inner zips). */
  body: (src, entry, password, opts) => entryBody(src, entry, entry.regionEnd, password, opts),

  /** Where a stored entry's data starts in `src` (the preview worker seeks in it). */
  dataStart: dataStartOf,
};
