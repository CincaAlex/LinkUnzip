// Where LinkUnzip runs. Safari has no offscreen pages, no chrome.downloads and no
// chrome.notifications: there the engine runs inside the background page (safari.js) and the
// files are written by the Mac app that carries the extension. The missing namespaces get
// stand-ins that do nothing, so the code written for Chrome can call them and carry on.

export const SAFARI = typeof navigator !== "undefined" && /Apple/.test(navigator.vendor || "");

const event = { addListener() {}, removeListener() {}, hasListener: () => false };

/** A namespace whose events never fire and whose calls all answer with an empty list. */
const absent = () =>
  new Proxy(
    {},
    {
      get: (_, name) => (typeof name === "string" && name.startsWith("on") ? event : () => Promise.resolve([])),
    },
  );

function fill(owner, name, value) {
  try {
    if (owner && owner[name] === undefined) owner[name] = value;
  } catch {
    // Not ours to extend: the call sites already cope with a rejected call.
  }
}

if (SAFARI && typeof chrome !== "undefined") {
  for (const name of ["downloads", "notifications", "offscreen"]) fill(chrome, name, absent());
  fill(chrome.runtime, "getContexts", () => Promise.resolve([]));
  fill(chrome.runtime, "onMessageExternal", event);
  fill(chrome.runtime, "setUninstallURL", () => Promise.resolve());
  fill(chrome.action, "setBadgeTextColor", () => Promise.resolve());
  fill(chrome.action, "getUserSettings", () => Promise.resolve({ isOnToolbar: true }));
}
