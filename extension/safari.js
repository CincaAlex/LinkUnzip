// Safari only. Two stand-ins for what Chrome gives the background worker:
//
// * inlineEnginePort(): the browser engine (engine/), run inside the background page instead of
//   an offscreen page. It reads the index and answers list, search and measure; it has nowhere
//   to write (no chrome.downloads, no folder picker), so extracting goes to the Mac app.
// * appSink(): where that engine writes what it extracts itself (password-protected zips, zips
//   inside zips, links that need Safari's login): a folder of Downloads, through the Mac app
//   (src/appfs.rs), since Safari gives an extension no folder of its own.
// * nativePort(): the Mac app that carries the extension, speaking the helper's protocol
//   (src/host.rs). Safari's native messaging is one question, one answer, so the replies the
//   helper sends on its own (progress, done) are fetched by asking again while anything runs.

import { createEngine } from "./engine/engine.js";
import { Coded } from "./engine/errors.js";
import { JOURNAL_NAME } from "./engine/plan.js";
import { folderLabel } from "./folder.js";
import { t } from "./i18n.js";
import { indexCache } from "./store.js";

const APP = "application.id"; // Safari sends every native message to the containing app

/** Into the Mac app's log (Console, subsystem dev.linkunzip.mac.Extension): Safari shows a
 * background page's errors only in its Web Inspector. */
export function report(e) {
  const text = `${e?.message || e}\n${e?.stack || ""}`.slice(0, 2000);
  console.error(e);
  try {
    chrome.runtime.sendNativeMessage(APP, { log: text })?.catch?.(() => {});
  } catch {
    // the app is not there to tell
  }
}

function emitter() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    // A listener that fails must not take the other listeners, or the next message, with it.
    emit: (...args) => {
      for (const fn of [...listeners]) {
        try {
          fn(...args);
        } catch (e) {
          report(e);
        }
      }
    },
  };
}

/** A port to an engine living in this page, shaped like the offscreen page's `engine` port. */
export function inlineEnginePort() {
  const onMessage = emitter();
  const onDisconnect = emitter();
  let open = true;
  const engine = createEngine({
    post: (m) => queueMicrotask(() => open && onMessage.emit(m)),
    // Whatever the target says, the files go where the app may write: Downloads, or the folder
    // chosen in Settings. The label is that folder's path, as for the zips the app extracts.
    openSink: async (target) => {
      const root = target?.sub || "";
      const place = await appFile({ op: "where", root }).catch(() => null);
      return appSink(root, place?.path || folderLabel(t("Downloads"), root));
    },
    indexCache,
  });
  return {
    name: "engine",
    onMessage,
    onDisconnect,
    postMessage: (m) => queueMicrotask(() => open && engine.handle(m)),
    disconnect: () => (open = false),
  };
}

/** One question to the app about a file (src/appfs.rs); asked again when Safari drops it. */
async function appFile(fs) {
  let lost = null;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    let answer = null;
    try {
      answer = await chrome.runtime.sendNativeMessage(APP, { fs });
    } catch (e) {
      lost = e;
    }
    if (answer?.ok) return answer;
    if (answer?.ok === false) {
      const what = (fs.path || [fs.root]).join("/");
      if (answer.code === "disk_full") throw new Coded("disk_full", "The drive is full.", { detail: `${what}: ${answer.detail}` });
      throw new Coded(answer.code === "bad_request" ? "failed" : "folder_not_writable", `Couldn't write ${what}.`, { detail: answer.detail });
    }
    lost ??= new Error(answer?.error || "the LinkUnzip app did not answer");
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
  throw new Coded("host", t("The connection to the LinkUnzip helper was lost."), { detail: String(lost?.message || lost) });
}

/** Bytes per message to the app: small enough for Safari's messaging, big enough to be few. */
const PIECE = 256 * 1024;

function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

function fromBase64(text) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/**
 * A sink (see engine/fsa-sink.js) over the folder `root` of Downloads ("" for Downloads itself),
 * written by the Mac app. A file appears under its name only when it is complete.
 */
export function appSink(root, label) {
  return {
    label,
    renames: [],
    folder: root || null,

    /** Does the folder hold nothing but the folder `name` (the zip's own top folder)? */
    async holdsOnly(name) {
      const { entries } = await appFile({ op: "list", root });
      const there = entries.filter((e) => e.name !== JOURNAL_NAME && e.name !== ".DS_Store");
      return there.length === 1 && there[0].dir && there[0].name.toLowerCase() === name.toLowerCase();
    },

    async mkdir(parts) {
      await appFile({ op: "mkdir", root, path: parts });
    },

    async create(path) {
      let pending = [];
      let used = 0;
      let offset = 0;
      let begun = false;
      // Everything held so far goes to the app, in pieces; `last` gives the file its name.
      const send = async (last) => {
        const all = new Uint8Array(used);
        let at = 0;
        for (const p of pending) {
          all.set(p, at);
          at += p.length;
        }
        pending = [];
        used = 0;
        for (let from = 0; from < all.length || (last && from === 0); from += PIECE) {
          const piece = all.subarray(from, from + PIECE);
          begun = true;
          await appFile({ op: "write", root, path, offset, data: toBase64(piece), last: last && from + PIECE >= all.length });
          offset += piece.length;
        }
      };
      return {
        async write(chunk) {
          // A copy: the chunk's buffer may be reused for the next one.
          pending.push(chunk.slice());
          used += chunk.length;
          if (used >= PIECE) await send(false);
        },
        async close() {
          await send(true);
        },
        async abort() {
          pending = [];
          if (begun) await appFile({ op: "abort", root, path }).catch(() => {});
        },
      };
    },

    async stat(parts) {
      return (await appFile({ op: "stat", root, path: parts }).catch(() => null))?.size ?? null;
    },

    async *read(parts) {
      for (let offset = 0; ; ) {
        const { data, eof } = await appFile({ op: "read", root, path: parts, offset, len: PIECE });
        const bytes = fromBase64(data);
        if (bytes.length) yield bytes;
        if (eof) return;
        offset += bytes.length;
      }
    },
  };
}

/**
 * A notification, shown by the Mac app (Safari has no chrome.notifications). A click on it opens
 * the folder in Finder: `path`, or the folder `root` of Downloads.
 */
export async function appNotify({ id, title, message, path = null, root = null }) {
  try {
    if (!path && root != null) path = (await appFile({ op: "where", root })).path;
    await chrome.runtime.sendNativeMessage(APP, { notify: { id, title, message, path } });
  } catch (e) {
    report(e);
  }
}

/**
 * The folder the app extracts into in place of Downloads (Settings > Extract into). "pick" lets
 * the person choose one in the Mac's own panel, "reset" goes back to Downloads, "get" only asks.
 * Answers `{ok, path, custom, cancelled}`.
 */
export async function appFolder(action = "get") {
  try {
    const answer = await chrome.runtime.sendNativeMessage(APP, { folder: action });
    return answer?.ok ? answer : { ok: false };
  } catch (e) {
    report(e);
    return { ok: false };
  }
}

/** Finder opens the folder `root` of Downloads. */
export async function revealAppFolder(root) {
  const { path } = await appFile({ op: "where", root: root || "" });
  await chrome.runtime.sendNativeMessage(APP, { send: { type: "reveal", path } });
}

const POLL_MS = 250;
/** Keep asking this long after the app last had anything to say or do. */
const QUIET_MS = 5000;
/** Safari now and then fails one message to the app although the app is fine: ask again. */
const TRIES = 4;
const RETRY_MS = 300;

/** A port to the Mac app, shaped like chrome.runtime.connectNative's. */
export function nativePort() {
  const onMessage = emitter();
  const onDisconnect = emitter();
  let open = true;
  let timer = null;
  let activeUntil = 0;
  let asking = Promise.resolve();
  let acked = 0; // the app keeps its replies until they are acknowledged (src/ffi.rs)
  let sends = 0;
  const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  function fail(e) {
    if (!open) return;
    open = false;
    clearTimeout(timer);
    try {
      chrome.runtime.lastError = { message: String(e?.message || e) };
    } catch {
      // read-only in this browser: the background then reports a lost connection
    }
    onDisconnect.emit();
  }

  // One request at a time, so replies arrive in the order the app produced them.
  function request(body) {
    asking = asking.then(async () => {
      if (!open) return;
      // The key tells the app a repeated message from a new one.
      if (body.send) body = { ...body, key: `${session}-${++sends}` };
      for (let attempt = 1; open; attempt++) {
        try {
          const answer = await chrome.runtime.sendNativeMessage(APP, { ...body, ack: acked });
          if (!open) return;
          if (!answer || answer.error) throw new Error(answer?.error || "the LinkUnzip app did not answer");
          if (answer.busy || answer.events?.length) activeUntil = Date.now() + QUIET_MS;
          if (typeof answer.last === "number") acked = answer.last;
          for (const m of answer.events || []) onMessage.emit(m);
          return;
        } catch (e) {
          if (attempt >= TRIES) return fail(e);
          await new Promise((r) => setTimeout(r, RETRY_MS));
        }
      }
    });
    return asking;
  }

  function schedule() {
    clearTimeout(timer);
    if (!open || Date.now() > activeUntil) return (timer = null);
    timer = setTimeout(() => request({ poll: true }).then(schedule), POLL_MS);
  }

  return {
    name: "native",
    onMessage,
    onDisconnect,
    postMessage(m) {
      if (!open) throw new Error("disconnected");
      activeUntil = Date.now() + QUIET_MS;
      request({ send: m }).then(() => timer ?? schedule());
    },
    disconnect() {
      open = false;
      clearTimeout(timer);
    },
  };
}
