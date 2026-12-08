// Safari only. Two stand-ins for what Chrome gives the background worker:
//
// * inlineEnginePort(): the browser engine (engine/), run inside the background page instead of
//   an offscreen page. It reads the index and answers list, search and measure; it has nowhere
//   to write (no chrome.downloads, no folder picker), so extracting goes to the Mac app.
// * nativePort(): the Mac app that carries the extension, speaking the helper's protocol
//   (src/host.rs). Safari's native messaging is one question, one answer, so the replies the
//   helper sends on its own (progress, done) are fetched by asking again while anything runs.

import { createEngine } from "./engine/engine.js";
import { Coded } from "./engine/errors.js";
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
    openSink: async () => {
      throw new Coded("no_folder", t("Choose a folder to extract into."));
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
