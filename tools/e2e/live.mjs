// Every feature, in real Chrome, with the folder chosen in Chrome's own picker. The test profile
// is kept, so Chrome's answers about the folder are kept too: they are given once, by hand, in the
// setup run; every run after that clicks through the popup and the viewer by itself, against
// local servers and real ones, and checks every file that lands on disk.
//
// The setup loads the extension as it ships (no site allowed at install) and asks Chrome's site
// prompt for real. Chrome loads the extension afresh at every launch and forgets that answer, so
// the runs use a copy with the same id and every site allowed in its manifest (LIVE_DIR\extension,
// made again each run); the folder and its permission belong to the id, so they stay.
//
//   set E2E_MODULES=<a folder where `npm i puppeteer-core` ran>
//   node tools/e2e/live.mjs --setup     once: a Chrome window opens and asks for three clicks
//   node tools/e2e/live.mjs             every feature (local servers, then real ones)
//   node tools/e2e/live.mjs --local     local servers only (no internet)
//   node tools/e2e/live.mjs --big       also all of Blender 4.2 (925 MB written)
//   node tools/e2e/live.mjs --headful   watch it
//   node tools/e2e/live.mjs --only=password,viewer
//
// Everything lives in LIVE_DIR (default <home>\linkunzip-live, outside AppData and OneDrive):
// profile\, folder\ (the folder picked in the setup), downloads\ (Chrome's Downloads for this
// profile), data\ (test zips, made when missing; E2E_DATA uses another folder) and report\, with
// an HTML report and screenshots per run.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { downloadsName } from "../../extension/engine/dl-sink.js";
import { folderNameFor } from "../../extension/fmt.js";
import { encodeSelection, shareLink } from "../../extension/selection.js";
import { makeZip, sha256 as sha256Of } from "../test_zips.mjs";
import { CHROME, EXT, EXT_ID, ROW, clickButton, clickRow, fromMore, listFiles, openFolderRow, root, serve, sha256, sleep, stopServers, text, waitForPort } from "./lib.mjs";

const require = createRequire(`${process.env.E2E_MODULES || root}/`);
const puppeteer = require("puppeteer-core");

const LIVE = process.env.LIVE_DIR || path.join(os.homedir(), "linkunzip-live");
const PROFILE = path.join(LIVE, "profile");
const FOLDER = path.join(LIVE, "folder");
const DOWNLOADS = path.join(LIVE, "downloads");
const DATA = process.env.E2E_DATA || path.join(LIVE, "data");
const SETUP_FILE = path.join(LIVE, "setup.json");
const arg = (name) => process.argv.includes(`--${name}`);
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) || "").slice(7).split(",").filter(Boolean);
const HEADFUL = arg("headful");

const FAST = 8390;
const SLOW = 8391; // about 0.4 MB/s: Stop, Resume and restarts happen while files still come in
const CRAWL = 8392; // 40 KB/s: reading a big index takes long enough to cancel it
const NORANGE = 8393;
const DROPPY = 8394; // cuts every connection after 300 KB

// ---------------------------------------------------------------------------------------
// Results: the console, and an HTML report with the screenshots
// ---------------------------------------------------------------------------------------

const started = new Date();
const REPORT = path.join(LIVE, "report", started.toISOString().replace(/[:.]/g, "-").slice(0, 19));
const results = []; // { feature, ok, what, shot }
let feature = "";
let currentPage = null;

function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"}  [${feature}] ${what}`);
  results.push({ feature, ok: Boolean(ok), what, shot: null });
}

function skip(what) {
  console.log(`SKIP  [${feature}] ${what}`);
  results.push({ feature, ok: null, what, shot: null });
}

async function shot(page, name) {
  fs.mkdirSync(REPORT, { recursive: true });
  const file = `${String(results.length).padStart(3, "0")}-${name}.png`;
  await page.screenshot({ path: path.join(REPORT, file) }).catch(() => {});
  if (results.length) results[results.length - 1].shot ??= file;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function writeReport() {
  fs.mkdirSync(REPORT, { recursive: true });
  const failed = results.filter((r) => r.ok === false).length;
  const passed = results.filter((r) => r.ok === true).length;
  const groups = [...new Set(results.map((r) => r.feature))];
  const rows = groups
    .map((g) => {
      const items = results.filter((r) => r.feature === g);
      const state = items.some((r) => r.ok === false) ? "fail" : items.every((r) => r.ok === null) ? "skip" : "pass";
      return `<section class="${state}"><h2>${esc(g)}</h2><ul>${items
        .map((r) => `<li class="${r.ok === null ? "skip" : r.ok ? "pass" : "fail"}">${r.ok === null ? "skipped" : r.ok ? "pass" : "FAIL"}: ${esc(r.what)}${r.shot ? ` <a href="${r.shot}">screenshot</a>` : ""}</li>`)
        .join("")}</ul></section>`;
    })
    .join("\n");
  fs.writeFileSync(
    path.join(REPORT, "index.html"),
    `<!doctype html><meta charset="utf-8"><title>LinkUnzip live test ${esc(started.toLocaleString())}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 16px}h2{font-size:17px;margin:20px 0 4px}
ul{margin:0;padding-left:20px}.fail{color:#a3201b}.pass{color:#1f6b45}.skip{color:#666}section.fail h2::after{content:" (failed)"}</style>
<h1>LinkUnzip live test</h1><p>${esc(started.toLocaleString())}: ${passed} passed, ${failed} failed, ${results.length - passed - failed} skipped.</p>
${rows}`,
  );
  return path.join(REPORT, "index.html");
}

// ---------------------------------------------------------------------------------------
// Chrome with the kept profile
// ---------------------------------------------------------------------------------------

/** extension/ as it is now, with every site allowed in the manifest (same key, so the same id). */
function runCopy() {
  const dir = path.join(LIVE, "extension");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(EXT, dir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  manifest.host_permissions = ["<all_urls>"];
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

/** Chrome on the kept profile, with the extension as it ships (`real`) or the run copy. */
function launch(headless, { real = false } = {}) {
  if (!fs.existsSync(path.join(PROFILE, "Default", "Preferences"))) {
    fs.mkdirSync(path.join(PROFILE, "Default"), { recursive: true });
    fs.mkdirSync(DOWNLOADS, { recursive: true });
    fs.writeFileSync(path.join(PROFILE, "Default", "Preferences"), JSON.stringify({ download: { default_directory: DOWNLOADS, prompt_for_download: false, directory_upgrade: true } }));
  }
  return puppeteer.launch({
    executablePath: CHROME,
    headless,
    pipe: true,
    userDataDir: PROFILE,
    enableExtensions: [real ? EXT : runCopy()],
    defaultViewport: null,
    args: ["--no-first-run", "--no-default-browser-check", "--window-size=1000,900"],
  });
}

const workerTarget = (browser) =>
  browser.waitForTarget((t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${EXT_ID}/`), { timeout: 20000 });

/** An extension page: the toolbar popup's page in a tab, or with `window` the LinkUnzip window's. */
async function openPopup(browser, { window = true, width = 460, height = 760 } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.goto(`chrome-extension://${EXT_ID}/popup.html${window ? "?window=1" : ""}`);
  // Only the tab in front is drawn, and a click waits for the button to be drawn.
  await page.bringToFront();
  await page.waitForSelector('#host-chip[data-state="ok"]', { timeout: 30000 });
  currentPage = page;
  return page;
}

/** What Chrome lets the extension do, read in one of its pages. */
const access = (page) =>
  page.evaluate(async () => {
    const { getFolder, folderPermission } = await import("./folder.js");
    const { loadSettings } = await import("./settings.js");
    const base = await getFolder("base");
    return {
      allSites: await chrome.permissions.contains({ origins: ["<all_urls>"] }),
      folder: base?.name || null,
      folderPermission: base ? await folderPermission(base) : null,
      saveTo: (await loadSettings()).saveTo,
    };
  });

async function setSettings(page, patch) {
  await page.evaluate(async (p) => {
    const { loadSettings } = await import("./settings.js");
    await chrome.storage.local.set({ settings: { ...(await loadSettings()), ...p } });
    await chrome.runtime.sendMessage({ cmd: "folderChanged" });
  }, patch);
}

const session = (page) => page.evaluate(() => chrome.storage.session.get(["jobs", "current"]));
async function currentJob(page) {
  const s = await session(page);
  return s.jobs?.[s.current] || null;
}

/** Wait until the current job is in one of `phases` (or the time is up): the job. */
async function untilPhase(page, phases, ms = 180000) {
  const end = Date.now() + ms;
  for (;;) {
    const job = await currentJob(page).catch(() => null);
    if (job && phases.includes(job.phase)) return job;
    if (Date.now() > end) return job;
    await sleep(250);
  }
}

/** After a click that starts the job again: wait for that new run to end in one of `phases`. */
async function untilNewRun(page, before, phases, ms = 300000) {
  const end = Date.now() + ms;
  for (;;) {
    const job = await currentJob(page).catch(() => null);
    if (job && job.startedAt !== before && phases.includes(job.phase)) return job;
    if (Date.now() > end) return job;
    await sleep(250);
  }
}

/** Paste a link into the popup and wait for its file list (or the card that says why not). */
async function openLink(page, url) {
  if (!(await page.$("input[type=url]"))) await clickButton(page, "Extract another").catch(() => {});
  await page.waitForSelector("input[type=url]", { timeout: 15000 });
  await page.$eval("input[type=url]", (el) => (el.value = ""));
  await page.type("input[type=url]", url);
  await page.keyboard.press("Enter");
  return untilPhase(page, ["ready", "error"], 120000);
}

// ---------------------------------------------------------------------------------------
// Test zips
// ---------------------------------------------------------------------------------------

/** The generator's zips (small, many) in DATA, made once. */
function ensureData() {
  if (fs.existsSync(path.join(DATA, "small.zip")) && fs.existsSync(path.join(DATA, "many.zip"))) return;
  fs.mkdirSync(DATA, { recursive: true });
  console.log(`making the test zips in ${DATA} (once)...`);
  const r = spawnSync("python", [path.join(root, "tools", "make_test_zips.py"), "all-small", "--out", DATA], { stdio: "inherit" });
  if (r.status !== 0) throw new Error("make_test_zips.py failed");
}

/** A tiny PNG, different per `seed`. */
function png(w, h, seed) {
  const row = w * 3 + 1;
  const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([(x * 4 + seed * 40) & 255, (y * 4) & 255, 160], y * row + 1 + x * 3);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** This runner's own zips, written into DATA each run: name -> { files: {path: bytes} }. */
function makeFixtures() {
  const write = (name, entries) => {
    fs.writeFileSync(path.join(DATA, name), makeZip(entries));
    return Object.fromEntries(entries.filter((e) => !e.name.endsWith("/")).map((e) => [e.name, e.data]));
  };
  const lockedFiles = { "secret/plan.txt": Buffer.from("the plan\n".repeat(1000)), "secret/numbers.bin": Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 7) & 255)) };
  const innerFiles = { "a.txt": Buffer.from("inside the inner zip\n".repeat(200)), "b/c.bin": Buffer.from(Array.from({ length: 50000 }, (_, i) => i & 255)) };
  const inner = makeZip(Object.entries(innerFiles).map(([name, data]) => ({ name, data })));
  const viewerEntries = [
    ...["a", "b", "c", "d", "e"].map((l) => ({ name: `docs/${l}.txt`, data: Buffer.from(`This is file ${l}.\n`.repeat(4000)) })),
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ name: `photos/photo${n}.png`, data: png(96, 64, n), method: 0 })),
  ];
  return {
    locked: write("live-locked.zip", Object.entries(lockedFiles).map(([name, data]) => ({ name, data, encryption: "aes", password: "zip-pw" }))),
    outer: { ...write("live-outer.zip", [{ name: "readme.txt", data: Buffer.from("outer\n") }, { name: "inner/data.zip", data: inner, method: 0 }]), inner: innerFiles },
    viewer: write("live-viewer.zip", viewerEntries),
    // Enough small files that Resume has a few seconds of checking to do.
    many: write("live-many.zip", Array.from({ length: 3000 }, (_, i) => ({ name: `d${i % 30}/f${i}.txt`, data: Buffer.from(`file ${i}\n`.repeat(20)) }))),
  };
}

const manifestOf = (kind) => JSON.parse(fs.readFileSync(path.join(DATA, `${kind}.manifest.json`), "utf8")).files;

/** A copy of DATA/<kind>.zip under `name`, so each scenario gets a folder of its own. */
function zipCopy(kind, name) {
  fs.copyFileSync(path.join(DATA, `${kind}.zip`), path.join(DATA, name));
  return name;
}

/** Where a zip's files land: the picked folder or Downloads, then a folder named after the zip. */
const outDir = (zipName, downloads = false) => path.join(downloads ? DOWNLOADS : FOLDER, folderNameFor(zipName));

/** Start clean: the files of an earlier run of this scenario would count as already there. */
function clean(zipName) {
  for (const downloads of [false, true]) fs.rmSync(outDir(zipName, downloads), { recursive: true, force: true });
}

/**
 * The files in `dir` against `want` (name -> SHA-256), Chrome's download names when `downloads`.
 * Nothing missing, nothing wrong, nothing more.
 */
function verify(dir, want, downloads = false) {
  let bad = 0;
  for (const [name, sha] of Object.entries(want)) {
    const p = downloads ? path.join(dir, ...downloadsName(name.split("/")).parts) : path.join(dir, ...name.split("/"));
    if (!fs.existsSync(p) || sha256(p) !== sha) bad += 1;
  }
  const n = Object.keys(want).length;
  const extra = fs.existsSync(dir) ? listFiles(dir).filter((f) => !f.endsWith(".linkunzip-resume.jsonl")).length - n : -n;
  return { ok: bad === 0 && extra === 0, says: `${n - bad}/${n} files right${extra > 0 ? `, ${extra} more than wanted` : ""}` };
}

const shasOf = (files) => Object.fromEntries(Object.entries(files).map(([n, d]) => [n, sha256Of(d)]));
const shasFromManifest = (kind, only = null) => Object.fromEntries(manifestOf(kind).filter((f) => !only || only(f.name)).map((f) => [f.name, f.sha256]));

/** Start, wait for the end, and check what landed. */
async function extractAndVerify(page, zipName, want, { downloads = false, label = "", ms = 300000 } = {}) {
  await page.click("#extract-btn");
  const job = await untilPhase(page, ["done", "error", "cancelled"], ms);
  await shot(page, `${folderNameFor(zipName)}-done`);
  const v = verify(outDir(zipName, downloads), want, downloads);
  check(job?.phase === "done" && v.ok, `${label || zipName}: ${job?.phase}${job?.error ? ` (${job.error.code}: ${job.error.message})` : ""}, ${v.says}`);
  return job;
}

// ---------------------------------------------------------------------------------------
// Restarts of the background worker
// ---------------------------------------------------------------------------------------

/** Chrome stops the extension's worker, as it does after a while without events. */
async function stopWorker(browser) {
  const ids = () => browser.targets().filter((t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${EXT_ID}/`)).map((t) => t._targetId);
  const before = ids();
  if (!before.length) return false;
  const cdp = await browser.target().createCDPSession();
  await cdp.send("Target.closeTarget", { targetId: before[0] });
  await cdp.detach();
  // The engine's page connects again at once while it has work, which starts a fresh worker.
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (ids().some((id) => !before.includes(id))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------
// The scenarios
// ---------------------------------------------------------------------------------------

const scenarios = [];
const scenario = (name, fn, { real = false, big = false } = {}) => scenarios.push({ name, fn, real, big });
const local = (p, name) => `http://127.0.0.1:${p}/${name}`;

scenario("folder", async ({ page }) => {
  const zip = zipCopy("small", "live-folder.zip");
  clean(zip);
  const ready = await openLink(page, local(FAST, zip));
  const go = await text(page, "#extract-btn");
  check(ready?.phase === "ready" && /Start Extraction/.test(go || ""), `the index is read and the file list shown ("${go}")`);
  await shot(page, "folder-ready");
  await extractAndVerify(page, zip, shasFromManifest("small"), { label: "into the folder picked in Chrome's picker, with no question asked" });
});

scenario("downloads", async ({ browser }) => {
  const page = await openPopup(browser, { window: false });
  await setSettings(page, { saveTo: "downloads" });
  const zip = zipCopy("small", "live-downloads.zip");
  clean(zip);
  await openLink(page, local(FAST, zip));
  const where = await text(page, ".folder-name");
  check(where === `Downloads > ${folderNameFor(zip)}`, `the toolbar popup offers Downloads ("${where}")`);
  await extractAndVerify(page, zip, shasFromManifest("small"), { downloads: true, label: "into Downloads through Chrome's downloads" });
  const keeper = (await currentJob(page))?.keeper;
  check(keeper?.id != null, "Open folder has a download entry to show");
  await setSettings(page, { saveTo: "folder" });
  await page.close();
});

scenario("handover", async ({ browser }) => {
  // Start in the toolbar popup with a folder as the target: it hands over to the LinkUnzip window,
  // which starts it. With the engine closed first, as after a while without use, it has to start
  // again meanwhile: the window must not stay blank until it has.
  const popup = await openPopup(browser, { window: false });
  const zip = zipCopy("small", "live-handover.zip");
  clean(zip);
  await openLink(popup, local(FAST, zip));
  const offscreen = browser.targets().find((t) => t.url().endsWith("/offscreen.html"));
  if (offscreen) {
    const cdp = await browser.target().createCDPSession();
    await cdp.send("Target.closeTarget", { targetId: offscreen._targetId });
    await cdp.detach();
  }
  const opened = browser.waitForTarget((t) => t.url().includes("popup.html?window=1&start=1"), { timeout: 15000 });
  await popup.click("#extract-btn");
  const win = await (await opened).page();
  await win.bringToFront();
  const drawn = await win.waitForFunction(() => document.getElementById("view")?.childElementCount > 0, { timeout: 1500 }).then(() => true, () => false);
  await shot(win, "handover-window");
  check(drawn, "the LinkUnzip window draws at once while the extraction it was handed starts");
  const job = await untilPhase(win, ["done", "error"], 300000);
  const v = verify(outDir(zip), shasFromManifest("small"));
  check(job?.phase === "done" && v.ok, `the handed-over extraction finishes (${job?.phase}, ${v.says})`);
  // Left open: the toolbar popup reuses a LinkUnzip window that is open, here the runner's own page.
});

scenario("choose", async ({ page }) => {
  const zip = zipCopy("small", "live-choose.zip");
  clean(zip);
  await openLink(page, local(FAST, zip));
  const folders = (await page.$$eval(".fl-node[aria-expanded]", (els) => els.map((e) => e.querySelector(".fl-name").textContent))).map((n) => `${n}/`);
  const [off, into] = folders;
  await clickRow(page, off); // untick one folder
  await openFolderRow(page, into);
  const firstFile = await page.evaluate(`${ROW(into)}.querySelector(":scope > .fl-kids > .fl-node:not([aria-expanded]) .fl-name")?.textContent`);
  if (!firstFile) throw new Error(`no file right inside ${into}`);
  await clickRow(page, into); // untick a second one...
  await clickRow(page, firstFile); // ...but keep one file in it
  await sleep(800); // the totals ask the engine
  await shot(page, "choose-ticked");
  const keep = (n) => !n.startsWith(off) && (!n.startsWith(into) || n === `${into}${firstFile}`);
  await extractAndVerify(page, zip, shasFromManifest("small", keep), { label: `two folders unticked, one file kept (${firstFile})` });

  // Search, Select none, tick one hit.
  const zip2 = zipCopy("small", "live-search.zip");
  clean(zip2);
  await openLink(page, local(FAST, zip2));
  await fromMore(page, "Select none");
  await page.type("input[type=search]", "readme");
  await page.waitForFunction(() => /match/.test(document.querySelector(".fl-count")?.textContent || ""), { timeout: 10000 });
  const hit = await page.$eval(".fl-node .fl-name", (el) => el.textContent);
  await clickRow(page, hit);
  await sleep(800);
  const name = manifestOf("small").find((f) => f.name.split("/").pop() === hit)?.name;
  await extractAndVerify(page, zip2, shasFromManifest("small", (n) => n === name), { label: `search, Select none, one hit ticked (${name})` });
});

scenario("stop-resume", async ({ page }) => {
  const zip = zipCopy("small", "live-stop.zip");
  clean(zip);
  await openLink(page, local(SLOW, zip));
  await page.click("#extract-btn");
  await page.waitForFunction(() => parseInt(document.querySelector(".stat b")?.textContent.replace(/,/g, "") || "0") >= 5, { timeout: 120000 });
  await shot(page, "stop-extracting");
  await page.click("#actions-slot button.btn.danger");
  const stopped = await untilPhase(page, ["cancelled", "error", "done"], 30000);
  check(stopped?.phase === "cancelled", `Stop: ${stopped?.phase} after ${stopped?.result?.files_done} files`);
  await clickButton(page, "Resume");
  const done = await untilPhase(page, ["done", "error"], 400000);
  const v = verify(outDir(zip), shasFromManifest("small"));
  check(done?.phase === "done" && v.ok && done.result.skipped_existing > 0, `Resume skips the ${done?.result?.skipped_existing} files already there and finishes (${v.says})`);
});

scenario("restart", async ({ browser, page, fixtures }) => {
  // In the middle of the files.
  const zip = zipCopy("small", "live-restart.zip");
  clean(zip);
  await openLink(page, local(SLOW, zip));
  await page.click("#extract-btn");
  await page.waitForFunction(() => parseInt(document.querySelector(".stat b")?.textContent.replace(/,/g, "") || "0") >= 3, { timeout: 120000 });
  const restarted = await stopWorker(browser);
  check(restarted, "Chrome stopped the background worker during the extraction and a fresh one started");
  const done = await untilPhase(page, ["done", "error"], 400000);
  const v = verify(outDir(zip), shasFromManifest("small"));
  check(done?.phase === "done" && v.ok, `the extraction carries on and ends as Done, not "interrupted" (${done?.phase}${done?.error ? `: ${done.error.message}` : ""}, ${v.says})`);

  // During Resume's quiet start, while it checks the files already there (no progress yet).
  const zip2 = "live-many.zip";
  clean(zip2);
  await openLink(page, local(FAST, zip2));
  await page.click("#extract-btn");
  await page.waitForFunction(() => parseInt(document.querySelector(".stat b")?.textContent.replace(/,/g, "") || "0") >= 1000, { timeout: 120000 });
  await page.click("#actions-slot button.btn.danger");
  await untilPhase(page, ["cancelled"], 30000);
  await clickButton(page, "Resume");
  check(await stopWorker(browser), "the worker is stopped again right after Resume, while it checks the files already there");
  await sleep(12000); // past the 10 s a restarted worker gives a quiet job
  const mid = await currentJob(page);
  check(mid?.phase === "extracting" || mid?.phase === "done", `12 s after a restart during Resume's checks the job still runs (${mid?.phase}${mid?.error ? `: ${mid.error.message}` : ""})`);
  const done2 = await untilPhase(page, ["done", "error"], 600000);
  const v2 = verify(outDir(zip2), shasOf(fixtures.many));
  check(done2?.phase === "done" && v2.ok, `and finishes (${v2.says})`);
});

scenario("double-click", async ({ page }) => {
  const zip = zipCopy("small", "live-double.zip");
  clean(zip);
  await openLink(page, local(SLOW, zip));
  await page.click("#extract-btn", { count: 2 });
  await page.click("#extract-btn").catch(() => {}); // a third one if the view hasn't changed yet
  const job = await untilPhase(page, ["done", "error"], 400000);
  const v = verify(outDir(zip), shasFromManifest("small"));
  check(job?.phase === "done" && v.ok && job.result.files === manifestOf("small").length, `two clicks on Start make one extraction (${job?.result?.files} files written, ${v.says})`);
});

scenario("cancel-read", async ({ browser, page }) => {
  const zip = zipCopy("many", "live-cancel.zip");
  const offscreen = browser.targets().find((t) => t.url().endsWith("/offscreen.html"));
  const cdp = await offscreen.createCDPSession();
  const urls = new Map();
  const failed = [];
  cdp.on("Network.requestWillBeSent", (e) => urls.set(e.requestId, e.request.url));
  cdp.on("Network.loadingFailed", (e) => failed.push({ url: urls.get(e.requestId), canceled: e.canceled }));
  await cdp.send("Network.enable");
  await page.waitForSelector("input[type=url]").catch(() => clickButton(page, "Extract another"));
  await page.waitForSelector("input[type=url]");
  await page.type("input[type=url]", local(CRAWL, zip));
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /Reading/.test(document.body.innerText), { timeout: 15000 });
  await sleep(1500);
  await shot(page, "cancel-reading");
  await clickButton(page, "Cancel");
  await sleep(3000);
  const s = await session(page);
  const gone = !Object.values(s.jobs || {}).some((j) => j.url.endsWith(zip));
  const stopped = failed.some((f) => f.url?.endsWith(zip));
  check(gone && stopped, `Cancel while the index is read stops the download too (job gone: ${gone}, request stopped: ${stopped})`);
  await cdp.detach();
});

scenario("one-pass", async ({ page }) => {
  const zip = zipCopy("small", "live-onepass.zip");
  clean(zip);
  const job = await openLink(page, local(NORANGE, zip));
  check(job?.error?.code === "no_range", `a server without Range support is explained (${job?.error?.code})`);
  await shot(page, "one-pass-offer");
  await clickButton(page, "Extract everything (one pass)");
  const done = await untilNewRun(page, job?.startedAt, ["done", "error"]);
  const v = verify(outDir(zip), shasFromManifest("small"));
  check(done?.phase === "done" && done.result.stream && v.ok, `everything in one pass (${v.says})`);
});

scenario("dropped-connections", async ({ page }) => {
  const zip = zipCopy("small", "live-drops.zip");
  clean(zip);
  await openLink(page, local(DROPPY, zip));
  await extractAndVerify(page, zip, shasFromManifest("small"), { label: "every connection cut after 300 KB, files still right" });
});

scenario("password", async ({ page, fixtures }) => {
  clean("live-locked.zip");
  await openLink(page, local(FAST, "live-locked.zip"));
  await page.waitForSelector(".password-row input", { timeout: 10000 });
  check(true, "the popup asks for the password before Start");
  await page.type(".password-row input", "Wr0ng-pw!");
  await page.click("#extract-btn");
  const wrong = await untilPhase(page, ["error", "done"], 60000);
  await page.waitForFunction(() => /doesn't fit/.test(document.body.innerText), { timeout: 10000 }).catch(() => {});
  await shot(page, "password-wrong");
  check(wrong?.error?.code === "password_wrong", `a wrong password is refused (${wrong?.error?.code})`);
  await page.$eval(".password-row input", (el) => (el.value = ""));
  await page.type(".password-row input", "zip-pw");
  await clickButton(page, "Extract");
  const done = await untilNewRun(page, wrong?.startedAt, ["done", "error"], 120000);
  const v = verify(outDir("live-locked.zip"), shasOf(fixtures.locked));
  check(done?.phase === "done" && v.ok, `the right one extracts the AES files (${v.says})`);
  const stored = JSON.stringify(await page.evaluate(() => chrome.storage.session.get(null)));
  check(!stored.includes("zip-pw") && !stored.includes("Wr0ng-pw!"), "neither password was written to storage");
});

scenario("inner-zip", async ({ page, fixtures }) => {
  await openLink(page, local(FAST, "live-outer.zip"));
  await openFolderRow(page, "inner/");
  await page.click(".fl-open");
  await page.waitForFunction(() => chrome.storage.session.get(["jobs", "current"]).then((s) => Boolean(s.jobs?.[s.current]?.parentId)), { timeout: 15000 });
  const inner = await untilPhase(page, ["ready", "error"], 60000);
  check(inner?.phase === "ready" && inner.parentId, `Open on data.zip shows its own file list (${inner?.phase})`);
  await shot(page, "inner-ready");
  clean("data.zip");
  await extractAndVerify(page, "data.zip", shasOf(fixtures.outer.inner), { label: "the zip inside the zip extracts" });
});

scenario("viewer", async ({ browser, page }) => {
  await openLink(page, local(FAST, "live-viewer.zip"));
  await openFolderRow(page, "docs/");
  const opened = browser.waitForTarget((t) => t.url().includes("/viewer.html"), { timeout: 15000 });
  await page.evaluate(`${ROW("a.txt")}.querySelector(":scope > .fl-row .fl-peek").click()`);
  const viewer = await (await opened).page();
  await viewer.bringToFront();
  await viewer.setViewport({ width: 1000, height: 800 });
  await viewer.waitForFunction(() => /This is file a/.test(document.getElementById("view").innerText), { timeout: 20000 });
  check(true, "Preview shows a text file from inside the zip");
  // Next as fast as it can be pressed: what ends on screen must be the last file asked for.
  for (let i = 0; i < 4; i++) {
    await viewer.waitForSelector("#next:not([disabled])", { timeout: 15000 });
    await viewer.click("#next");
  }
  await viewer.waitForFunction(() => document.getElementById("name").textContent === "e.txt" && /This is file e/.test(document.getElementById("view").innerText), { timeout: 20000 }).catch(() => {});
  await sleep(1500); // a late answer for an earlier file would land now
  const shown = await viewer.evaluate(() => ({ name: document.getElementById("name").textContent, body: document.getElementById("view").innerText.slice(0, 40) }));
  await shot(viewer, "viewer-next");
  check(shown.name === "e.txt" && /This is file e/.test(shown.body), `Next four times quickly ends on e.txt with its own text ("${shown.name}": "${shown.body.trim().slice(0, 20)}")`);
  await viewer.close();
});

scenario("image-grid", async ({ browser }) => {
  const page = await openPopup(browser);
  await setSettings(page, { imageGrid: true });
  await page.reload();
  await page.waitForSelector('#host-chip[data-state="ok"]', { timeout: 30000 });
  await openLink(page, local(FAST, "live-viewer.zip"));
  // Nothing clicked in the list yet: the whole zip, not the first folder.
  const untouched = browser.waitForTarget((t) => t.url().includes("/viewer.html") && t.url().includes("grid="), { timeout: 15000 });
  await fromMore(page, "Grid");
  const top = await untouched;
  check(new URL(top.url()).searchParams.get("grid") === "", `Grid on a list nobody clicked yet opens the top level (${new URL(top.url()).searchParams.get("grid") || "top"})`);
  await (await top.page()).close();
  await page.bringToFront();
  await openFolderRow(page, "photos/"); // Grid shows the folder the list is on
  const opened = browser.waitForTarget((t) => t.url().includes("/viewer.html") && t.url().includes("grid="), { timeout: 15000 });
  await fromMore(page, "Grid");
  const grid = await (await opened).page();
  await grid.bringToFront();
  await grid.setViewport({ width: 1000, height: 800 });
  const shown = await grid
    .waitForFunction(() => [...document.querySelectorAll("#grid img")].filter((i) => i.complete && i.naturalWidth > 0).length >= 6, { timeout: 30000 })
    .then(() => true, () => false);
  await shot(grid, "grid");
  check(shown, "the image grid draws all 6 photos as thumbnails");
  await grid.close();
  await setSettings(page, { imageGrid: false });
  await page.close();
});

scenario("caught-download", async ({ browser, page }) => {
  await setSettings(page, { catchDownloads: true });
  const caught = async (name) => {
    const site = await browser.newPage();
    await site.goto(local(FAST, ""));
    await site.click(`a[href="${name}"]`);
    let job = null;
    for (let i = 0; i < 80 && !job; i++) {
      await sleep(250);
      const { jobs = {} } = await session(page);
      job = Object.values(jobs).find((j) => j.caught && j.url.endsWith(`/${name}`) && j.phase === "ready") || null;
    }
    await site.close();
    await page.bringToFront();
    return job;
  };
  const downloadState = (id) => page.evaluate((x) => chrome.downloads.search({ id: x }).then((r) => r[0]?.state || "gone"), id);

  const one = await caught(zipCopy("small", "live-caught-continue.zip"));
  check(Boolean(one), "a .zip download is paused and opened in LinkUnzip instead");
  await page.reload();
  await page.waitForSelector('#host-chip[data-state="ok"]', { timeout: 30000 });
  await clickButton(page, "Continue Download");
  let state = "";
  for (let i = 0; i < 60 && state !== "complete"; i++) {
    await sleep(250);
    state = await downloadState(one?.caught?.downloadId);
  }
  check(state === "complete", `Continue Download lets Chrome finish it (${state})`);

  const two = await caught(zipCopy("small", "live-caught-cancel.zip"));
  await page.reload();
  await page.waitForSelector('#host-chip[data-state="ok"]', { timeout: 30000 });
  await page.click("#actions-slot .btn.cancel");
  await sleep(1500);
  state = await downloadState(two?.caught?.downloadId);
  check(state === "gone" || state === "interrupted", `Cancel also stops the paused download (${state})`);
  await setSettings(page, { catchDownloads: false });
});

// ---- real servers -------------------------------------------------------------------------

const REAL = {
  github: { url: "https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-x86_64-pc-windows-msvc.zip", pick: null },
  huggingface: { url: "https://huggingface.co/datasets/nlphuji/flickr30k/resolve/main/flickr30k-images.zip", pick: "1000092795.jpg" },
  coco: { url: "http://images.cocodataset.org/zips/train2017.zip", pick: "000000000009.jpg" },
  blender: { url: "https://download.blender.org/release/Blender4.2/blender-4.2.0-windows-x64.zip", pick: null, big: true },
};

for (const [name, c] of Object.entries(REAL)) {
  scenario(
    `real-${name}`,
    async ({ page }) => {
      const zip = c.url.split("/").pop();
      clean(zip);
      const t0 = Date.now();
      const ready = await openLink(page, c.url);
      if (ready?.phase !== "ready") return check(false, `${name}: the index (${ready?.error?.code}: ${ready?.error?.message})`);
      check(true, `${name}: index of ${ready.report.files.toLocaleString()} files read in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      if (c.pick) {
        await fromMore(page, "Select none");
        await page.type("input[type=search]", c.pick);
        await page.waitForFunction(() => /match/.test(document.querySelector(".fl-count")?.textContent || ""), { timeout: 30000 });
        await clickRow(page, c.pick);
        await sleep(1000);
      }
      await shot(page, `real-${name}-ready`);
      await page.click("#extract-btn");
      const done = await untilPhase(page, ["done", "error"], c.big ? 3600000 : 900000);
      await shot(page, `real-${name}-done`);
      const r = done?.result;
      const onDisk = fs.existsSync(outDir(zip)) ? listFiles(outDir(zip)).length : 0;
      check(
        done?.phase === "done" && r.verified_files === r.files && onDisk === r.files && r.files === (c.pick ? 1 : ready.report.files),
        `${name}: ${r?.files} files, every one checked by CRC-32, ${onDisk} on disk, ${(r?.downloaded_bytes / 1048576).toFixed(1)} MB downloaded${done?.error ? ` (${done.error.message})` : ""}`,
      );
    },
    { real: true, big: c.big },
  );
}

scenario(
  "share-link",
  async ({ browser, page }) => {
    // A share link opens on linkunzip.app, which hands it to the extension: the zip opens with
    // the ticks from the link.
    const zip = zipCopy("small", "live-shared.zip");
    const pick = manifestOf("small")[0].name;
    const link = shareLink({ url: local(FAST, zip), selection: await encodeSelection({ marks: { "": false, [pick]: true } }) });
    const site = await browser.newPage();
    await site.goto(link);
    let job = null;
    for (let i = 0; i < 80 && !job; i++) {
      await sleep(250);
      const { jobs = {} } = await session(page);
      job = Object.values(jobs).find((j) => j.url.endsWith(zip) && j.phase === "ready") || null;
    }
    await shot(site, "share-site");
    await site.close();
    const { drafts = {} } = await page.evaluate(() => chrome.storage.session.get("drafts"));
    const marks = drafts[job?.id]?.marks || {};
    check(Boolean(job) && marks[pick] === true, `linkunzip.app/open hands the link over and the ticks come with it (${JSON.stringify(marks)})`);
  },
  { real: true },
);

// ---------------------------------------------------------------------------------------
// Setup: Chrome's questions, answered once by hand
// ---------------------------------------------------------------------------------------

async function setup() {
  fs.mkdirSync(FOLDER, { recursive: true });
  console.log(`Test profile: ${PROFILE}\nTest folder:  ${FOLDER}\n`);
  let browser = await launch(false, { real: true });
  await workerTarget(browser);
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${EXT_ID}/welcome.html`);
  await page.bringToFront();
  let a = await access(page);
  const fresh = a.folder !== path.basename(FOLDER) || a.saveTo !== "folder";

  // Chrome's site prompt, for real (on a fresh profile: Chrome forgets it at the next launch).
  if (fresh && !a.allSites) {
    console.log('1. Chrome asks whether LinkUnzip may read every site. Click "Allow".');
    await page.click("#allow-all");
    while (!(a = await access(page)).allSites) await sleep(500);
    console.log("   done.\n");
  }
  if (fresh) {
    console.log(`2. Chrome's folder picker opens. Paste this into its address bar, press Enter, then click "Select Folder":\n     ${FOLDER}\n   If Chrome then asks to let the site edit files, click "Edit files".`);
    await page.click("#folder");
    while ((a = await access(page)).folder !== path.basename(FOLDER) || a.saveTo !== "folder") await sleep(500);
    // The right folder, not another one with the same name.
    const probe = await page.evaluate(async () => {
      const { getFolder } = await import("./folder.js");
      const f = await (await (await getFolder("base")).getFileHandle("probe.txt", { create: true })).createWritable();
      await f.write("probe");
      await f.close();
      return true;
    });
    const right = probe && fs.existsSync(path.join(FOLDER, "probe.txt"));
    fs.rmSync(path.join(FOLDER, "probe.txt"), { force: true });
    if (!right) throw new Error(`that wasn't ${FOLDER}: run the setup again and pick that folder`);
    console.log("   done.\n");
  }

  // After a restart Chrome asks about the folder again, and offers to remember the answer.
  await browser.close();
  browser = await launch(false);
  await workerTarget(browser);
  const again = await browser.newPage();
  await again.goto(`chrome-extension://${EXT_ID}/popup.html?window=1`);
  await again.bringToFront();
  if ((await access(again)).folderPermission !== "granted") {
    console.log('3. Chrome asks whether LinkUnzip may edit files in "folder". Click "Allow on every visit".');
    await again.evaluate(() => {
      const b = document.createElement("button");
      b.id = "live-ask";
      b.textContent = "Ask for the folder";
      b.style.cssText = "position:fixed;top:0;left:0;z-index:99999";
      b.onclick = async () => {
        const { getFolder } = await import("./folder.js");
        await (await getFolder("base")).requestPermission({ mode: "readwrite" });
      };
      document.body.append(b);
    });
    await again.click("#live-ask");
    while ((await access(again)).folderPermission !== "granted") await sleep(500);
    console.log("   done.\n");
  }
  await browser.close();

  // Kept across a restart, also without a window?
  browser = await launch(true);
  await workerTarget(browser);
  const check2 = await browser.newPage();
  await check2.goto(`chrome-extension://${EXT_ID}/popup.html?window=1`);
  a = await access(check2);
  await browser.close();
  if (!a.allSites || a.folderPermission !== "granted") {
    throw new Error(`Chrome didn't keep the answers (folder: ${a.folderPermission}). Run the setup again and choose "Allow on every visit".`);
  }
  fs.writeFileSync(SETUP_FILE, JSON.stringify({ at: new Date().toISOString(), folder: FOLDER }, null, 2));
  console.log("Setup done. From now on: node tools/e2e/live.mjs");
}

// ---------------------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------------------

async function run() {
  if (!fs.existsSync(SETUP_FILE)) throw new Error("no setup yet: run node tools/e2e/live.mjs --setup first");
  ensureData();
  const fixtures = makeFixtures();
  serve(FAST, DATA);
  serve(SLOW, DATA, { mbps: 0.4 });
  serve(CRAWL, DATA, { mbps: 0.04 });
  serve(NORANGE, DATA, { rangeless: true });
  serve(DROPPY, DATA, { dropEvery: 300_000 });
  await Promise.all([FAST, SLOW, CRAWL, NORANGE, DROPPY].map(waitForPort));

  const browser = await launch(!HEADFUL);
  try {
    await workerTarget(browser);
    feature = "setup kept";
    const page = await openPopup(browser);
    const a = await access(page);
    check(a.allSites && a.folderPermission === "granted" && a.saveTo === "folder", `Chrome kept every answer of the setup (every site: ${a.allSites}, folder "${a.folder}": ${a.folderPermission})`);
    if (!a.allSites || a.folderPermission !== "granted") return;

    for (const s of scenarios) {
      if (ONLY.length ? !ONLY.includes(s.name) : (s.real && arg("local")) || (s.big && !arg("big"))) continue;
      feature = s.name;
      console.log(`\n--- ${s.name}`);
      try {
        await page.bringToFront();
        await s.fn({ browser, page, fixtures });
      } catch (e) {
        check(false, `stopped: ${e.message.split("\n")[0]}`);
        await shot(currentPage || page, `${s.name}-failure`);
        // The next scenario starts from the pick view.
        await page.reload().catch(() => {});
        await page.waitForSelector('#host-chip[data-state="ok"]', { timeout: 30000 }).catch(() => {});
      }
      currentPage = page;
      // Put the zip away so the next scenario starts clean (the window shows one zip at a time),
      // stopping it first if a failure left it running.
      const job = await currentJob(page).catch(() => null);
      if (job?.phase === "extracting") {
        await page.evaluate((id) => chrome.runtime.sendMessage({ cmd: "cancel", id }), job.id);
        await untilPhase(page, ["cancelled", "error", "done"], 30000);
      }
      if (job) await page.evaluate((id) => chrome.runtime.sendMessage({ cmd: "dismiss", id }), job.id);
    }
  } finally {
    await browser.close().catch(() => {});
    stopServers();
    for (const f of fs.readdirSync(DATA)) if (/^live-.*\.zip$/.test(f)) fs.rmSync(path.join(DATA, f), { force: true });
  }
}

try {
  if (arg("setup")) await setup();
  else await run();
} catch (e) {
  console.error("ERROR", e.message);
  results.push({ feature: feature || "run", ok: false, what: e.message, shot: null });
}
if (!arg("setup")) {
  const report = writeReport();
  const failed = results.filter((r) => r.ok === false).length;
  console.log(`\n${failed ? `${failed} FAILED` : "all passed"}. Report: ${report}`);
}
process.exit(results.some((r) => r.ok === false) ? 1 : 0);
