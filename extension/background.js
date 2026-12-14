// LinkUnzip background worker.
//
// It keeps the state of every job in chrome.storage.session so the popup can redraw it at any
// time, reacts to the right-click menu and (optionally) to archive downloads, and hands the work to
// an engine:
//
// * the browser engine (engine/, run by offscreen.html, a hidden page that keeps working when the
//   popup closes): reads the index, extracts, checks every file, and writes it into the chosen
//   folder, or hands it to Chrome's own downloads (saved below) for Downloads. Servers that
//   can't send parts of a file are read in one pass (stream mode), also by the browser engine;
// * the Windows helper, if it is installed and turned on in Settings (Extract with the Windows
//   helper): it extracts into <Downloads>\<zip name> itself, and Open folder opens Explorer
//   there. The index, the file list and the preview still come from the browser engine; see
//   route.js for the jobs the helper can't take.
//
// Both answer the same messages (see src/host.rs and engine/engine.js).
//
// A zip's password is kept in this worker's memory only (`passwords`), never in storage: after
// the worker restarts, the popup asks for it again.

import { UNINSTALL_URL, rateCheck, reviewUrl } from "./config.js";
import { folderLabel, getFolder, removeFolder } from "./folder.js";
import { fileNameFromUrl, folderNameFor, humanBytes, joinPath, safeName, sitePattern } from "./fmt.js";
import { dropPreview, handlePreviewFetch, previewStats, registerPreview } from "./preview.js";
import { currentLanguage, loadLanguage, t, tn } from "./i18n.js";
import { engineFor } from "./route.js";
import { rememberZip } from "./recent.js";
import { decodeSelection } from "./selection.js";
import { loadSettings, migrate } from "./settings.js";
import { isArchiveName, isArchiveUrl } from "./names.js";
import { indexCache, savedCount } from "./store.js";
import { whatsNewState } from "./whatsnew.js";

// The viewer's big files (video, audio, PDF) come from this worker, straight from the zip.
self.addEventListener("fetch", handlePreviewFetch);

const HOST = "com.linkunzip.host";
const MENU_ID = "linkunzip-extract-link";

let port = null; // the native helper, when it is installed
let hostInfo = null; // its reply to `hello`
let hostError = null; // why it cannot be reached
let helloWaiters = [];
let enginePort = null; // the offscreen page's engine
let engineInfo = null;
let engineWaiters = [];
const jobs = new Map(); // job id -> job
const passwords = new Map(); // job id -> the zip's password
let currentId = null; // the job the popup shows

const ready = restore();

// ---------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------

// Notifications, the right-click entry and the messages kept with a job speak the popup's language.
async function useLanguage() {
  await loadLanguage((await loadSettings()).language);
  chrome.contextMenus.update(MENU_ID, { title: t("Extract with LinkUnzip") }).catch?.(() => {});
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings && changes.settings.newValue?.language !== changes.settings.oldValue?.language) useLanguage();
});

async function restore() {
  await useLanguage().catch(() => {});
  const { jobs: saved = {}, hostInfo: savedInfo = null, current = null } = await chrome.storage.session.get(["jobs", "hostInfo", "current"]);
  currentId = current;
  const restartedAt = Date.now();
  const cutOff = [];
  for (const [id, job] of Object.entries(saved)) {
    // The helper's process ends with this worker, so its jobs are lost. The browser engine's
    // page outlives the worker and reconnects with the job still running: give it a moment.
    if ((job.phase === "inspecting" || job.phase === "extracting") && job.via === "helper") {
      job.failedWhile = job.phase === "extracting" ? "extract" : "inspect";
      job.phase = "error";
      job.error = { code: "host", message: t("LinkUnzip was interrupted.") };
      cutOff.push(job);
    }
    jobs.set(id, job);
  }
  hostInfo = savedInfo;
  // Saved at once, so a second restart soon after doesn't count them again; and said like any
  // other failure, which also replaces the last percentage on the badge.
  if (cutOff.length) {
    persist();
    for (const job of cutOff) notifyFailed(job);
  }
  // Engine jobs that were running before the restart and haven't been heard of since really were
  // lost. (Jobs started after the restart can be quiet for longer: reading a big index sends
  // nothing until it's done.)
  setTimeout(() => {
    for (const job of jobs.values()) {
      if (running(job) && job.via !== "helper" && !(job.startedAt > restartedAt) && !(job.seenAt > restartedAt)) {
        fail(job, { code: "host", message: t("LinkUnzip was interrupted.") });
      }
    }
    persist();
    // Chrome keeps its download bubble hidden for as long as an extension asked, also across a
    // restart of this worker: show it again unless a job still saves into Downloads.
    if (!savingIntoDownloads()) chrome.downloads.setUiOptions({ enabled: true }).catch(() => {});
  }, ORPHAN_WAIT_MS);
}

/** How long a running engine job may stay silent after the worker restarted. */
const ORPHAN_WAIT_MS = 10_000;

// The popup redraws from storage.session. A job that moved on is written right away (changes
// made in the same turn share one write), so a worker Chrome stops a moment later loses nothing;
// while only its numbers change (progress), not more than about once a second: each write is the
// whole map.
const PROGRESS_PERSIST_MS = 750;
let persistTimer = null;
let writeQueued = false;
function persist(soon = true) {
  if (!soon) {
    persistTimer ??= setTimeout(writeJobs, PROGRESS_PERSIST_MS);
    return;
  }
  if (writeQueued) return;
  writeQueued = true;
  queueMicrotask(writeJobs);
}

async function writeJobs() {
  clearTimeout(persistTimer);
  persistTimer = null;
  writeQueued = false;
  prune();
  for (const job of jobs.values()) noteMove(job);
  await chrome.storage.session.set({ jobs: Object.fromEntries(jobs), hostInfo, hostError, engineInfo }).catch(() => {});
}

/**
 * The job's last phases, each with the seconds since it was created, for a bug report
 * (reportData in popup-errors.js). Every phase change is written here, so this sees them all.
 * "done" can only follow "extracting": anything else means a late reply moved a job it no longer
 * belonged to, kept in `never` (the e2e tests fail on it).
 */
function noteMove(job) {
  const trail = (job.trail ||= []);
  const last = trail.at(-1)?.[0];
  if (last === job.phase) return;
  if (job.phase === "done" && last && last !== "extracting") job.never = `${last}>done`;
  trail.push([job.phase, Math.round((Date.now() - (job.createdAt || Date.now())) / 1000)]);
  if (trail.length > 12) trail.shift();
}

// Finished jobs stay until closed, but not forever: the newest KEEP_JOBS that aren't running, none
// idle for longer than a day (the one on screen always stays).
const KEEP_JOBS = 10;
const JOB_MAX_IDLE_MS = 24 * 60 * 60 * 1000;
const lastActive = (job) => Math.max(job.seenAt || 0, job.startedAt || 0, job.createdAt || 0);

function prune() {
  const idle = [...jobs.values()].filter((j) => !running(j) && j.id !== currentId).sort((a, b) => lastActive(b) - lastActive(a));
  idle.forEach((job, i) => {
    if (i >= KEEP_JOBS || Date.now() - lastActive(job) > JOB_MAX_IDLE_MS) forget(job.id);
  });
}

/**
 * A job and what belongs to it alone: a folder picked just for it, its password, and the one
 * download kept in Chrome's list for "Open folder" (only the entry goes, the file stays).
 */
function forget(id) {
  const keeper = jobs.get(id)?.keeper;
  if (keeper) chrome.downloads.erase({ id: keeper.id }).catch(() => {});
  jobs.delete(id);
  passwords.delete(id);
  removeFolder(`job:${id}`);
}

const getSettings = loadSettings;

async function setCurrent(id) {
  currentId = id;
  await chrome.storage.session.set({ current: id });
}

const running = (job) => job.phase === "inspecting" || job.phase === "extracting";

// ---------------------------------------------------------------------------------------
// The browser engine (offscreen page)
// ---------------------------------------------------------------------------------------

// The offscreen page connects (and connects again whenever this worker was stopped while it had
// a job running). It counts as ready once it has answered hello.
chrome.runtime.onConnect.addListener((p) => {
  if (p.name !== "engine") return;
  enginePort = p;
  engineInfo = null;
  p.onMessage.addListener(onEngineMessage);
  p.onDisconnect.addListener(() => {
    if (enginePort !== p) return; // an older connection, already replaced
    enginePort = null;
    engineInfo = null;
    const error = { code: "host", message: t("LinkUnzip's engine stopped (the browser closed it). Try again.") };
    for (const job of jobs.values()) if (running(job) && job.via !== "helper") fail(job, error);
    for (const w of [...waiters]) if (w.via === "engine") w.finish({ type: "error", ...error });
    // A job saving into Downloads may have just ended this way: Chrome's download bubble comes back.
    syncDownloadUi();
    persist();
  });
  p.postMessage({ type: "hello" });
});

const engineReady = () => Boolean(enginePort && engineInfo);
/** How long a leftover offscreen page gets to connect before it is replaced. */
const RECONNECT_WAIT_MS = 1500;
let starting = null;

/** Make sure the engine runs and has said hello. Calls at the same time share one start. */
function ensureEngine() {
  if (engineReady()) return Promise.resolve(true);
  starting ??= startEngine().finally(() => (starting = null));
  return starting;
}

async function startEngine() {
  if (!enginePort) {
    // Chrome stops this worker after a while without events; the offscreen page outlives it but
    // loses its connection. One with a job running connects again right away; an idle one stays
    // quiet, so after a moment start it afresh (the next question about a zip then reads its
    // index again, see askAboutJob).
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }).catch(() => []);
    if (contexts.length) {
      await new Promise((resolve) => {
        engineWaiters.push(resolve);
        setTimeout(resolve, RECONNECT_WAIT_MS);
      });
      if (engineReady()) return true;
      if (!enginePort) await chrome.offscreen.closeDocument().catch(() => {});
    }
    try {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS"],
        justification: "Runs the extraction (download, decompress, check and write into the folder the user chose) so it keeps going when the popup closes.",
      });
    } catch (e) {
      if (!/single offscreen/i.test(String(e?.message))) throw e;
    }
  }
  if (!engineReady()) {
    await new Promise((resolve) => {
      engineWaiters.push(resolve);
      setTimeout(resolve, 5000);
    });
  }
  return engineReady();
}

async function toEngine(message) {
  if (!(await ensureEngine().catch(() => false))) return false;
  enginePort.postMessage(message);
  scheduleEngineClose();
  return true;
}

// The offscreen page holds the indexes of the zips being looked at. Close it a while after the
// last job: the next one simply reads the index again (askAboutJob).
const ENGINE_IDLE_MS = 120_000;
let engineTimer = null;
function scheduleEngineClose() {
  clearTimeout(engineTimer);
  engineTimer = setTimeout(async () => {
    if ([...jobs.values()].some((j) => running(j) && j.via !== "helper") || [...waiters].some((w) => w.via === "engine")) {
      return scheduleEngineClose();
    }
    enginePort = null;
    await chrome.offscreen.closeDocument().catch(() => {});
  }, ENGINE_IDLE_MS);
}

function onEngineMessage(msg) {
  scheduleEngineClose();
  if (msg.type === "hello") {
    engineInfo = { ...msg, version: chrome.runtime.getManifest().version };
    for (const w of engineWaiters) w();
    engineWaiters = [];
    // A page that reconnects after a restart of this worker names the jobs it still runs: they
    // aren't lost, however long they stay quiet (restore).
    ready.then(() => {
      for (const id of msg.running || []) {
        const job = jobs.get(id.split(":")[0]);
        if (job) job.seenAt = Date.now();
      }
    });
    persist();
    return;
  }
  // Not before the saved jobs are back (restore): a reply for one of them would be lost.
  ready.then(() => onReply(msg));
}

// ---------------------------------------------------------------------------------------
// The Windows helper (optional)
// ---------------------------------------------------------------------------------------

function friendlyHostError(raw) {
  const text = raw || "";
  if (/not found/i.test(text)) {
    return { code: "host_missing", message: t("The LinkUnzip helper isn't installed on this PC."), detail: text };
  }
  if (/forbidden/i.test(text)) {
    return { code: "host_forbidden", message: t("The LinkUnzip helper on this PC doesn't accept this copy of the extension. Install the helper again."), detail: text };
  }
  return { code: "host", message: t("The connection to the LinkUnzip helper was lost."), detail: text };
}

function connect() {
  if (port) return port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    hostError = friendlyHostError(String(e));
    return null;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const raw = chrome.runtime.lastError?.message;
    port = null;
    hostInfo = null;
    hostError = friendlyHostError(raw);
    for (const job of jobs.values()) if (running(job) && job.via === "helper") fail(job, hostError);
    for (const w of helloWaiters) w();
    helloWaiters = [];
    for (const w of [...waiters]) if (w.via === "helper") w.finish({ type: "error", ...hostError });
    persist();
  });
  port.postMessage({ type: "hello" });
  scheduleIdleClose();
  return port;
}

function sendToHost(message) {
  const p = connect();
  if (!p) return false;
  try {
    p.postMessage(message);
    scheduleIdleClose();
    return true;
  } catch {
    return false;
  }
}

// An open native port keeps the helper process alive, so close it once nothing has happened for
// a while: the helper then only runs while it is being used.
const IDLE_CLOSE_MS = 30_000;
let idleTimer = null;

function scheduleIdleClose() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    const busy = [...jobs.values()].some((j) => running(j) && j.via === "helper") || [...waiters].some((w) => w.via === "helper");
    if (!port || busy) return;
    port.disconnect();
    port = null;
  }, IDLE_CLOSE_MS);
}

/** Is the helper there? Resolves with its hello or null (quietly: it is optional). */
async function ensureHost() {
  await ready;
  if (hostInfo && port) return hostInfo;
  if (!connect()) return null;
  await new Promise((resolve) => {
    helloWaiters.push(resolve);
    setTimeout(resolve, 2500);
  });
  return hostInfo;
}

function onHostMessage(msg) {
  scheduleIdleClose();
  if (msg.type === "hello") {
    hostInfo = msg;
    hostError = null;
    for (const w of helloWaiters) w();
    helloWaiters = [];
    persist();
    return;
  }
  onReply(msg);
}

// ---------------------------------------------------------------------------------------
// Replies (from either engine)
// ---------------------------------------------------------------------------------------

// Requests answered by one particular reply (list, search, measure, entry): each waits for the
// first message its `match` accepts, or gives up after `timeoutMs` (0 = never).
const waiters = new Set();

function ask(message, match, timeoutMs = 20_000, via = "engine") {
  return new Promise((resolve) => {
    const w = { match, timer: null, via };
    w.finish = (reply) => {
      clearTimeout(w.timer);
      waiters.delete(w);
      resolve(reply);
    };
    if (timeoutMs) {
      w.timer = setTimeout(() => w.finish({ type: "error", code: "timeout", message: t("LinkUnzip didn't answer in time.") }), timeoutMs);
    }
    waiters.add(w);
    const sent = via === "helper" ? Promise.resolve(sendToHost(message)) : toEngine(message);
    sent.then((ok) => {
      if (!ok) w.finish({ type: "error", ...(via === "helper" ? hostError || friendlyHostError("") : { code: "host", message: t("LinkUnzip's engine didn't start.") }) });
    });
  });
}

/**
 * Ask about a job's archive. The engine keeps the index only while it runs: after an idle close
 * it answers `unknown_job`, so read the index again (quietly, the job stays as it is) and repeat.
 */
async function askAboutJob(job, message, accepts) {
  const match = (m) => m.id === job.id && (m.type === "error" || accepts(m));
  let reply = await ask(message, match);
  if (reply.type === "error" && reply.code === "unknown_job") {
    const again = await ask(
      { type: job.scanned ? "scan" : "inspect", id: job.id, ...where(job), password: passwords.get(job.id) ?? null, credentials: await credentialsFor(job) },
      // Another question's unknown_job is that question's own to answer.
      (m) => m.id === job.id && (m.type === "inspected" || (m.type === "error" && m.code !== "unknown_job")),
      // A scanned .tar.gz is read again from its first byte: that takes as long as it takes.
      job.scanned ? 0 : 120_000,
    );
    if (again.type !== "inspected") return again;
    reply = await ask(message, match);
  }
  return reply;
}

/**
 * A question about the zip of job `id`, answered by a reply of type `replyType` (`same` tells
 * this question's answer from another of that type): `{ok: true, reply, job}`, or `{ok: false,
 * error}` when the job is gone or the engine says no.
 */
async function askJob(id, message, replyType, same = () => true) {
  const job = await readyJob(id);
  if (!job) return { ok: false, error: { message: t("That zip is no longer open in LinkUnzip.") } };
  const reply = await askAboutJob(job, { ...message, id }, (m) => m.type === replyType && same(m));
  return reply.type === replyType ? { ok: true, reply, job } : { ok: false, error: reply };
}

function onReply(msg) {
  for (const w of waiters) {
    if (w.match(msg)) return w.finish(msg);
  }
  const jobId = typeof msg.id === "string" ? msg.id.split(":")[0] : null;
  const job = jobId ? jobs.get(jobId) : null;
  if (!job) return;
  job.seenAt = Date.now();
  // Only ever an answer to a question about the archive; never something to show.
  if (msg.type === "error" && msg.code === "unknown_job") return;
  // A quiet second read of the index (askAboutJob) must not move the job back.
  if (msg.type === "inspected" && job.phase !== "inspecting") return;
  // An extraction's messages count only while it runs, an error about the index only while it is
  // read: a late one (after a timeout, a restart or a new run) must not move the job.
  if (msg.id.endsWith(":x") ? job.phase !== "extracting" : msg.type === "error" && job.phase !== "inspecting") return;

  switch (msg.type) {
    case "index_progress":
      if (job.phase !== "inspecting") return;
      job.indexProgress = { received: msg.received, total: msg.total, ...(msg.files != null ? { files: msg.files } : {}) };
      return persist(false);
    case "inspected":
      job.phase = "ready";
      job.report = msg.report;
      job.indexProgress = null;
      countEarlier(job);
      noteRecent(job, { size: msg.report.archive_size, files: msg.report.files });
      if (job.shared) applyShared(job);
      break;
    case "started":
      job.phase = "extracting";
      job.output = msg.output;
      break;
    case "progress":
      job.progress = msg;
      updateBadge(job);
      syncDownloadUi();
      return persist(false);
    case "done":
      job.phase = "done";
      job.result = msg;
      job.earlier = 0;
      notifyDone(job);
      countForRating(job);
      dropCaughtDownload(job);
      noteRecent(job, { folder: job.output });
      break;
    case "cancelled":
      job.phase = "cancelled";
      job.result = msg;
      clearBadge();
      break;
    case "error":
      fail(job, { code: msg.code || "failed", message: msg.message, detail: msg.detail, http_status: msg.http_status, host: msg.host, ...(msg.info ? { info: msg.info } : {}) });
      // A link that redirects to another site fails like a network error when LinkUnzip may only
      // read the first site: the popup then also offers access to every site.
      if ((msg.code === "network" || msg.code === "redirect_access") && job.via !== "helper") {
        chrome.permissions.contains({ origins: ["<all_urls>"] }).then((all) => {
          job.allSites = all;
          persist();
        });
      }
      break;
  }
  syncDownloadUi();
  persist();
}

/** Recent zips (recent.js): the zips opened here, unless Settings says not to keep them. */
async function noteRecent(job, details) {
  if (job.parentId || job.inner?.length) return;
  if ((await getSettings()).rememberRecent === false) return;
  await rememberZip({ url: job.url, name: job.name, ...details }).catch(() => {});
}

/**
 * A shared link's ticks (fromSite), once the zip's index is read: written where the popup keeps
 * each zip's ticks (`drafts`), so the file list opens with them. A sample is drawn now, from the
 * index, with the seed in the link, so everyone gets the same files.
 */
async function applyShared(job) {
  const shared = job.shared;
  delete job.shared;
  let marks = shared.marks;
  if (shared.sample) {
    const r = await askJob(job.id, { type: "sample", ...shared.sample }, "sampled");
    if (!r.ok) return;
    marks = r.reply.marks;
  }
  if (!marks) return;
  const { drafts = {} } = await chrome.storage.session.get("drafts");
  drafts[job.id] = { ...drafts[job.id], marks };
  await chrome.storage.session.set({ drafts });
}

/**
 * Files an earlier, unfinished extraction of this same archive already saved into Downloads
 * (store.js; the engine's Downloads sink keeps that record per archive version and zip folder).
 */
async function countEarlier(job) {
  const r = job.report;
  const etag = r?.etag && !/^\s*W\//.test(r.etag) ? r.etag.trim() : "";
  const lm = r?.last_modified || "";
  if (!r || (!etag && !lm)) return;
  const run = [r.url, r.archive_size, etag, lm, folderNameFor(job.name)].join("\n");
  const n = await savedCount(run).catch(() => 0);
  if (n !== (job.earlier || 0)) {
    job.earlier = n;
    persist();
  }
}

/**
 * An archive download LinkUnzip caught was paused, not cancelled (a link may only work once). Once
 * the files are out, it goes; a download that had already finished stays where it is.
 */
async function dropCaughtDownload(job) {
  const id = job.caught?.downloadId;
  if (id == null) return;
  const [item] = await chrome.downloads.search({ id }).catch(() => []);
  if (item?.state === "in_progress") {
    await chrome.downloads.cancel(id).catch(() => {});
    await chrome.downloads.erase({ id }).catch(() => {});
  }
  job.caught = null;
  persist();
}

// One question, ever: after the third extraction where every file checked out, that job's Done
// screen asks for a store rating (rateCheck in config.js).
async function countForRating(job) {
  const { rate } = await chrome.storage.local.get("rate");
  const next = rateCheck(rate, job.result);
  await chrome.storage.local.set({ rate: next.rate });
  if (next.ask) {
    job.askRate = true;
    persist();
  }
}

/**
 * The job failed. `quiet` when the user is starting it right then and the popup shows (or is
 * about to show) the error itself: no "!" and no notification.
 */
function fail(job, error, quiet = false) {
  // Whether it failed while reading the index or while extracting decides what "try again" means.
  job.failedWhile = job.phase === "extracting" ? "extract" : "inspect";
  job.phase = "error";
  job.error = error;
  if (!quiet) notifyFailed(job);
}

// ---------------------------------------------------------------------------------------
// Badge and notifications
// ---------------------------------------------------------------------------------------
//
// The badge says what the last job did ("47%", "!" for a failure, a tick when done) and its
// tooltip says it in words. It stays until the popup or the LinkUnzip window opens (its ping).

const BADGE_TEXT = "#ffffff";
const BADGE = { progress: "#1d6f6d", error: "#b3263a", done: "#1f7a55" };

function setBadge(text, color, status) {
  chrome.action.setBadgeTextColor({ color: BADGE_TEXT }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setTitle({ title: t("LinkUnzip: {status}", { status }) }).catch(() => {});
}

function clearBadge() {
  chrome.action.setBadgeText({ text: "" }).catch(() => {});
  chrome.action.setTitle({ title: chrome.runtime.getManifest().action.default_title }).catch(() => {});
}

function updateBadge(job) {
  const p = job.progress;
  if (!p || !p.total_compressed) return;
  const pct = Math.min(99, Math.floor((p.downloaded / p.total_compressed) * 100));
  setBadge(`${pct}%`, BADGE.progress, t("extracting {name}, {percent}%", { name: safeName(job.name), percent: pct }));
}

/** Whether the popup (or the LinkUnzip window) is open on this job right now. */
async function shownInPopup(job) {
  if (job.id !== currentId) return false;
  const popup = chrome.runtime.getURL("popup.html");
  const open = await chrome.runtime.getContexts({ contextTypes: ["POPUP", "TAB"] }).catch(() => []);
  return open.some((c) => c.documentUrl?.startsWith(popup));
}

async function notifyDone(job) {
  const r = job.result;
  if (await shownInPopup(job)) return clearBadge();
  setBadge("✓", BADGE.done, t("{name} was extracted", { name: safeName(job.name) }));
  chrome.notifications.create(`done:${job.id}`, {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: tn("Extracted {count} file", "Extracted {count} files", r.files),
    message: `${t("{size} written to {folder}", { size: humanBytes(r.extracted_bytes), folder: safeName(r.output) })}\n${t("Zip stored on disk:")} ${humanBytes(r.zip_bytes_on_disk)}`,
    priority: 1,
  });
}

async function notifyFailed(job) {
  const name = safeName(job.name);
  const title = job.failedWhile === "extract" ? t("{name} couldn't be extracted", { name }) : t("{name} couldn't be read", { name });
  if (await shownInPopup(job)) return clearBadge();
  setBadge("!", BADGE.error, title);
  chrome.notifications.create(`error:${job.id}`, {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title,
    message: job.error?.message || t("Open LinkUnzip to see what happened."),
    priority: 1,
  });
}

chrome.notifications.onClicked.addListener(async (notificationId) => {
  await ready;
  const [kind, id] = notificationId.split(/:(.*)/);
  const job = jobs.get(id);
  if (kind === "error") {
    // The popup opens on the job that failed.
    if (job) {
      await setCurrent(job.id);
      persist();
    }
    await showPopup();
  } else if (job?.via === "helper" && job.result?.output) sendToHost({ type: "reveal", path: job.result.output });
  else if (job?.target?.key === "downloads") await openDownloadsFolder(job);
  else await showPopup();
  chrome.notifications.clear(notificationId);
});

/**
 * The job's folder inside Downloads, through the one download of it kept in Chrome's list (its
 * least nested file): Chrome opens the folder holding it with the file selected. If that entry or
 * file is gone, Downloads itself.
 */
async function openDownloadsFolder(job) {
  const id = job?.keeper?.id;
  const [item] = id != null ? await chrome.downloads.search({ id }).catch(() => []) : [];
  if (item && item.exists !== false && item.state === "complete") {
    try {
      chrome.downloads.show(id);
      return;
    } catch {
      // Fall back to Downloads below.
    }
  }
  chrome.downloads.showDefaultFolder();
}

/**
 * A file of `job` was just saved at `depth` (1 = right in Downloads/<zip name>): keep its entry
 * in Chrome's download list if it is the least nested so far (the one before it goes), so "Open
 * folder" has something to show. Every other entry is erased as before.
 */
function keepForOpening(job, id, depth) {
  if (!job || (job.keeper && job.keeper.depth <= depth)) return false;
  const old = job.keeper;
  job.keeper = { id, depth };
  if (old && old.id !== id) chrome.downloads.erase({ id: old.id }).catch(() => {});
  persist();
  return true;
}

// ---------------------------------------------------------------------------------------
// Saving into Downloads
// ---------------------------------------------------------------------------------------
//
// The engine's page has no chrome.downloads, so it hands each checked file over as a blob URL
// (saveFile) and this worker downloads it into Downloads/<zip name>/... Chrome then treats it
// like any download: it may hold back a file it thinks is risky until the user keeps it, and it
// asks for a location first when "Ask where to save each file" is on in its settings.

/** A download that still has no name after this long waits for Chrome's Save As dialog. */
const ASK_WAIT_MS = 3000;
const DISK_FULL = new Set(["FILE_NO_SPACE", "FILE_TOO_LARGE"]);
const BLOCKED = new Set(["FILE_VIRUS_INFECTED", "FILE_BLOCKED", "FILE_SECURITY_CHECK_FAILED"]);
const TRANSIENT = new Set(["FILE_TRANSIENT_ERROR", "FILE_FAILED"]);
// Chrome is still checking (enterprise scans): wait. Any other danger but these is held back.
const DANGER_OK = new Set(["safe", "accepted", "allowlistedByPolicy", "deepScannedSafe", "asyncScanning", "asyncLocalPasswordScanning"]);
const saving = new Map(); // download id -> waiter

chrome.downloads.onChanged.addListener((d) => {
  saving.get(d.id)?.check({ state: d.state?.current, danger: d.danger?.current, error: d.error?.current, filename: d.filename?.current });
});

/**
 * Download `url` (a blob URL of the engine's page) as `filename` inside Downloads. `keep(id)`
 * says, once the file is complete, whether its entry stays in Chrome's download list.
 */
async function saveDownload({ url, filename }, keep = () => false) {
  let id;
  try {
    id = await chrome.downloads.download({ url, filename, conflictAction: "overwrite", saveAs: false });
  } catch (e) {
    const message = String(e?.message || e);
    return { ok: false, code: /invalid filename/i.test(message) ? "bad_name" : "failed", error: message };
  }
  return new Promise((resolve) => {
    const w = { named: false, holding: false };
    const finish = (r, erase = true) => {
      if (saving.get(id) !== w) return;
      saving.delete(id);
      clearTimeout(w.timer);
      // Out of the download list: it would fill up with every file of the zip.
      if (erase) chrome.downloads.erase({ id }).catch(() => {});
      resolve(r);
    };
    // Held back: answer once all of it is written (the blob URL may go away after that).
    const hold = async (why) => {
      if (w.holding) return;
      w.holding = true;
      for (let i = 0; i < 240 && saving.get(id) === w; i++) {
        const [it] = await chrome.downloads.search({ id }).catch(() => []);
        if (!it || it.state !== "in_progress" || (it.totalBytes > 0 && it.bytesReceived >= it.totalBytes)) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      finish({ ok: true, held: why, downloadId: id }, false);
    };
    w.check = ({ state, danger, error, filename }) => {
      if (filename) w.named = true;
      if (state === "complete") return w.holding ? finish({ ok: true }, false) : finish({ ok: true }, !keep(id));
      if (state === "interrupted") {
        // Cancelled before it had a name: the Save As dialog was closed.
        if (error === "USER_CANCELED" && !w.named) return finish({ ok: false, code: "ask_where", error });
        if (error === "USER_CANCELED") return finish({ ok: true, held: "cancelled", downloadId: id }, false);
        if (BLOCKED.has(error)) return finish({ ok: true, held: "blocked", downloadId: id }, false);
        if (DISK_FULL.has(error)) return finish({ ok: false, code: "disk_full", error });
        return finish({ ok: false, code: TRANSIENT.has(error) ? "transient" : "failed", error });
      }
      if (danger && !DANGER_OK.has(danger)) hold(danger);
    };
    saving.set(id, w);
    // It may have finished before anyone listened.
    chrome.downloads.search({ id }).then(([it]) => it && w.check(it), () => {});
    w.timer = setTimeout(async () => {
      const [it] = await chrome.downloads.search({ id }).catch(() => []);
      if (it?.state === "in_progress" && !it.filename) finish({ ok: false, code: "ask_where", error: "Chrome is waiting for a place to save the file" }, false);
    }, ASK_WAIT_MS);
  });
}

const savingIntoDownloads = () => [...jobs.values()].some((j) => running(j) && j.via !== "helper" && j.target?.key === "downloads");

// While a job saves into Downloads, Chrome's download bubble would pop up for every single file:
// it stays hidden until the job ends (Chrome shows it again when the extension asks, or restarts).
// Then the files Chrome holds back show up in it, with Keep.
let downloadUiHidden = false;
function syncDownloadUi() {
  const hide = savingIntoDownloads();
  if (hide === downloadUiHidden) return;
  downloadUiHidden = hide;
  chrome.downloads.setUiOptions({ enabled: !hide }).catch(() => {});
  if (!hide) eraseFinishedSaves();
}

/**
 * Our finished saves that are still in the download list (normally each one is erased as it
 * finishes; not when this worker was restarted meanwhile). Held-back and blocked files stay:
 * that list is where the user keeps them or sees why.
 */
async function eraseFinishedSaves() {
  const ours = await chrome.downloads.search({ urlRegex: `^blob:${chrome.runtime.getURL("")}` }).catch(() => []);
  const keepers = new Set([...jobs.values()].map((j) => j.keeper?.id).filter((id) => id != null));
  for (const d of ours) {
    const leftover = d.state === "complete" || (d.state === "interrupted" && !BLOCKED.has(d.error) && d.error !== "USER_CANCELED");
    if (leftover && !saving.has(d.id) && !keepers.has(d.id)) chrome.downloads.erase({ id: d.id }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------
// Site access and login
// ---------------------------------------------------------------------------------------

/** Chrome lets LinkUnzip read this link's site (that site, or every site). */
async function siteAllowed(url) {
  const pattern = sitePattern(url);
  if (!pattern) return false;
  return chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
}

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};

/** Whether the user let LinkUnzip use their login on this link's site. */
async function loginAllowed(url) {
  const { loginSites = [] } = await chrome.storage.local.get("loginSites");
  const settings = await getSettings();
  return Boolean(settings.loginEverywhere) || loginSites.includes(originOf(url));
}

/**
 * The browser sends its cookies for the zip's site only when the user allowed it there. A link
 * from a share link never takes the login on its own (not even with Settings' every-site
 * login): only once the user clicked "Use my login" for that job.
 */
async function credentialsFor(job) {
  job.loginSent = job.fromShare ? Boolean(job.loginChosen) : await loginAllowed(job.url);
  return job.loginSent ? "include" : "omit";
}

// ---------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------

/** Where a job goes: `Downloads/<zip name>`, or `<chosen folder>/<zip name>` (Settings). */
async function defaultTarget(name) {
  const sub = folderNameFor(name);
  const { saveTo } = await getSettings();
  const base = saveTo === "folder" ? await getFolder("base") : null;
  if (base) return { target: { key: "base", sub }, output: folderLabel(base.name, sub) };
  return { target: { key: "downloads", sub }, output: folderLabel(t("Downloads"), sub) };
}

/**
 * A job that isn't running and still targets the helper, which no longer extracts it (turned
 * off, gone, won't start): it goes where every job goes again, and so do Resume and Try again
 * (lastExtract). What the helper already wrote is not carried over: the files start again there.
 */
async function leaveHelper(job) {
  if (running(job)) return;
  if (job.target?.key === "helper") {
    Object.assign(job, await defaultTarget(job.name));
    job.ownTarget = false;
  }
  if (job.lastExtract?.target?.key === "helper") Object.assign(job.lastExtract, { target: job.target, output: job.output });
}

/** Start looking at a URL: creates the job and asks the engine to read the zip's index. */
async function startInspect({ url, pageUrl = "", shared = null, caught = null, parts = null, split = null, name: given = "" }, fromShare = false) {
  await ready;
  const id = `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  // An archive in several files is named without its part number (backup.7z, not .7z.001).
  const name = given || fileNameFromUrl(url);
  // `shared`: ticks from a share link, set once the index is read (applyShared). `fromShare`:
  // the link came from a share link (fromSite), so the login waits for the user (credentialsFor).
  // `caught`: the browser's own download of it, paused (downloads.onCreated).
  const job = { id, url, pageUrl, name, phase: "inspecting", createdAt: Date.now(), ...(shared ? { shared } : {}), ...(fromShare ? { fromShare } : {}), ...(caught ? { caught } : {}), ...(parts?.length > 1 ? { parts, split } : {}), ...(await defaultTarget(name)) };
  jobs.set(id, job);
  await setCurrent(id);

  if (!/^https?:\/\//i.test(url)) {
    fail(job, {
      code: "unsupported_url",
      message: t("LinkUnzip can only read http:// and https:// links. Downloads that live inside the page (blob: links, like WhatsApp Web) cannot be fetched again."),
    }, true);
    persist();
    return job;
  }
  await sendInspect(job);
  return job;
}

/** The archive a request is about: its link, the parts the page listed, the zip inside it. */
const where = (job) => ({ url: job.url, inner: job.inner, ...(job.parts ? { parts: job.parts, split: job.split } : {}) });

/**
 * "Show the file list first" for a .tar.gz: read it once from its first byte into a list. The
 * job then works like any other, and extracting from it reads from the start again.
 */
async function scanJob({ id }) {
  await ready;
  const job = jobs.get(id);
  if (!job) return { ok: false, error: t("That zip is no longer open in LinkUnzip.") };
  // A second click while the first read goes: one read per job.
  if (running(job)) return { ok: true };
  job.scanned = true;
  job.indexProgress = null;
  await sendInspect(job);
  return { ok: true };
}

/** Ask the engine to read the index of an existing job (first time, or again after a failure). */
async function sendInspect(job) {
  job.phase = "inspecting";
  job.startedAt = Date.now();
  job.error = null;
  job.via = "engine";
  persist();
  if (!(await siteAllowed(job.url))) {
    fail(job, { code: "site_access", message: t("LinkUnzip needs your permission to read files from this site.") }, true);
    persist();
    return;
  }
  const credentials = await credentialsFor(job);
  if (!(await toEngine({ type: job.scanned ? "scan" : "inspect", id: job.id, ...where(job), password: passwords.get(job.id) ?? null, credentials }))) {
    fail(job, { code: "host", message: t("LinkUnzip's engine didn't start.") }, true);
  }
  persist();
}

/**
 * "Open" on a .zip in the file list: a job of its own for the zip inside the zip, read through
 * the outer one. The way back is its `parentId`.
 */
async function openInner({ id, path }) {
  await ready;
  const parent = jobs.get(id);
  if (!parent) return { ok: false, error: t("That zip is no longer open in LinkUnzip.") };
  const inner = [...(parent.inner || []), path];
  const name = path.slice(path.lastIndexOf("/") + 1);
  const child = { id: `${parent.id}-${Date.now().toString(36)}`, url: parent.url, pageUrl: parent.pageUrl, name, inner, parentId: parent.id, outerName: parent.name, phase: "inspecting", createdAt: Date.now(), ...(await defaultTarget(name)) };
  // Read through the same link: the same rule for the login.
  if (parent.fromShare) Object.assign(child, { fromShare: true, loginChosen: Boolean(parent.loginChosen) });
  // An encrypted inner zip opens with the outer zip's password.
  if (passwords.has(parent.id)) passwords.set(child.id, passwords.get(parent.id));
  jobs.set(child.id, child);
  await setCurrent(child.id);
  await sendInspect(child);
  return { ok: true, id: child.id };
}

async function startExtract({ id, output, target, include = [], select, connections, force = false, stream = false, resume, password, format, asZip }) {
  await ready;
  const job = jobs.get(id);
  if (!job) return { ok: false, error: t("That zip is no longer open in LinkUnzip.") };
  const settings = await getSettings();
  // A second click on Start, or Resume while the run still goes: one run per job.
  if (running(job)) return { ok: true };
  // Never stored with the job: the password stays in this worker's memory.
  if (password) passwords.set(id, password);
  job.lastExtract = { id, output, target, include, select, connections, force, stream, format, asZip };
  job.startedAt = Date.now();
  job.stream = stream;
  job.progress = null;

  if (!target) return { ok: false, error: t("Choose a folder to extract into.") };
  if (target.key === "helper") return startWithHelper(job, { target, include, select, connections, force, stream, settings });
  job.via = "engine";
  job.target = target;
  job.output = output || job.output;
  job.error = null;
  job.phase = "extracting";
  const ok = await toEngine({
    type: "extract",
    id: `${id}:x`,
    ...where(job),
    target: { ...target, language: currentLanguage() },
    include: include.filter(Boolean),
    select,
    resume,
    // Servers without Range support, compressed zips inside zips, .tar.gz and .gz: one pass.
    stream,
    ...(format ? { format } : {}),
    // "Save as one zip": the picked files go into one new zip in the folder.
    ...(asZip ? { asZip } : {}),
    password: passwords.get(id) ?? null,
    jobs: stream ? 1 : connections || settings.connections,
    force,
    credentials: await credentialsFor(job),
  });
  if (!ok) fail(job, { code: "host", message: t("LinkUnzip's engine didn't start.") }, true);
  persist();
  return { ok };
}

/**
 * Settings > Extract with the Windows helper: the helper writes into its own Downloads folder,
 * `<Downloads>\<zip name>`, with the zip's own top folder left out as the browser does it. It
 * skips files that are already there and correct, so Resume needs nothing more.
 */
async function startWithHelper(job, { target, include, select, connections, force, stream, settings }) {
  const helper = await ensureHost();
  if (running(job)) return { ok: true };
  const route = engineFor(job, settings, helper);
  if (route.via !== "helper") {
    // The popup sends the next Start to the job's usual place, extracted in the browser.
    await leaveHelper(job);
    persist();
    // No reason when the helper was turned off after the popup was drawn: it redraws with the folder.
    if (!route.why) return { ok: false, error: t("Choose a folder to extract into.") };
    return { ok: false, error: t("The Windows helper can't extract this one: {reason}. Turn it off in Settings to extract in the browser.", { reason: t(route.why, route.vars) }) };
  }
  const path = joinPath(helper.downloads_dir, target.sub || folderNameFor(job.name));
  job.via = "helper";
  job.target = target;
  job.output = path;
  job.error = null;
  job.phase = "extracting";
  const ok = sendToHost({
    type: "extract",
    id: `${job.id}:x`,
    url: job.url,
    output: path,
    include: include.filter(Boolean),
    select,
    jobs: stream ? 1 : connections || settings.connections,
    force,
    stream,
    resume: true,
    drop_top: true,
  });
  if (!ok) fail(job, hostError || friendlyHostError(""), true);
  persist();
  return { ok };
}

/** Run a failed job again the same way: read the index again, or repeat the last extraction. */
async function retry(job) {
  if (job.failedWhile === "extract" && job.lastExtract) return startExtract(job.lastExtract);
  await sendInspect(job);
  return { ok: true };
}

// "Allow" for a site: the popup asks Chrome (that needs the click), then the job runs again.
// Chrome's prompt can close the toolbar popup before it hears the answer, so the background also
// watches for the grant itself.
async function retryWithAccess(job) {
  if (!job?.awaitingAccess || job.phase !== "error") return;
  if (!(await siteAllowed(job.url))) return;
  if (!job.awaitingAccess) return; // the other path got here first
  job.awaitingAccess = false;
  job.accessRefused = false;
  await retry(job);
}

chrome.permissions.onAdded.addListener(async () => {
  await ready;
  for (const job of jobs.values()) await retryWithAccess(job);
});

async function showPopup() {
  try {
    await chrome.action.openPopup();
  } catch {
    // No focused browser window to attach the popup to: use a small window instead.
    await chrome.windows.create({ url: chrome.runtime.getURL("popup.html?window=1"), type: "popup", width: 460, height: 720 });
  }
}

async function openUiFor(url, pageUrl) {
  await startInspect({ url, pageUrl });
  await showPopup();
}

/** The preview tab with `query`: the one already open if there is one (our own pages are listed without the "tabs" permission). */
async function openViewer(query) {
  const url = chrome.runtime.getURL(`viewer.html?${query}`);
  const tabs = await chrome.runtime.getContexts({ contextTypes: ["TAB"] }).catch(() => []);
  const viewer = tabs.find((c) => c.documentUrl?.startsWith(chrome.runtime.getURL("viewer.html")) && c.tabId >= 0);
  if (viewer) {
    await chrome.tabs.update(viewer.tabId, { url, active: true });
    await chrome.windows.update(viewer.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

// ---------------------------------------------------------------------------------------
// Share links (linkunzip.app/open)
// ---------------------------------------------------------------------------------------
//
// The site's /open page reads a share link (everything after # stays in the browser) and hands
// it over here: only from https://linkunzip.app (the manifest's externally_connectable), only
// `ping` and `open`. A shared link only fills in the popup: the zip is read and the ticks set;
// nothing starts, no folder or setting comes from the link.

const SITE = "https://linkunzip.app";
const MAX_SHARED_URL = 8192;

async function fromSite(m) {
  if (m?.type === "ping") return { ok: true, version: chrome.runtime.getManifest().version };
  if (m?.type !== "open" || m.v !== 1 || typeof m.url !== "string" || m.url.length > MAX_SHARED_URL) {
    return { ok: false, error: "not a LinkUnzip share link" };
  }
  let url;
  try {
    url = new URL(m.url);
  } catch {
    return { ok: false, error: "not a link" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "only http and https links" };
  // Checked before anything opens: a bad selection is refused as a whole.
  const shared = typeof m.s === "string" && m.s ? await decodeSelection(m.s) : null;
  await startInspect({ url: url.href, shared }, true);
  await showPopup();
  return { ok: true };
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (sender.origin !== SITE) return false;
  fromSite(message).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});

// ---------------------------------------------------------------------------------------
// Messages from the popup and the viewer
// ---------------------------------------------------------------------------------------

async function readyJob(id) {
  await ready;
  return jobs.get(id) || null;
}

const commands = {
  async ping(_m, sender) {
    await ready;
    // The popup or the LinkUnzip window opened: the "!" or tick has been seen. A running job's
    // percentage stays.
    if (sender?.url?.startsWith(chrome.runtime.getURL("popup.html")) && ![...jobs.values()].some(running)) clearBadge();
    await ensureEngine().catch(() => false);
    // The helper is optional: only asked so the popup can offer "Open folder" for its jobs.
    ensureHost().then(() => persist());
    return { ok: Boolean(engineInfo), info: engineInfo, helper: hostInfo, error: engineInfo ? null : { code: "host", message: t("LinkUnzip's engine didn't start.") } };
  },
  async inspect(m) {
    const job = await startInspect(m);
    return { ok: true, id: job.id };
  },
  extract: startExtract,
  scan: scanJob,
  // Where every job goes changed in Settings: jobs not started yet follow it, unless the user
  // chose a place for that one job.
  async folderChanged({ id } = {}) {
    await ready;
    const { useHelper } = await getSettings();
    for (const job of jobs.values()) {
      if ((job.phase === "ready" || job.phase === "error" || job.phase === "inspecting") && !job.ownTarget) {
        Object.assign(job, await defaultTarget(job.name));
      }
      // The helper was turned off: its jobs (stopped, failed or done) go back too.
      if (!useHelper) await leaveHelper(job);
    }
    persist();
    const job = id ? jobs.get(id) : null;
    return { ok: true, target: job?.target || null, output: job?.output || "" };
  },
  // A folder picked for one job (saved under "job:<id>" by the popup).
  async jobFolder({ id, name }) {
    const job = await readyJob(id);
    if (!job) return { ok: false };
    const sub = folderNameFor(job.name);
    job.target = { key: `job:${id}`, sub };
    job.output = folderLabel(name, sub);
    job.ownTarget = true;
    persist();
    return { ok: true, target: job.target, output: job.output };
  },
  // "Save to Downloads" for one job.
  async jobDownloads({ id }) {
    const job = await readyJob(id);
    if (!job) return { ok: false };
    const sub = folderNameFor(job.name);
    job.target = { key: "downloads", sub };
    job.output = folderLabel(t("Downloads"), sub);
    job.ownTarget = true;
    persist();
    return { ok: true, target: job.target, output: job.output };
  },
  // A checked file from the engine, to save into Downloads (see saveDownload).
  async saveFile(m) {
    await ready;
    syncDownloadUi();
    const job = jobs.get(m.job);
    return saveDownload(m, (id) => keepForOpening(job, id, m.depth ?? Infinity));
  },
  async showDownloads() {
    chrome.downloads.showDefaultFolder();
    return { ok: true };
  },
  // "Open folder" for a job saved into Downloads: Downloads/<zip name>.
  async openFolder({ id }) {
    await ready;
    await openDownloadsFolder(jobs.get(id));
    return { ok: true };
  },
  openInner,
  // From a zip inside a zip back to the one it came from.
  async back({ id }) {
    await ready;
    const job = jobs.get(id);
    if (!job?.parentId || !jobs.has(job.parentId)) return { ok: false };
    await setCurrent(job.parentId);
    persist();
    return { ok: true };
  },
  async list({ id, dir = "", offset = 0, limit = 500 }) {
    const r = await askJob(id, { type: "list", dir, offset, limit }, "listing", (m) => m.dir === dir && m.offset === offset);
    return r.ok ? { ok: true, listing: r.reply } : r;
  },
  async search({ id, query, limit = 200 }) {
    const r = await askJob(id, { type: "search", query, limit }, "search_results", (m) => m.query === query);
    return r.ok ? { ok: true, results: r.reply } : r;
  },
  async measure({ id, select }) {
    const r = await askJob(id, { type: "measure", select }, "measured");
    return r.ok ? { ok: true, measured: r.reply } : r;
  },
  // The viewer: where one file sits in the zip, so it can fetch and show it itself.
  async entry({ id, path }) {
    const r = await askJob(id, { type: "entry", path }, "entry", (m) => m.path === path);
    if (!r.ok) return r;
    // An encrypted file opens with the password given for this zip, if there is one.
    return { ok: true, ...r.reply, name: r.job.name, password: r.reply.encrypted ? passwords.get(id) ?? null : null };
  },
  // The viewer's video, audio and PDF: an address this worker answers from the zip (preview.js).
  async previewStream({ format, source, entry, mime, password }) {
    return { ok: true, ...(await registerPreview({ format, source, entry, mime, password })) };
  },
  async previewStats({ token }) {
    return { ok: true, ...previewStats(token) };
  },
  async previewDone({ token }) {
    await dropPreview(token);
    return { ok: true };
  },
  // The viewer asked for the password of an encrypted file: kept for the zip, like Start does.
  async setPassword({ id, password }) {
    await ready;
    if (!jobs.has(id) || !password) return { ok: false };
    passwords.set(id, password);
    return { ok: true };
  },
  // The viewer's Previous / Next.
  async neighbors({ id, path }) {
    const r = await askJob(id, { type: "neighbors", path }, "neighbors", (m) => m.path === path);
    if (!r.ok) return r;
    const { prev, next, position, total } = r.reply;
    return { ok: true, prev, next, position, total };
  },
  // "Select all results" in the file list.
  async tickMatches({ id, marks, query, ticked }) {
    const r = await askJob(id, { type: "tick_matches", marks, query, ticked }, "ticked", (m) => m.query === query);
    return r.ok ? { ok: true, marks: r.reply.marks, matched: r.reply.matched } : r;
  },
  async clearCache() {
    await indexCache.clear().catch(() => {});
    return { ok: true };
  },
  // A caught archive download: let Chrome carry on with it after all, and put the job away.
  async continueDownload({ id }) {
    await ready;
    const job = jobs.get(id);
    const downloadId = job?.caught?.downloadId;
    if (downloadId == null) return { ok: false };
    await chrome.downloads.resume(downloadId).catch(() => {});
    job.caught = null; // so dismiss doesn't cancel it again
    return commands.dismiss({ id });
  },
  async preview({ id, path }) {
    await openViewer(`job=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`);
    return { ok: true };
  },
  // The images of one folder as thumbnails (viewer.js, grid mode).
  async grid({ id, dir = "" }) {
    await openViewer(`job=${encodeURIComponent(id)}&grid=${encodeURIComponent(dir)}`);
    return { ok: true };
  },
  // "Sample..." in the file list: random files, drawn by the engine from the index.
  async sample({ id, scope, query, ext, n, seed }) {
    const r = await askJob(id, { type: "sample", scope, query, ext, n, seed }, "sampled");
    return r.ok ? { ok: true, ...r.reply } : r;
  },
  async cancel({ id }) {
    const job = await readyJob(id);
    if (job?.via === "helper") sendToHost({ type: "cancel", id: `${id}:x` });
    else await toEngine({ type: "cancel", id: `${id}:x` });
    return { ok: true };
  },
  async reveal({ path }) {
    sendToHost({ type: "reveal", path });
    return { ok: true };
  },
  async dismiss({ id }) {
    await ready;
    // A read of the index still going stops (it runs under the plain id; nothing else does).
    enginePort?.postMessage({ type: "cancel", id });
    // Closed instead of Continue Download: the paused download of it goes too.
    const job = jobs.get(id);
    if (job) await dropCaughtDownload(job);
    forget(id);
    const { current } = await chrome.storage.session.get("current");
    if (current === id) {
      currentId = null;
      await chrome.storage.session.remove("current");
    }
    persist();
    return { ok: true };
  },
  // The rating line on the Done screen: either answer puts it away for good.
  async rate({ id, open }) {
    await ready;
    const job = jobs.get(id);
    if (job) {
      job.askRate = false;
      persist();
    }
    if (open) await chrome.tabs.create({ url: reviewUrl() });
    return { ok: true };
  },
  async downloadNormally({ url }) {
    // Kept in storage.session, not in this worker's memory: Chrome may stop the worker before
    // the download starts.
    const bypass = await readBypass();
    bypass[url] = Date.now() + BYPASS_MS;
    await chrome.storage.session.set({ bypass });
    await chrome.downloads.download({ url });
    return { ok: true };
  },
  async retry({ id }) {
    await ready;
    const job = jobs.get(id);
    if (!job) return { ok: false, error: t("That zip is no longer open in LinkUnzip.") };
    // A second click while the first try still runs.
    if (running(job)) return { ok: true };
    return retry(job);
  },
  // A stopped or failed extraction, again with the same link, folder, selection and filter: the
  // files that are already in the folder and correct are skipped.
  async resume({ id }) {
    await ready;
    const job = jobs.get(id);
    if (!job?.lastExtract) return { ok: false, error: t("There is nothing to resume.") };
    return startExtract({ ...job.lastExtract, resume: true });
  },
  // Sent just before the popup shows Chrome's permission prompt, and again with the answer.
  async awaitAccess({ id }) {
    await ready;
    const job = jobs.get(id);
    if (job) job.awaitingAccess = true;
    return { ok: Boolean(job) };
  },
  async accessAnswer({ id, granted }) {
    await ready;
    const job = jobs.get(id);
    if (!job) return { ok: false };
    if (granted) {
      await retryWithAccess(job);
    } else {
      job.awaitingAccess = false;
      job.accessRefused = true;
      persist();
    }
    return { ok: true };
  },
  // "Use my login on <site>": remembered for that site, then the job runs again with it.
  async useLogin({ id }) {
    await ready;
    const job = jobs.get(id);
    if (!job) return { ok: false };
    if (running(job)) return { ok: true };
    const { loginSites = [] } = await chrome.storage.local.get("loginSites");
    const origin = originOf(job.url);
    if (origin && !loginSites.includes(origin)) await chrome.storage.local.set({ loginSites: [...loginSites, origin] });
    // A share link's job needs this click for itself (credentialsFor).
    job.loginChosen = true;
    return retry(job);
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = commands[message?.cmd];
  if (!handler) return false;
  handler(message, sender).then(sendResponse, (e) => {
    // No command throws on purpose: this is a bug, and the job it was about shows "LinkUnzip hit
    // a bug" with Report it (a running job is left to finish).
    const job = jobs.get(message.id);
    if (job && !running(job)) {
      fail(job, { code: "internal", message: String(e), detail: e?.stack || String(e) }, true);
      persist();
    }
    sendResponse({ ok: false, error: String(e) });
  });
  return true;
});

// ---------------------------------------------------------------------------------------
// Right-click menu and download interception
// ---------------------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  await useLanguage().catch(() => {});
  chrome.contextMenus.create({ id: MENU_ID, title: t("Extract with LinkUnzip"), contexts: ["link"] });
  // On install and on every update, so the version in the address stays current.
  chrome.runtime.setUninstallURL(`${UNINSTALL_URL}?v=${chrome.runtime.getManifest().version}`);
  // First install: the welcome page asks for site access and the folder.
  if (reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
  // Settings saved by an older version: store them in today's shape.
  const { settings } = await chrome.storage.local.get("settings");
  if (settings) await chrome.storage.local.set({ settings: migrate(settings) });
  // After an update to a version with news, the popup shows it once (whatsnew.js).
  if (reason === "install") {
    await chrome.storage.local.remove("whatsNew");
  } else if (reason === "update") {
    const news = whatsNewState(previousVersion, chrome.runtime.getManifest().version);
    if (news) await chrome.storage.local.set({ whatsNew: news });
  }
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === MENU_ID && info.linkUrl) openUiFor(info.linkUrl, info.pageUrl);
});

// "Download normally": the downloads LinkUnzip started itself for a minute, url -> expiry, so
// they aren't caught again.
const BYPASS_MS = 60_000;

/** The "download normally" links still in their minute (the expired ones left out). */
async function readBypass() {
  const { bypass = {} } = await chrome.storage.session.get("bypass").catch(() => ({}));
  const now = Date.now();
  return Object.fromEntries(Object.entries(bypass).filter(([, expiry]) => expiry > now));
}

const ARCHIVE_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/x-tar",
  "application/gzip",
  "application/x-gzip",
  "application/x-iso9660-image",
]);

function looksLikeArchive(item) {
  const mime = (item.mime || "").toLowerCase();
  return ARCHIVE_TYPES.has(mime) || isArchiveUrl(item.url) || isArchiveName(item.filename || "");
}

chrome.downloads.onCreated.addListener(async (item) => {
  const settings = await getSettings();
  if (!settings.catchDownloads || item.byExtensionId) return;
  if (!/^https?:\/\//i.test(item.url) || !looksLikeArchive(item)) return;
  if ((await readBypass())[item.url]) return;
  // Settings > Only when larger than: smaller downloads go on as usual. A size the server didn't
  // send yet is unknown, and then it is caught.
  const size = item.totalBytes > 0 ? item.totalBytes : item.fileSize > 0 ? item.fileSize : 0;
  if (settings.catchMinBytes > 0 && size > 0 && size < settings.catchMinBytes) return;

  // Pause the browser's own download rather than cancel it: some links only work once, and the
  // popup offers to continue it. It is cancelled once LinkUnzip extracted the files.
  await chrome.downloads.pause(item.id).catch(() => {});
  // ... and show what LinkUnzip would do with it instead.
  await startInspect({ url: item.url, pageUrl: item.referrer, caught: { downloadId: item.id } });
  await showPopup();
});
