// End-to-end test of the popup: real Chrome, the extension as it ships (the browser engine, no
// helper), and local servers. It drives the popup like a user would and checks the files that
// land in Downloads against the generator's manifest; error cards and other states it can't
// produce for real are shown with canned state (the stubbed views).
//
//   python tools/make_test_zips.py all-small --out <data>
//   set E2E_MODULES=<a folder where `npm i puppeteer-core` ran>
//   set E2E_DATA=<data>          (default %LOCALAPPDATA%\linkunzip-test\engine-data)
//   node tools/e2e/extension.mjs [--shots <dir>] [--stubs-only]
//
// The real runs use a copy of the extension with every site allowed (a test can't click Chrome's
// permission prompt); the manifest itself is checked to ask for no site at install.

import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { downloadsName } from "../../extension/engine/dl-sink.js";
import { FEATURES } from "../../extension/engine/engine.js";
import { COLUMNS, rowsOf, writeParquet } from "../parquet_write.mjs";
import { makeZip } from "../test_zips.mjs";
import { CHROME, EXT, EXT_ID, ROW, buttonLabels, clickButton, clickRow, fromMore, listFiles, openFolderRow, root, rowNames, serve, sha256, sleep, stopServers, text, waitFor, waitForPort } from "./lib.mjs";

const require = createRequire(`${process.env.E2E_MODULES || root}/`);
const puppeteer = require("puppeteer-core");

const LOCAL = process.env.LOCALAPPDATA || os.tmpdir();
const DATA = process.env.E2E_DATA || path.join(LOCAL, "linkunzip-test", "engine-data");
const WORK = path.join(LOCAL, "linkunzip-e2e");
const SHOTS = process.argv.includes("--shots")
  ? process.argv[process.argv.indexOf("--shots") + 1]
  : path.join(WORK, "shots");
// --stubs-only: just the load checks and the stubbed views (quick, no local servers needed).
const STUBS_ONLY = process.argv.includes("--stubs-only");
const FAST = 8090;
const SLOW = 8091;
const NORANGE = 8092;

fs.mkdirSync(SHOTS, { recursive: true });
let failures = 0;
let lastPopup = null;
let lastWorker = null;

function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures += 1;
}

/** A copy of extension/ with every site allowed at install (same key, so the same id). */
function testCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-popup-ext-"));
  fs.cpSync(EXT, dir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  manifest.host_permissions = ["<all_urls>"];
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

/** A Chrome profile whose downloads go into `dir`. */
function profileWithDownloads(dir) {
  const profile = fs.mkdtempSync(path.join(WORK, "profile-"));
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
  fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: dir, prompt_for_download: false, directory_upgrade: true } }));
  return profile;
}

/**
 * The files of `<kind>.manifest.json` saved through Chrome's downloads into `folder` (with the
 * names Chrome takes), compared by SHA-256; `only` limits it to some names.
 */
function verifyDownloads(folder, kind, only = null) {
  const manifest = JSON.parse(fs.readFileSync(path.join(DATA, `${kind}.manifest.json`), "utf8"));
  const files = manifest.files.filter((f) => !only || only.includes(f.name));
  let bad = 0;
  for (const f of files) {
    const p = path.join(folder, ...downloadsName(f.name.split("/")).parts);
    if (!fs.existsSync(p) || sha256(p) !== f.sha256) bad += 1;
  }
  const extra = listFiles(folder).length - files.length;
  return { ok: bad === 0 && extra === 0, last: `${files.length - bad}/${files.length} files right${extra ? `, ${extra} more than wanted` : ""}` };
}

/** A copy of `<kind>.zip` under another name, so each run gets its own Downloads folder. */
function zipCopy(kind, name) {
  fs.copyFileSync(path.join(DATA, `${kind}.zip`), path.join(DATA, name));
  return name;
}

async function shot(page, name) {
  const file = path.join(SHOTS, `${name}.png`);
  await page.screenshot({ path: file });
  return file;
}

async function openPopup(browser, params = "") {
  const page = await browser.newPage();
  await page.setViewport({ width: 400, height: 700, deviceScaleFactor: 2 });
  await page.goto(`chrome-extension://${EXT_ID}/popup.html${params}`);
  return page;
}

/** The browser engine's hello, as the background stores it (`engineInfo`). */
const ENGINE_INFO = { type: "hello", version: "1.2.0", protocol: 2, features: FEATURES, os: "browser", engine: "browser", downloads_dir: "" };

/** A job that has read its index (`ready`), with a report like the engine's. */
function readyJob(report = {}) {
  const GB = 1024 ** 3;
  return {
    id: "j-ready",
    url: "http://127.0.0.1:8090/big.zip",
    pageUrl: "",
    name: "big.zip",
    phase: "ready",
    loginSent: false,
    output: "C:\\Users\\me\\Downloads\\LinkUnzip\\big",
    report: {
      url: "http://127.0.0.1:8090/big.zip", mode: "range", archive_size: 0.9 * GB, files: 24, dirs: 3,
      compressed: 0.88 * GB, extracted: 1.2 * GB, normal_needs: 2.1 * GB, linkunzip_needs: 1.2 * GB,
      free: 40 * GB, drive: "C:", normal_fits: true, linkunzip_fits: true, unsupported: 0,
      unsupported_sample: [], largest: [{ name: "videos/big.mp4", size: 0.4 * GB }],
      ...report,
    },
  };
}

/**
 * Open the popup with chrome.storage.session and the messages to the background replaced by canned
 * answers, for states the real runs don't reach. `session` is what the popup reads at
 * start; `replies` maps a command to its answer (default {ok: true}). In the page, window.__sent
 * holds every message sent and window.__emit(changes) plays a storage change.
 */
async function openStubbedPopup(browser, { session, replies = {}, local = null, archive = null, scheme = null, ua = null }, params = "") {
  const page = await browser.newPage();
  if (ua) await page.setUserAgent(ua);
  await page.setViewport({ width: 400, height: 700, deviceScaleFactor: 2 });
  if (scheme) await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
  await page.evaluateOnNewDocument((cfg) => {
    const state = cfg.session;
    const listeners = [];
    window.__sent = [];
    window.__emit = (changes) => {
      for (const [k, v] of Object.entries(changes)) state[k] = v.newValue;
      for (const fn of listeners) fn(changes, "session");
    };
    chrome.storage.session.get = async () => JSON.parse(JSON.stringify(state));
    chrome.storage.onChanged.addListener = (fn) => listeners.push(fn);
    if (cfg.local) chrome.storage.local.get = async () => JSON.parse(JSON.stringify(cfg.local));
    navigator.clipboard.writeText = async (t) => (window.__copied = t);
    if (cfg.archive) window.__fake = fakeHelper(cfg.archive);
    chrome.runtime.sendMessage = async (m) => {
      window.__sent.push(m);
      if (window.__fake?.[m.cmd]) return window.__fake[m.cmd](m);
      const r = cfg.replies[m.cmd];
      return r === undefined ? { ok: true } : r;
    };

    // list / search / measure over a made-up archive, the way protocol 2 describes them.
    // `spec` rows: [path, size] for one file, [folder, count, size] for many generated files.
    function fakeHelper(spec) {
      const files = [];
      for (const [path, a, b] of spec) {
        if (b === undefined) files.push({ path, size: a });
        else for (let i = 0; i < a; i++) files.push({ path: `${path}img${String(i).padStart(6, "0")}.jpg`, size: b });
      }
      for (const f of files) f.compressed = Math.round(f.size * 0.9);
      const tree = new Map();
      const node = (d) => tree.get(d) || tree.set(d, { dirs: new Map(), files: [] }).get(d);
      for (const f of files) {
        const parts = f.path.split("/");
        let dir = "";
        for (const part of parts.slice(0, -1)) {
          const sub = node(dir).dirs.get(part) || { files: 0, size: 0, compressed: 0 };
          sub.files += 1;
          sub.size += f.size;
          sub.compressed += f.compressed;
          node(dir).dirs.set(part, sub);
          dir += `${part}/`;
        }
        node(dir).files.push(f);
      }
      const byName = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      const fileItem = (f) => ({ name: f.path.split("/").pop(), path: f.path, dir: false, size: f.size, compressed: f.compressed, unsupported: f.path.endsWith(".pdf") ? "encrypted" : null });
      const sorted = new Map();
      const children = (dir) => {
        if (!sorted.has(dir)) {
          const n = tree.get(dir) || { dirs: new Map(), files: [] };
          const dirs = [...n.dirs].map(([name, a]) => ({ name, path: `${dir}${name}/`, dir: true, ...a })).sort(byName);
          sorted.set(dir, [...dirs, ...n.files.map(fileItem).sort(byName)]);
        }
        return sorted.get(dir);
      };
      const at = (path) => (p) => path === p || (p.endsWith("/") && path.startsWith(p));
      // The file list's ticks: the nearest marked parent (or the path's own mark) wins.
      const nearest = (marks, path) => {
        if (path in marks) return marks[path];
        for (let i = path.lastIndexOf("/", path.length - 2); i > 0; i = path.lastIndexOf("/", i - 1)) {
          if (path.slice(0, i + 1) in marks) return marks[path.slice(0, i + 1)];
        }
        return "" in marks ? marks[""] : true;
      };
      const chosen = (path, sel) =>
        sel?.marks ? nearest(sel.marks, path) : (!sel?.paths?.length || sel.paths.some(at(path))) && !(sel?.exclude || []).some(at(path));
      // Searches like the engine's: `*.jpg` is a pattern, anything else text in the path.
      const matcher = (query) => {
        let q = query.trim().toLowerCase();
        const types = q.match(/^ext:(\S+)\s*/);
        if (types) q = q.slice(types[0].length);
        const exts = types ? types[1].split(",") : null;
        const re = /[*?]/.test(q) ? new RegExp(`^${q.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`) : null;
        return (p) => {
          const lower = p.toLowerCase();
          if (exts && !exts.includes(lower.slice(lower.lastIndexOf(".") + 1))) return false;
          return re ? re.test(lower) : lower.includes(q);
        };
      };
      return {
        list: ({ dir = "", offset = 0, limit = 500 }) => {
          const all = children(dir);
          return { ok: true, listing: { type: "listing", dir, offset, total: all.length, items: all.slice(offset, offset + Math.min(limit, 2000)) } };
        },
        search: ({ query, limit = 200 }) => {
          const test = matcher(query);
          const hits = files.filter((f) => test(f.path));
          return { ok: true, results: { type: "search_results", query, total: hits.length, items: hits.slice(0, limit).map(fileItem) } };
        },
        tickMatches: ({ marks = {}, query, ticked = true }) => {
          const test = matcher(query);
          const out = { ...marks };
          let matched = 0;
          for (const f of files) {
            if (!test(f.path)) continue;
            out[f.path] = ticked;
            matched += 1;
          }
          return { ok: true, marks: out, matched };
        },
        measure: ({ select }) => {
          const m = { type: "measured", files: 0, extracted: 0, compressed: 0 };
          for (const f of files) {
            if (!chosen(f.path, select)) continue;
            m.files += 1;
            m.extracted += f.size;
            m.compressed += f.compressed;
          }
          return { ok: true, measured: m };
        },
      };
    }
  }, { session, replies: { ping: { ok: true, info: session.engineInfo }, ...replies }, local, archive });
  await page.goto(`chrome-extension://${EXT_ID}/popup.html${params}`);
  return page;
}

// The made-up archive for the file list: COCO-sized folder plus a few small ones (118,296 files).
const ARCHIVE = [
  ["train/", 118287, 160000],
  ["labels/a.txt", 100],
  ["labels/b.txt", 100],
  ["labels/c.txt", 100],
  ["docs/readme.txt", 2000],
  ["docs/api/index.html", 5000],
  ["docs/api/style.css", 1000],
  ["docs/guide.pdf", 50000],
  ["LICENSE", 1100],
  ["README.md", 2500],
];

/** A job in the error state, as background.js stores it. */
function failedJob(code, { error = {}, ...extra } = {}) {
  return {
    id: `j-${code}`,
    url: "https://files.example.com/private/data.zip?token=secret",
    pageUrl: "",
    name: "data.zip",
    phase: "error",
    failedWhile: "inspect",
    loginSent: false,
    output: "C:\\Users\\me\\Downloads\\LinkUnzip\\data",
    error: { code, message: `stub ${code}`, detail: `detail for ${code}`, host: "files.example.com", ...error },
    ...extra,
  };
}

/** Replace the job's folder (typing over a selection is flaky in headless). */
async function setFolderField(page, value) {
  await page.$eval('input[id^="folder-"]', (el, v) => {
    el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}


async function run() {
  if (!STUBS_ONLY) {
    if (!fs.existsSync(path.join(DATA, "small.zip"))) throw new Error(`no small.zip in ${DATA} (python tools/make_test_zips.py all-small --out <data>)`);
    serve(FAST, DATA);
    serve(SLOW, DATA, { mbps: 0.4 });
    serve(NORANGE, DATA, { rangeless: true });
    await Promise.all([FAST, SLOW, NORANGE].map(waitForPort));
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
  check(
    !("host_permissions" in manifest) && manifest.optional_host_permissions?.includes("<all_urls>") && !manifest.optional_permissions?.includes("cookies"),
    "the manifest asks for no site at install (optional_host_permissions only) and no cookies permission",
  );
  const downloads = fs.mkdtempSync(path.join(WORK, "dl-"));
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    pipe: true,
    userDataDir: profileWithDownloads(downloads),
    enableExtensions: [STUBS_ONLY ? EXT : testCopy()],
    args: ["--no-first-run", "--no-default-browser-check", "--window-size=900,900"],
  });
  try {
    const worker = await browser.waitForTarget(
      (t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${EXT_ID}/`),
      { timeout: 20000 },
    );
    check(Boolean(worker), `extension loaded with the expected id ${EXT_ID}`);
    // A first install opens the setup page.
    const welcomeTarget = await browser
      .waitForTarget((t) => t.url() === `chrome-extension://${EXT_ID}/welcome.html`, { timeout: 10000 })
      .catch(() => null);
    check(Boolean(welcomeTarget), "installing the extension opens the setup page");
    // The install handler adds the menu entry before it opens that page. Creating the same menu id
    // again fails with "duplicate id" only if the entry already exists.
    const sw0 = await worker.worker();
    const dup = await sw0.evaluate(
      () =>
        new Promise((resolve) =>
          chrome.contextMenus.create({ id: "linkunzip-extract-link", title: "x", contexts: ["link"] }, () =>
            resolve(chrome.runtime.lastError?.message || "created"),
          ),
        ),
    );
    check(/duplicate/i.test(dup), `the right-click entry "Extract with LinkUnzip" is registered (${dup})`);
    if (welcomeTarget) {
      const welcome = await welcomeTarget.page();
      await welcome.setViewport({ width: 900, height: 900 });
      await welcome.waitForFunction(() => document.getElementById("folder-status").textContent !== "", { timeout: 10000 }).catch(() => {});
      const steps = await welcome.evaluate(() => ({
        go: Boolean(document.getElementById("go")),
        sites: document.getElementById("row-sites").dataset.state || "ask",
        allow: !document.getElementById("allow-all").hidden,
        folder: document.getElementById("folder-status").textContent,
      }));
      // The real-run copy has every site allowed; the stubs-only run loads the extension as it ships.
      const wantSites = STUBS_ONLY ? "ask" : "done";
      check(
        steps.go && steps.sites === wantSites && steps.allow === (wantSites === "ask") && /Downloads/.test(steps.folder),
        `the welcome page: Go try it, site access (${steps.sites}), where files go ("${steps.folder}")`,
      );
      await shot(welcome, "00-welcome");
      await welcome.close();
    }
    lastWorker = worker;
    if (STUBS_ONLY) {
      await stubbedViews(browser);
      return;
    }

    // ---- 1. paste a URL, read the index, extract into Downloads ------------------------------
    const jobsNow = async () => (await (await worker.worker()).evaluate(() => chrome.storage.session.get(["jobs", "current"])));
    const currentJob = async () => {
      const s = await jobsNow();
      return s.jobs?.[s.current] || null;
    };
    let popup = await openPopup(browser);
    lastPopup = popup;
    await popup.waitForSelector('#host-chip[data-state="ok"]', { timeout: 20000 });
    check(/In browser/.test(await text(popup, "#host-chip")), `popup: the engine runs in the browser (${await text(popup, "#host-chip")})`);
    await shot(popup, "01-pick");

    await popup.type("input[type=url]", `http://127.0.0.1:${FAST}/${zipCopy("small", "first.zip")}`);
    await popup.keyboard.press("Enter");
    await popup.waitForSelector(".fl-row", { timeout: 30000 });
    const folderShown = await text(popup, ".folder-name");
    const go = await text(popup, "#extract-btn");
    check(folderShown === "Downloads > first" && /Start Extraction \(203 files/.test(go), `ready: "${go}" into ${folderShown}`);
    await shot(popup, "02-ready");
    await popup.click("#extract-btn");
    // Into Downloads the toolbar popup starts it right there and shows the progress.
    await popup.waitForSelector(".zero-line", { timeout: 180000 });
    const zeroText = await text(popup, ".zero-line");
    check(/Zip stored on disk\s*0 B/.test(zeroText), `done view says "${zeroText}"`);
    const doneLabels = await buttonLabels(popup);
    check(doneLabels.includes("Open folder"), `done view offers Open folder (${doneLabels.join(" | ")})`);
    await shot(popup, "04-done");
    const v1 = verifyDownloads(path.join(downloads, "first"), "small");
    check(v1.ok, `every file in Downloads/first matches the manifest (${v1.last})`);
    const kept = (await currentJob())?.keeper;
    const keptItem = await (await worker.worker()).evaluate((id) => chrome.downloads.search({ id }).then((x) => x[0] || null), kept?.id ?? -1);
    check(Boolean(keptItem?.exists) && keptItem.filename.startsWith(path.join(downloads, "first")), `Open folder has a file to show: ${keptItem ? path.relative(downloads, keptItem.filename) : "none"}`);
    const granted = await sw0.evaluate(() => chrome.permissions.getAll()).catch(async () => (await worker.worker()).evaluate(() => chrome.permissions.getAll()));
    const done1 = await currentJob();
    check(done1?.loginSent === false && !(granted.permissions || []).includes("cookies"), "the public link worked with no login sent and no cookies permission");

    // ---- 1b. choose files: untick a folder ------------------------------------------------------
    await clickButton(popup, "Extract another");
    await popup.waitForSelector("input[type=url]");
    await popup.type("input[type=url]", `http://127.0.0.1:${FAST}/${zipCopy("small", "chosen.zip")}`);
    await popup.keyboard.press("Enter");
    await popup.waitForSelector(".fl-row", { timeout: 30000 });
    const firstFolder = (await rowNames(popup)).find((n) => n.endsWith("/"));
    await clickRow(popup, firstFolder);
    const small = JSON.parse(fs.readFileSync(path.join(DATA, "small.manifest.json"), "utf8"));
    const keep = small.files.filter((f) => !f.name.startsWith(firstFolder)).map((f) => f.name);
    await popup.waitForFunction((p) => (document.querySelector(".fl-totals")?.textContent || "").startsWith(p), { timeout: 15000 }, `${keep.length} files`);
    await shot(popup, "02b-ready-chosen");
    await popup.click("#extract-btn");
    await popup.waitForSelector(".zero-line", { timeout: 180000 });
    const v1b = verifyDownloads(path.join(downloads, "chosen"), "small", keep);
    check(v1b.ok, `a real extraction of the ticked files (all but ${firstFolder}) matches the manifest (${v1b.last})`);

    // ---- 2. stop in the middle, then Resume -------------------------------------------------------
    await clickButton(popup, "Extract another");
    await popup.waitForSelector("input[type=url]");
    await popup.type("input[type=url]", `http://127.0.0.1:${SLOW}/${zipCopy("small", "stopped.zip")}`);
    await popup.keyboard.press("Enter");
    await popup.waitForSelector("#extract-btn", { timeout: 60000 });
    await popup.click("#extract-btn");
    await popup.waitForSelector(".big-pct", { timeout: 15000 });
    // Let some files finish, so Resume has something to skip.
    await popup.waitForFunction(() => parseInt(document.querySelector(".stat b")?.textContent.replace(/,/g, "") || "0") >= 5, { timeout: 120000 });
    await shot(popup, "03-extracting");
    await popup.click("#actions-slot button.btn.danger");
    await popup.waitForFunction(() => document.querySelector("h1")?.textContent === "Stopped", { timeout: 30000 });
    const halfSaved = listFiles(path.join(downloads, "stopped")).filter((f) => /\.crdownload$/i.test(f));
    check(halfSaved.length === 0, `stopping leaves no half-saved files (${halfSaved.length})`);
    await shot(popup, "05-stopped");
    const finishedBefore = (await currentJob())?.result?.files_done || 0;
    await clickButton(popup, "Resume");
    await popup.waitForSelector(".zero-line", { timeout: 300000 });
    const resumed = await currentJob();
    const v2 = verifyDownloads(path.join(downloads, "stopped"), "small");
    check(
      v2.ok && finishedBefore > 0 && resumed?.result?.skipped_existing >= finishedBefore,
      `Resume after Stop skips the ${resumed?.result?.skipped_existing} saved files and completes the folder (${v2.last})`,
    );
    const carried = resumed?.progress?.skipped_files;
    check(carried >= finishedBefore && carried > 0, `the resumed progress counts the ${carried} files already there`);
    await shot(popup, "05b-resumed");

    // ---- 3. a server without Range support: one pass ---------------------------------------------
    await clickButton(popup, "Extract another");
    await popup.waitForSelector("input[type=url]");
    await popup.type("input[type=url]", `http://127.0.0.1:${NORANGE}/${zipCopy("small", "onepass.zip")}`);
    await popup.keyboard.press("Enter");
    await popup.waitForSelector(".tick.bad", { timeout: 30000 });
    const title = await text(popup, "h1");
    check(/only from the start/.test(title), `no-Range server explained: "${title}"`);
    await shot(popup, "06-no-range");
    await clickButton(popup, "Extract everything (one pass)");
    await popup.waitForSelector(".zero-line", { timeout: 180000 });
    const streamed = await text(popup, ".kv");
    check(/one pass/.test(streamed), `one pass finished (${streamed.replace(/\s+/g, " ").trim().slice(0, 60)}...)`);
    const v3 = verifyDownloads(path.join(downloads, "onepass"), "small");
    check(v3.ok, `the files read in one pass match the manifest (${v3.last})`);
    await shot(popup, "06b-one-pass-done");

    // ---- 4. catch a .zip download ---------------------------------------------------------------
    await popup.evaluate(async () => {
      const { settings = {} } = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...settings, catchDownloads: true } });
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${FAST}/`);
    await page.click('a[href="first.zip"]');
    let caught = null;
    for (let i = 0; i < 60 && !caught; i++) {
      await sleep(250);
      const { jobs = {} } = await jobsNow();
      caught = Object.values(jobs).find((j) => j.caught && j.url.endsWith("/first.zip") && j.phase === "ready") || null;
    }
    check(Boolean(caught), "a .zip download was caught and turned into an inspected job");
    await page.close();

    // ---- 4b. Parquet preview ---------------------------------------------------------------------
    await parquetPreview(browser, popup, jobsNow);

    // ---- 4c. the real runs above only moved jobs the ways the state diagram allows ----------------
    {
      const all = Object.values((await jobsNow()).jobs || {});
      const never = all.filter((j) => j.never).map((j) => `${j.name}: ${j.never}`);
      check(all.length > 0 && never.length === 0 && all.every((j) => j.trail?.length), `every kept job has its trail and none reached done except from extracting${never.length ? `: ${never.join(", ")}` : ""}`);
    }

    // ---- 5. views the real runs don't reach (stubbed) -------------------------------------------
    await stubbedViews(browser);
  } catch (e) {
    await dumpFailure();
    throw e;
  } finally {
    await browser.close().catch(() => {});
    for (const name of ["first.zip", "chosen.zip", "stopped.zip", "onepass.zip", "parquet.zip"]) fs.rmSync(path.join(DATA, name), { force: true });
  }
}


/**
 * The preview page on .parquet files in a zip: a big stored one (read in parts with Range
 * requests), a small deflated one (read whole), one with Brotli pages (columns only) and a file
 * named .parquet that isn't one.
 */
async function parquetPreview(browser, popup, jobsNow) {
  const big = writeParquet(COLUMNS, Array.from({ length: 8 }, (_, g) => rowsOf(g * 25000, 25000)), "snappy");
  const small = writeParquet(COLUMNS, [rowsOf(0, 120)], "gzip");
  fs.writeFileSync(
    path.join(DATA, "parquet.zip"),
    makeZip([
      { name: "data/big.parquet", data: big, method: 0 },
      { name: "data/small.parquet", data: small },
      { name: "data/brotli.parquet", data: writeParquet(COLUMNS, [rowsOf(0, 50)], "brotli"), method: 0 },
      { name: "data/fake.parquet", data: Buffer.from("not parquet at all\n".repeat(50)) },
    ]),
  );
  const { id } = await popup.evaluate((url) => chrome.runtime.sendMessage({ cmd: "inspect", url }), `http://127.0.0.1:${FAST}/parquet.zip`);
  let job = null;
  for (let i = 0; i < 120 && !["ready", "error"].includes(job?.phase); i++) {
    await sleep(250);
    job = (await jobsNow()).jobs?.[id];
  }
  check(job?.phase === "ready", `parquet.zip: index read (${job?.phase})`);
  const viewer = await browser.newPage();
  await viewer.setViewport({ width: 1100, height: 800 });
  const open = async (p) => {
    await viewer.goto(`chrome-extension://${EXT_ID}/viewer.html?job=${encodeURIComponent(id)}&path=${encodeURIComponent(p)}`);
    await viewer.waitForFunction(() => !document.querySelector("#view .spinner") && document.getElementById("stats").textContent !== "" || document.querySelector("#view .card"), { timeout: 30000 }).catch(() => {});
    return viewer.evaluate(() => ({
      text: document.getElementById("view").innerText.slice(0, 400),
      stats: document.getElementById("stats").textContent,
      heads: [...document.querySelectorAll("#view table.parquet th")].map((th) => th.textContent),
      rows: document.querySelectorAll("#view table.parquet tbody tr").length,
      last: [...(document.querySelector("#view table.parquet tbody tr:last-child")?.children || [])].map((td) => td.textContent),
      nulls: document.querySelectorAll("#view table.parquet td.null").length,
      cols: document.querySelectorAll("#view table.parquet-cols tbody tr").length,
    }));
  };
  const b = await open("data/big.parquet");
  const mb = parseFloat((/([\d.]+) MB downloaded/.exec(b.stats) || [])[1] || "99");
  check(b.rows === 200 && b.heads[0] === "idINT32" && b.heads[3] === "nameSTRING", `big.parquet: 200 rows, columns with types (${b.heads.slice(0, 3).join(" | ")})`);
  check(b.last[0] === "199" && b.last[1] === "9007199254741192" && b.last[3] === "name 199 é" && b.nulls === 40, `big.parquet: row 200 values and 40 notes shown as null (${b.last.join(" | ")})`);
  check(/200,000 rows · 6 columns · First 200 rows/.test(b.stats) && !/CRC-32/.test(b.stats) && mb < big.length / 1048576 / 4, `big.parquet: read in parts (${b.stats}; file ${(big.length / 1048576).toFixed(1)} MB)`);
  await shot(viewer, "parquet-big");
  const s = await open("data/small.parquet");
  check(s.rows === 120 && /All 120 rows · Whole file, CRC-32 checked/.test(s.stats), `small.parquet (deflated): read whole (${s.stats})`);
  const br = await open("data/brotli.parquet");
  check(/compressed with Brotli/.test(br.text) && br.cols === 6 && br.rows === 0, `brotli.parquet: columns listed, Brotli named (${br.text.split("\n")[0]})`);
  await shot(viewer, "parquet-brotli");
  const f = await open("data/fake.parquet");
  check(/isn't a Parquet file/.test(f.text), `fake.parquet: "${f.text.split("\n")[0]}"`);
  await viewer.close();
}

async function stubbedViews(browser) {
  const session = (job, engineInfo = ENGINE_INFO) => ({ jobs: { [job.id]: job }, current: job.id, engineInfo, hostError: null });

  // A site that wants the user's login, none sent: the card offers that one site.
  const login = failedJob("needs_login", { error: { http_status: 401 } });
  let p = await openStubbedPopup(browser, { session: session(login) });
  lastPopup = p;
  await p.waitForSelector(".hero h1");
  const h1 = await text(p, ".hero h1");
  check(
    /needs your login on files\.example\.com/.test(h1) && (await buttonLabels(p)).includes("Use my login on files.example.com"),
    `needs_login shows the login card: "${h1}"`,
  );
  await shot(p, "10-needs-login");
  // One click: the background remembers the site and runs the job again with the login.
  await clickButton(p, "Use my login on files.example.com");
  await p.waitForFunction(() => window.__sent.some((m) => m.cmd === "useLogin"), { timeout: 5000 }).catch(() => {});
  const sent = await p.evaluate(() => window.__sent.filter((m) => m.cmd !== "ping"));
  check(sent.some((m) => m.cmd === "useLogin" && m.id === login.id), `the login card asks the background to use the login there (${sent.map((m) => m.cmd).join(", ")})`);
  await p.close();
  // The site access card: refusing Chrome's prompt gives a calm note, and the background hears it.
  p = await openStubbedPopup(browser, { session: session(failedJob("site_access")) });
  await p.waitForSelector(".hero h1");
  await p.evaluate(() => (chrome.permissions.request = async () => false));
  await clickButton(p, "Allow files.example.com");
  await p.waitForFunction(() => /No problem/.test(document.body.innerText), { timeout: 5000 }).catch(() => {});
  const refused = await p.evaluate(() => ({ text: document.body.innerText, sent: window.__sent.map((m) => m.cmd) }));
  check(/No problem/.test(refused.text) && refused.sent.includes("awaitAccess") && refused.sent.includes("accessAnswer"), `refusing the site permission is calm and reported (${refused.sent.join(", ")})`);
  await p.close();

  // Every error code gets its own words and actions; unknown codes get the engine's message.
  const errorCases = [
    ["html_page", /web page, not the file/, ["Use my login on files.example.com", "Open link", "Download normally"]],
    ["link_expired", /link has expired/, ["Open the page"], { pageUrl: "https://files.example.com/downloads" }],
    ["not_found", /gone from the server/, ["Open link"], { error: { http_status: 404 } }],
    ["not_zip", /isn.t an archive LinkUnzip reads/, ["Download normally"]],
    ["server_error", /files\.example\.com had a problem/, ["Try again", "Download normally"], { error: { http_status: 503 } }],
    ["network", /Can.t reach files\.example\.com/, ["Try again"]],
    ["disk_full", /Not enough free space/, ["Extract here"], { failedWhile: "extract", error: { message: "needs 2.1 GB, 1.2 GB free on C:" } }],
    ["folder_not_writable", /Can.t write to this folder/, ["Extract here"], { failedWhile: "extract" }],
    ["unsupported_entries", /can.t read these files/, ["Download normally"]],
    ["internal", /hit a bug/, ["Report it", "Try again"]],
    ["no_range", /only from the start/, ["Extract everything (one pass)", "Download normally"]],
    ["no_range", /archive only from the start/, ["Download normally"], { name: "data.7z", url: "https://files.example.com/private/data.7z" }],
    ["no_range", /archive only from the start/, ["Download normally"], { name: "data.part1.rar", url: "https://files.example.com/private/data.part1.rar" }],
    ["inner_compressed", /can only be read in one pass/, ["Extract everything (one pass)"]],
    ["password_needed", /password-protected/, ["Extract"], { failedWhile: "extract", lastExtract: { include: [] } }],
    ["password_wrong", /doesn.t fit/, ["Extract"], { failedWhile: "extract", lastExtract: { include: [] } }],
    ["password_needed", /file list is password-protected/, ["Open"]],
    ["udf", /uses UDF/, ["Download normally"]],
    ["part_missing", /part of this archive is missing/, ["Open the page", "Try again"], { pageUrl: "https://files.example.com/downloads" }],
    ["some_future_code", /Couldn.t extract this/, ["Download normally"]],
  ];
  const wrong = [];
  for (const [code, title, wanted, extra] of errorCases) {
    const job = failedJob(code, extra);
    p = await openStubbedPopup(browser, { session: session(job) });
    lastPopup = p;
    await p.waitForSelector(".hero h1");
    const got = await text(p, ".hero h1");
    const labels = await buttonLabels(p);
    const primary = await text(p, "button.btn.primary");
    if (!title.test(got) || wanted.some((w) => !labels.includes(w)) || primary !== wanted[0] || !labels.includes("Copy details")) {
      wrong.push(`${code}: "${got}" [${labels.join(" | ")}]`);
    }
    if (["html_page", "disk_full", "internal"].includes(code)) await shot(p, `11-error-${code}`);
    if (code !== "internal") {
      await p.close();
      continue;
    }
    // Copy details: versions, code, host; never the link's path or query.
    await p.evaluate(() => {
      window.__copied = null;
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Copy details").click();
    });
    await p.waitForFunction(() => window.__copied, { timeout: 5000 });
    const copied = await p.evaluate(() => window.__copied);
    const feedback = await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "Copied"), { timeout: 3000 }).then(() => true, () => false);
    check(
      /LinkUnzip extension \d/.test(copied) && /Engine: browser/.test(copied) && /Browser: /.test(copied) && /OS: /.test(copied) &&
        /Error: internal/.test(copied) && /Host: files\.example\.com/.test(copied) && !/secret|private/.test(copied) && feedback,
      `Copy details has the versions, code and host, no path or query, and says "Copied" (${copied.replaceAll("\n", " / ")})`,
    );
    // Report it: linkunzip.app/report with the report after "#", never the link's path or query.
    await p.evaluate(() => (chrome.tabs.create = async (o) => (window.__opened = o.url)));
    await clickButton(p, "Report it");
    await p.waitForFunction(() => window.__opened, { timeout: 5000 });
    const opened = await p.evaluate(() => window.__opened);
    const sent = JSON.parse(decodeURIComponent(opened.split("#")[1] || "null"));
    check(
      opened.startsWith("https://linkunzip.app/report#") && sent?.code === "internal" && sent.site === "files.example.com" && /\d/.test(sent.v) && / on /.test(sent.browser) && !/secret|private|data\.zip/.test(opened),
      `Report it opens linkunzip.app/report with the report after "#" and no link or name (${decodeURIComponent(opened).slice(0, 200)})`,
    );
    // Built from a real-looking bug: our own file:line places, sizes as powers of ten, quotes and
    // links taken out of the error text.
    const report = await p.evaluate(async () => {
      const { reportData } = await import(chrome.runtime.getURL("popup-errors.js"));
      const id = "abcdefghijklmnopabcdefghijklmnop";
      const job = {
        url: "https://files.example.com/private/holiday.zip?token=secret",
        failedWhile: "extract",
        report: { format: "zip", archive_size: 5_300_000_000, files: 4321, encrypted: 2, parts: 1, mode: "range" },
        progress: { downloaded: 47, total_compressed: 100 },
        trail: [["inspecting", 0], ["ready", 2], ["extracting", 9], ["error", 41]],
        target: { key: "downloads" },
        lastExtract: { connections: 4 },
      };
      const e = {
        code: "internal",
        message: 'TypeError: no "holiday/IMG_0001.jpg" at https://files.example.com/x?token=secret',
        detail: `TypeError: x\n    at f (chrome-extension://${id}/engine/zip.js:120:15)\n    at chrome-extension://${id}/background.js:1004:7`,
      };
      return reportData(job, e, { version: "1.5.0", browser: "Chrome 143 on Windows 11" });
    });
    const reportText = JSON.stringify(report);
    check(
      !/secret|private|holiday|IMG_0001|5300000000|4321/.test(reportText) && report.size === 9 && report.files === 3 && report.progress === 40 &&
        report.at.join() === "engine/zip.js:120,background.js:1004" && report.encrypted && report.saveTo === "downloads" && report.moves.length === 4,
      `a bug report holds our code places and rough sizes, never the link, a file name or an exact size (${reportText.slice(0, 300)})`,
    );
    await p.close();
  }
  check(wrong.length === 0, `each error code has its own view and actions${wrong.length ? `: ${wrong.join("; ")}` : ` (${errorCases.length} codes)`}`);

  // A .tar.gz: Extract everything reads it once (stream, format tar.gz, one connection); Show
  // the file list first asks for a scan; a pattern is needed before Extract matches.
  const tarGz = (extra = {}) =>
    failedJob("one_pass", { name: "data.tar.gz", url: "https://files.example.com/data.tar.gz", target: { key: "downloads", sub: "data" }, output: "Downloads > data", error: { info: { format: "tar.gz", size: 2 * 1024 ** 3, name: "data.tar" } }, ...extra });
  p = await openStubbedPopup(browser, { session: session(tarGz()) });
  await p.waitForSelector(".way-row");
  const ways = await p.$$eval(".way-row b", (bs) => bs.map((b) => b.textContent));
  await clickButton(p, "Extract");
  await p.waitForFunction(() => window.__sent.some((m) => m.cmd === "extract"), { timeout: 5000 }).catch(() => {});
  const all = await p.evaluate(() => window.__sent.find((m) => m.cmd === "extract"));
  await p.close();
  p = await openStubbedPopup(browser, { session: session(tarGz()) });
  await p.waitForSelector(".way-row");
  await p.click('input[value="pattern"]');
  await clickButton(p, "Extract");
  const needsPattern = await p.evaluate(() => !window.__sent.some((m) => m.cmd === "extract") && /Type a pattern first/.test(document.body.innerText));
  await p.click('input[value="list"]');
  await clickButton(p, "Show the list");
  await p.waitForFunction(() => window.__sent.some((m) => m.cmd === "scan"), { timeout: 5000 }).catch(() => {});
  const scanned = await p.evaluate(() => window.__sent.some((m) => m.cmd === "scan"));
  await p.close();
  check(
    ways.length === 3 && all?.stream === true && all?.format === "tar.gz" && all?.connections === 1 && all?.include?.length === 0 && needsPattern && scanned,
    `a .tar.gz offers three ways (${ways.join(" / ")}); Extract sends one pass (${JSON.stringify({ stream: all?.stream, format: all?.format, connections: all?.connections })}), a pattern is asked for, Show the list asks for a scan`,
  );

  // A URL in the engine's detail text is cut down to its host.
  const leaky = failedJob("network", { error: { detail: "error sending request for url (https://files.example.com/private/data.zip?token=secret): timed out" } });
  p = await openStubbedPopup(browser, { session: session(leaky) });
  await p.waitForSelector(".hero h1");
  await clickButton(p, "Copy details");
  await p.waitForFunction(() => window.__copied, { timeout: 5000 });
  const leakyText = await p.evaluate(() => window.__copied);
  check(!/secret|private/.test(leakyText) && /files\.example\.com\/.../.test(leakyText), `links in the detail text keep only their host (${leakyText.split("\n").pop()})`);
  await p.close();

  // The password card: Extract sends the last extraction again with what was typed, and never
  // stores it with the job or the drafts.
  const locked = failedJob("password_wrong", { failedWhile: "extract", target: { key: "downloads", sub: "data" }, output: "Downloads > data", lastExtract: { id: "j-password_wrong", include: [], connections: 4 } });
  p = await openStubbedPopup(browser, { session: session(locked) });
  await p.waitForSelector(".password-row input");
  await p.type(".password-row input", "s3cret pw");
  await p.keyboard.press("Enter");
  await p.waitForFunction(() => window.__sent.some((m) => m.cmd === "extract"), { timeout: 5000 }).catch(() => {});
  const withPw = await p.evaluate(() => window.__sent.find((m) => m.cmd === "extract"));
  await shot(p, "12-error-password");
  await p.close();
  check(withPw?.password === "s3cret pw" && withPw.id === "j-password_wrong", "password card: Enter extracts again with the typed password");

  // A ready zip with protected files asks for the password next to Start; a zip inside a zip
  // shows where it came from and the way back.
  const lockedReady = { ...readyJob({ encrypted: 24, encryption: ["aes"] }), target: { key: "downloads", sub: "big" }, output: "Downloads > big" };
  p = await openStubbedPopup(browser, { session: session(lockedReady) });
  await p.waitForSelector(".password-row");
  const ask = await text(p, ".password-row label");
  await p.type(".password-row input", "pw-typed");
  await p.click("#extract-btn");
  await p.waitForFunction(() => window.__sent.some((m) => m.cmd === "extract"), { timeout: 5000 }).catch(() => {});
  const sentReady = await p.evaluate(() => window.__sent.find((m) => m.cmd === "extract"));
  const drafts = await p.evaluate(() => chrome.storage.session.get("drafts").then((d) => JSON.stringify(d)));
  await shot(p, "12b-ready-password");
  await p.close();
  check(/password-protected/.test(ask) && sentReady?.password === "pw-typed" && !drafts.includes("pw-typed"), `ready: "${ask}", Start sends the password, the drafts don't keep it`);
  const inner = { ...readyJob(), id: "j-inner", name: "shard-001.zip", outerName: "dataset.zip", parentId: "j-outer", inner: ["shards/shard-001.zip"] };
  p = await openStubbedPopup(browser, { session: { ...session(inner), jobs: { "j-inner": inner, "j-outer": { ...readyJob(), id: "j-outer", name: "dataset.zip" } } } });
  await p.waitForSelector("#job-line .name");
  const line = await text(p, "#job-line .name");
  await p.click('#job-line button[aria-label^="Back"]');
  const back = await p.evaluate(() => window.__sent.find((m) => m.cmd === "back"));
  const noFallback = !(await buttonLabels(p)).includes("Download Normal ZIP (Fallback)");
  await shot(p, "12c-inner-zip");
  await p.close();
  check(/dataset\.zip › shard-001\.zip/.test(line) && back?.id === "j-inner" && noFallback, `a zip inside a zip: "${line}", Back goes to the outer one, no normal download of it`);

  await chooseFiles(browser, session);
  await noneInOnlyFolder(browser, session);
  await searchChips(browser, session);
  await browserWording(browser, session);

  // Resume: a stopped job, and a failed extraction (instead of "Try again").
  const lastExtract = { output: "C:\\Users\\me\\Downloads\\LinkUnzip\\big", include: [], connections: 4, stream: false };
  const stopped = {
    ...readyJob(),
    id: "j-stopped",
    phase: "cancelled",
    result: { type: "cancelled", output: lastExtract.output, files_done: 7, extracted_bytes: 123456 },
    lastExtract: { id: "j-stopped", ...lastExtract },
    // Into Downloads: Resume starts right in the toolbar popup (a folder hands over to the window).
    target: { key: "downloads", sub: "big" },
    output: "Downloads > big",
  };
  p = await openStubbedPopup(browser, { session: session(stopped) });
  await p.waitForSelector(".hero h1");
  const stoppedPrimary = await text(p, "button.btn.primary");
  await clickButton(p, "Resume");
  await p.waitForFunction(() => window.__sent.some((m) => m.cmd === "extract"), { timeout: 5000 }).catch(() => {});
  const resumeSent = await p.evaluate(() => window.__sent.find((m) => m.cmd === "extract" && m.resume));
  await shot(p, "16-stopped-resume");
  await p.close();
  const broken = failedJob("network", { failedWhile: "extract", lastExtract: { id: "j-network", ...lastExtract } });
  p = await openStubbedPopup(browser, { session: session(broken) });
  await p.waitForSelector(".hero h1");
  const brokenLabels = await buttonLabels(p);
  const brokenPrimary = await text(p, "button.btn.primary");
  await p.close();
  check(
    stoppedPrimary === "Resume" && resumeSent?.id === "j-stopped" && brokenPrimary === "Resume" && !brokenLabels.includes("Try again"),
    `Resume on a stopped job and on a failed extraction (${brokenLabels.join(" | ")})`,
  );

  // The done view: verified files, files skipped because they were already there, the index.
  const MB = 1024 ** 2;
  const finished = {
    ...readyJob(),
    id: "j-done",
    phase: "done",
    result: {
      type: "done", output: lastExtract.output, files: 24, dirs: 3, extracted_bytes: 1229 * MB, downloaded_bytes: 712 * MB,
      archive_size: 910 * MB, normal_needs: 2139 * MB, elapsed_ms: 42000, retries: 0, requests: 31, zip_bytes_on_disk: 0,
      renamed: 0, stream: false, verified_files: 24, skipped_existing: 3, skipped_bytes: 120 * MB, index_bytes: 12.5 * MB,
    },
  };
  p = await openStubbedPopup(browser, { session: session(finished) });
  await p.waitForSelector(".zero-line");
  const doneText = await p.evaluate(() => document.getElementById("view").innerText);
  check(
    /✓ All 24 files verified/.test(doneText) && /Skipped 3 files already in the folder/.test(doneText) && /of which the zip's index\s+12\.5 MB/.test(doneText),
    "the done view says all files were verified, which were skipped, and how much was the index",
  );
  await shot(p, "17-done-verified");
  const noRate = !(await p.$(".rate"));
  // The counting rule: only fully verified jobs count, the third one asks, and only once.
  const rule = await p.evaluate(async () => {
    const { rateCheck } = await import(chrome.runtime.getURL("config.js"));
    const ok = { files: 5, verified_files: 5 };
    const asks = [];
    let rate;
    // A resumed run: 5 extracted plus 3 already in the folder, all verified, so it counts.
    const resumed = { files: 5, verified_files: 8 };
    for (const r of [ok, { files: 5, verified_files: 4 }, resumed, { files: 0, verified_files: 3 }, ok, ok, ok]) {
      const next = rateCheck(rate, r);
      asks.push(next.ask);
      rate = next.rate;
    }
    return { asks: asks.join(","), rate };
  });
  await p.close();
  check(
    noRate && rule.asks === "false,false,false,false,true,false,false" && rule.rate.good === 5 && rule.rate.asked,
    `the rating line: counts only fully verified jobs, asks on the third, never again (${rule.asks})`,
  );

  // The rating line itself: "No thanks" and "Rate it" both remove it and tell the background.
  const answers = {};
  for (const label of ["No thanks", "Rate it"]) {
    p = await openStubbedPopup(browser, { session: session({ ...finished, askRate: true }) });
    await p.waitForSelector(".rate");
    if (label === "No thanks") await shot(p, "17b-done-rate");
    await clickButton(p, label);
    answers[label] = {
      sent: await p.evaluate(() => window.__sent.find((m) => m.cmd === "rate")),
      gone: !(await p.$(".rate")),
    };
    await p.close();
  }
  // In real use the Done view is already on screen when the background decides to ask.
  p = await openStubbedPopup(browser, { session: session(finished) });
  await p.waitForSelector(".zero-line");
  await p.evaluate((job) => window.__emit({ jobs: { newValue: { [job.id]: job } } }), { ...finished, askRate: true });
  const lateRate = await p.waitForSelector(".rate", { timeout: 2000 }).then(() => true, () => false);
  await p.close();
  check(lateRate, "the rating line appears on a Done view that is already open");
  check(
    answers["No thanks"].gone && answers["No thanks"].sent?.open === false && answers["No thanks"].sent?.id === "j-done" &&
      answers["Rate it"].gone && answers["Rate it"].sent?.open === true,
    "the rating line goes away on either answer; only Rate it opens the store",
  );

  // Files with another password, and a zip whose index lists files differently (one pass).
  const notes = { ...finished, id: "j-notes", result: { ...finished.result, other_password: 2, other_password_sample: ["a/x.txt", "b/y.txt"], listing_differs: 1, listing_differs_sample: ["readme.txt"], stream: true, requests: 1 } };
  p = await openStubbedPopup(browser, { session: session(notes) });
  await p.waitForSelector(".zero-line");
  const notesText = await p.evaluate(() => document.getElementById("view").innerText);
  await shot(p, "17c-done-notes");
  await p.close();
  check(/2 files in this zip have another password/.test(notesText) && /x\.txt, y\.txt/.test(notesText) && /lists 1 file differently/.test(notesText) && /in one pass/.test(notesText), "the done view lists files with another password and files the index lists differently");

  await themeSwitch(browser, session);
  await themes(browser, session);
}

/** Light / dark: the header button picks the other one, Settings can go back to following Windows. */
async function themeSwitch(browser, session) {
  const p = await openStubbedPopup(browser, { session: { jobs: {}, current: null, engineInfo: ENGINE_INFO, hostError: null }, scheme: "light" });
  await p.waitForSelector("#view > *");
  const state = () =>
    p.evaluate(async () => ({
      attr: document.documentElement.dataset.theme || "system",
      kept: localStorage.getItem("linkunzip-theme"),
      saved: (await chrome.storage.local.get("settings")).settings?.theme,
      bg: getComputedStyle(document.body).backgroundColor,
      icon: document.querySelector("#theme-btn svg:not([hidden])")?.getAttribute("class"),
    }));
  const before = await state();
  await p.click("#theme-btn");
  const dark = await state();
  await p.click("#settings-btn");
  await p.evaluate(() => document.querySelector('#set-theme input[value="system"]').click());
  const system = await state();
  await p.close();
  check(
    before.attr === "system" && dark.attr === "dark" && dark.kept === "dark" && dark.saved === "dark" && dark.bg !== before.bg &&
      before.icon === "moon" && dark.icon === "sun" &&
      system.attr === "system" && system.kept === null && system.saved === "system" && system.bg === before.bg,
    `the theme button switches to dark and remembers it; Match system goes back (${before.bg} -> ${dark.bg} -> ${system.bg})`,
  );
}

const flText = (page, sel) => page.$eval(sel, (el) => el.textContent).catch(() => "");

const rowState = (page, name) => page.evaluate(`${ROW(name)}.getAttribute("aria-checked")`);
const kidCount = (page, name) => page.evaluate(`${ROW(name)}.querySelectorAll(":scope > .fl-kids > .fl-node").length`);

const waitTotals = (page, prefix) => waitFor(page, (p) => (document.querySelector(".fl-totals")?.textContent || "").startsWith(p), prefix);

/** Choose files: open folders in place, tick, the selection the engine gets, keyboard, paging, search. */
async function chooseFiles(browser, session) {
  const sizes = ARCHIVE.map(([, a, b]) => (b === undefined ? a : a * b));
  const extracted = sizes.reduce((x, y) => x + y, 0);
  // Into Downloads (the default), so Extract starts right in the toolbar popup.
  const job = { ...readyJob({ files: 118296, dirs: 5, extracted, compressed: Math.round(extracted * 0.9) }), target: { key: "downloads", sub: "big" }, output: "Downloads > big" };
  const p = await openStubbedPopup(browser, { session: session(job), archive: ARCHIVE });
  lastPopup = p;
  await p.waitForSelector(".fl-row");
  const root = await rowNames(p);
  const summary = await flText(p, ".fl-sum");
  check(
    summary === "All files" && root.join(" ") === "docs/ labels/ train/ LICENSE README.md",
    `the file list shows "All files" ticked, folders first (${root.join(" ")})`,
  );

  // Untick two folders, then keep one file of one of them: the totals follow each step.
  await clickRow(p, "train/");
  await waitTotals(p, "9 files");
  await clickRow(p, "docs/");
  await waitTotals(p, "5 files");
  await openFolderRow(p, "docs/");
  await clickRow(p, "readme.txt");
  await waitTotals(p, "6 files");
  check(true, `unticking folders and ticking one file inside one of them: ${await flText(p, ".fl-totals")}`);

  // Keyboard: Space ticks, Enter opens a folder, Right goes in, Backspace goes up, Left closes, arrows move.
  await p.evaluate(`${ROW("api/")}.focus()`);
  await p.keyboard.press("Space");
  await waitTotals(p, "8 files");
  await p.keyboard.press("Enter");
  await waitFor(p, `${ROW("index.html")} != null`);
  const apiRows = await p.evaluate(`[...${ROW("api/")}.querySelectorAll(".fl-kids .fl-node")].map((e) => e.querySelector(".fl-name").textContent)`);
  const apiTicked = await p.evaluate(`[...${ROW("api/")}.querySelectorAll(".fl-kids .fl-node")].every((e) => e.getAttribute("aria-checked") === "true")`);
  await p.keyboard.press("ArrowRight");
  const inside = await p.evaluate(() => document.activeElement.getAttribute("aria-label"));
  await p.keyboard.press("Backspace");
  await p.keyboard.press("ArrowLeft");
  await p.keyboard.press("ArrowDown");
  const focused = await p.evaluate(() => document.activeElement.getAttribute("aria-label"));
  check(
    apiRows.join(" ") === "index.html style.css" && apiTicked && /^index\.html/.test(inside || "") && /^guide\.pdf/.test(focused || ""),
    `keyboard: Space ticks, Enter opens, Right goes in, Backspace goes up, Left closes, arrows move (focus on "${focused}")`,
  );

  // docs/ is partly ticked.
  check((await rowState(p, "docs/")) === "mixed", "a partly ticked folder shows a mixed tick");
  await shot(p, "13-choose-files");

  // A folder with 118,287 files: a page at a time.
  const t0 = Date.now();
  await openFolderRow(p, "train/");
  const firstPage = await kidCount(p, "train/");
  const openMs = Date.now() - t0;
  // One photo ticked inside the unticked folder stays ticked (the engine takes the ticks as they are).
  await clickRow(p, "img000000.jpg");
  await waitTotals(p, "9 files");
  const stillTicked = (await rowState(p, "img000000.jpg")) === "true";
  const hint = await p.$eval(".fl .notice", (n) => !n.hidden);
  for (let i = 0; i < 4; i++) {
    const before = await kidCount(p, "train/");
    await clickButton(p, "Show more");
    await waitFor(p, `${ROW("train/")}.querySelectorAll(":scope > .fl-kids > .fl-node").length > ${before}`);
  }
  const shown = await kidCount(p, "train/");
  await shot(p, "14-choose-big-folder");
  check(
    firstPage === 500 && shown === 2500 && stillTicked && !hint,
    `big folder: 500 rows (${openMs} ms), ${shown} after 4× Show more; a file ticked inside the unticked 118k folder stays ticked`,
  );

  // Search covers the whole zip.
  await p.type("input[type=search]", "readme");
  await waitFor(p, () => /match/.test(document.querySelector(".fl-count").textContent));
  const hits = await rowNames(p);
  const hitCount = await flText(p, ".fl-count");
  check(hits.join(" ") === "readme.txt README.md" && hitCount === "2 matches", `search finds ${hits.join(", ")} (${hitCount})`);
  await shot(p, "15-choose-search");

  // Extract sends the ticks as they are.
  await p.evaluate(() => (window.close = () => {})); // the toolbar popup closes itself once it started
  await p.click("#extract-btn"); // its label says how many: "Start Filtered Extraction (9 files, 162.1 KB)"
  const ex = await p.evaluate(() => window.__sent.find((m) => m.cmd === "extract"));
  const sent = Object.entries(ex?.select?.marks || {}).sort().map(([k, v]) => `${k}=${v}`).join(" ");
  check(
    sent === "docs/=false docs/api/=true docs/readme.txt=true train/=false train/img000000.jpg=true",
    `Extract sends the ticks: ${sent}`,
  );

  // Clearing the search brings the tree back as it was; Select none / all for the whole zip.
  await p.$eval("input[type=search]", (el) => {
    el.value = "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await waitFor(p, `${ROW("img000000.jpg")} != null`);
  await fromMore(p, "Select none");
  await waitTotals(p, "No files");
  const noneDisabled = await p.evaluate(() => document.getElementById("extract-btn").disabled);
  await fromMore(p, "Select all");
  await waitTotals(p, "118,296 files");
  const allSummary = await flText(p, ".fl-sum");
  check(noneDisabled && allSummary === "All files", `the tree is back after the search; Select none disables Extract; Select all is back to "${allSummary}"`);
  await p.close();
}

/**
 * Select none with the zip's only folder open (COCO's train2017/): no files are left, so Extract
 * is greyed out, and a photo ticked next stays ticked.
 */
async function noneInOnlyFolder(browser, session) {
  const spec = [["train2017/", 6000, 160000]];
  const extracted = 6000 * 160000;
  const job = readyJob({ files: 6000, dirs: 1, extracted, compressed: Math.round(extracted * 0.9) });
  const p = await openStubbedPopup(browser, { session: session(job), archive: spec });
  lastPopup = p;
  await p.waitForSelector(".fl-row");
  await openFolderRow(p, "train2017/");
  await fromMore(p, "Select none");
  await waitTotals(p, "No files ticked.");
  const button = () => p.$eval("#extract-btn", (b) => ({ disabled: b.disabled, label: b.textContent }));
  const none = await button();
  const summary = await flText(p, ".fl-sum");
  check(
    summary === "No files" && none.disabled && !/0 files/.test(none.label),
    `Select none with the zip's only folder open: "${summary}", Extract greyed out ("${none.label}")`,
  );
  await clickRow(p, "img000000.jpg");
  await waitTotals(p, "1 file,");
  const one = await button();
  const kept = (await rowState(p, "img000000.jpg")) === "true";
  const hint = await p.$eval(".fl .notice", (n) => !n.hidden);
  check(kept && !hint && !one.disabled && /\(1 file,/.test(one.label), `then one photo ticked inside it stays ticked ("${one.label}")`);
  await p.close();
}

/** The type filter (All, Media, Docs) searches by type; Select all N then ticks every match, not just the page. */
async function searchChips(browser, session) {
  const spec = [["photos/", 300, 1000], ["notes/a.txt", 10], ["notes/b.txt", 10], ["readme.md", 5]];
  const job = readyJob({ files: 303, dirs: 2, extracted: 300025, compressed: 270000, extensions: [{ ext: "jpg", files: 300 }, { ext: "txt", files: 2 }, { ext: "md", files: 1 }] });
  const p = await openStubbedPopup(browser, { session: session(job), archive: spec });
  lastPopup = p;
  await p.waitForSelector(".fl-kinds");
  const kinds = await p.$$eval(".fl-kinds button", (b) => b.map((x) => x.textContent));
  await fromMore(p, "Select none");
  await waitTotals(p, "No files");
  await clickButton(p, "Media");
  await waitFor(p, () => /300 matches/.test(document.querySelector(".fl-count").textContent));
  const pressed = await p.$eval('.fl-kinds [data-kind="media"]', (b) => b.getAttribute("aria-checked"));
  await clickButton(p, "Select all 300");
  await waitTotals(p, "300 files");
  const ticked = await p.$$eval(".fl-node", (rows) => rows.every((r) => r.getAttribute("aria-checked") === "true"));
  check(
    kinds.join(" ") === "All Media Docs" && pressed === "true" && ticked,
    `type filter (${kinds.join(" ")}): Media finds 300, Select all 300 ticks every one of them (not only the 200 on the page)`,
  );
  await clickButton(p, "Docs");
  await waitFor(p, () => /3 matches/.test(document.querySelector(".fl-count").textContent));
  await clickButton(p, "All");
  await waitFor(p, () => document.querySelector(".fl-nav").hidden);
  check((await rowNames(p)).join(" ") === "notes/ photos/ readme.md", "Docs finds the 3 documents; All brings the tree back");
  await p.close();
}

/** Texts name the browser they run in: Chrome, or Edge with its own settings page and wording. */
async function browserWording(browser, session) {
  const EDGE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
  const seen = {};
  for (const [name, ua] of [["chrome", null], ["edge", EDGE_UA]]) {
    const p = await openStubbedPopup(browser, { session: session(failedJob("ask_where")), ua });
    lastPopup = p;
    await p.waitForSelector(".hero h1");
    await p.evaluate(() => (chrome.tabs.create = async (o) => (window.__opened = o.url)));
    const labels = await buttonLabels(p);
    const settings = labels.find((l) => /download settings/.test(l));
    if (settings) await clickButton(p, settings);
    seen[name] = { h1: await text(p, ".hero h1"), body: await p.evaluate(() => document.body.innerText), settings, opened: await p.evaluate(() => window.__opened) };
    await p.close();
  }
  const { chrome: c, edge: e } = seen;
  check(
    /^Chrome asks/.test(c.h1) && /"Ask where to save each file before downloading" in Chrome's/.test(c.body) && c.opened === "chrome://settings/downloads",
    `in Chrome: "${c.h1}", the setting by its Chrome name, ${c.opened}`,
  );
  check(
    /^Edge asks/.test(e.h1) && /In Edge's download settings/.test(e.body) && !/Chrome/.test(e.body) && e.settings === "Open Edge's download settings" && e.opened === "edge://settings/downloads",
    `in Edge: "${e.h1}", "${e.settings}" opens ${e.opened}, and the card never says Chrome`,
  );
}

/**
 * WCAG AA for every visible piece of text on the page: its colour against the backgrounds behind
 * it (composited, so translucent tints count). Large text (24px, or 18.66px bold) needs 3:1, the
 * rest 4.5:1. Decorative (aria-hidden), disabled and screen-reader-only text is skipped.
 */
const contrastProblems = (page) =>
  page.evaluate(() => {
    const parse = (c) => {
      const m = /rgba?\(([^)]+)\)/.exec(c || "");
      if (!m) return null;
      const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r, g, b, a };
    };
    const over = (top, under) => ({
      r: top.r * top.a + under.r * (1 - top.a),
      g: top.g * top.a + under.g * (1 - top.a),
      b: top.b * top.a + under.b * (1 - top.a),
      a: 1,
    });
    const lum = ({ r, g, b }) => {
      const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const backdrop = (el) => {
      const chain = [];
      for (let e = el; e; e = e.parentElement) chain.unshift(e);
      let c = { r: 255, g: 255, b: 255, a: 1 };
      for (const e of chain) {
        const bg = parse(getComputedStyle(e).backgroundColor);
        if (bg && bg.a > 0) c = over(bg, c);
      }
      return c;
    };
    const problems = [];
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const el = node.parentElement;
      if (!node.textContent.trim() || seen.has(el)) continue;
      seen.add(el);
      if (!el.getClientRects().length || el.closest("[hidden], .sr-only, [aria-hidden='true'], :disabled")) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden") continue;
      const bg = backdrop(el);
      const fg = over(parse(cs.color), bg);
      const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
      const ratio = (hi + 0.05) / (lo + 0.05);
      const size = parseFloat(cs.fontSize);
      const need = size >= 24 || (parseInt(cs.fontWeight, 10) >= 700 && size >= 18.66) ? 3 : 4.5;
      if (ratio < need) problems.push(`"${node.textContent.trim().slice(0, 24)}" ${ratio.toFixed(2)}:1`);
    }
    return problems;
  });

const overflowX = (page) =>
  page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth);

/** Every view in light and dark at the popup's 400 px: no sideways scrolling, text contrast AA. */
async function themes(browser, session) {
  const dir = path.join(SHOTS, "themes");
  fs.mkdirSync(dir, { recursive: true });
  const GB = 1024 ** 3;
  const longName = `${"really-long-archive-name-without-any-spaces-".repeat(3)}v2.zip`;
  const progress = {
    type: "progress", downloaded: 0.31 * GB, total_compressed: 0.88 * GB, extracted: 0.42 * GB, total_extracted: 1.2 * GB,
    files_done: 9, total_files: 24, rate: 48 * 1024 ** 2, eta_secs: 12, active: ["logs/app/server-0012.log"], active_count: 3,
    retries: 0, requests: 14, zip_on_disk: 0, free: 40 * GB, elapsed_ms: 6400,
  };
  const ready = readyJob({ files: 118296, dirs: 5 });
  const views = [
    ["pick", { jobs: {}, current: null, engineInfo: ENGINE_INFO, hostError: null }],
    ["settings", { jobs: {}, current: null, engineInfo: ENGINE_INFO, hostError: null }, (p) => p.click("#settings-btn")],
    ["inspecting", session({ ...readyJob(), phase: "inspecting", report: null })],
    ["ready", { ...session(ready), drafts: { [ready.id]: { listOpen: true } } }, (p) => p.waitForSelector(".fl-row")],
    ["ready-long-name", session({ ...readyJob({ unsupported: 2, unsupported_sample: [{ name: longName, reason: "encrypted" }] }), name: longName, output: `D:\\${longName}\\${longName}` })],
    ["ready-pattern", { ...session(ready), drafts: { [ready.id]: { include: "*.dll" } } }, (p) => p.waitForSelector(".fl-row")],
    ["extracting", session({ ...readyJob(), phase: "extracting", progress })],
    // Resumed: 12 files were already there, so the bar starts past them, not at 0 %.
    ["extracting-resumed", session({ ...readyJob(), phase: "extracting", progress: { ...progress, downloaded: 0.2 * GB, total_compressed: 0.48 * GB, files_done: 3, total_files: 12, skipped_files: 12, skipped_compressed: 0.4 * GB, skipped_extracted: 0.55 * GB } })],
    ["done", session({ ...readyJob(), phase: "done", lastExtract: {}, result: { type: "done", output: "C:\\Users\\me\\Downloads\\LinkUnzip\\big", files: 24, dirs: 3, extracted_bytes: 1.2 * GB, downloaded_bytes: 0.7 * GB, archive_size: 0.9 * GB, normal_needs: 2.1 * GB, elapsed_ms: 42000, retries: 1, requests: 31, zip_bytes_on_disk: 0, renamed: 2, stream: false, verified_files: 24, skipped_existing: 3, skipped_bytes: 0.1 * GB, index_bytes: 12.5 * 1024 ** 2 } })],
    ["done-rate", session({ ...readyJob(), phase: "done", askRate: true, lastExtract: {}, result: { type: "done", output: "C:\\Users\\me\\Downloads\\LinkUnzip\\big", files: 24, dirs: 3, extracted_bytes: 1.2 * GB, downloaded_bytes: 0.7 * GB, archive_size: 0.9 * GB, normal_needs: 2.1 * GB, elapsed_ms: 42000, retries: 0, requests: 31, zip_bytes_on_disk: 0, renamed: 0, stream: false, verified_files: 24, skipped_existing: 0, skipped_bytes: 0, index_bytes: 1024 ** 2 } })],
    ["stopped", session({ ...readyJob(), phase: "cancelled", lastExtract: {}, result: { output: "C:\\x", files_done: 7 } })],
    ["error-login", session(failedJob("needs_login"))],
    ["error-no-range", session(failedJob("no_range"))],
    ["error-no-range-7z", session(failedJob("no_range", { name: "data.7z", url: "https://files.example.com/private/data.7z" }))],
    ["error-disk-full", session(failedJob("disk_full", { failedWhile: "extract", lastExtract: {}, error: { message: "LinkUnzip needs 2.1 GB on C: but only 1.2 GB is free." } }))],
    ["error-password", session(failedJob("password_needed", { failedWhile: "extract", lastExtract: {} }))],
    ["ready-password", session({ ...readyJob({ encrypted: 24, encryption: ["zipcrypto"] }), target: { key: "downloads", sub: "big" }, output: "Downloads > big" })],
    // 1.5: a .tar.gz's three ways, a .gz, solid blocks, one zip out, the Done screen's checks.
    ["one-pass-tar-gz", session(failedJob("one_pass", { name: "dataset-2026.tar.gz", url: "https://files.example.com/dataset-2026.tar.gz", error: { info: { format: "tar.gz", size: 2.1 * GB, name: "dataset-2026.tar" } } })), (p) => p.click('input[value="pattern"]')],
    ["one-pass-gz", session(failedJob("one_pass", { name: "train.csv.gz", url: "https://files.example.com/train.csv.gz", error: { info: { format: "gz", size: 310 * 1024 ** 2, name: "train.csv" } } }))],
    ["ready-blocks", { ...session({ ...readyJob({ format: "7z", blocks: [{ packed: 3.2 * GB, need: 1.1 * GB, files: 2, picked: 0.2 * GB }, { packed: 0.62 * GB, need: 0.58 * GB, files: 1, picked: 0.1 * GB }] }), name: "backup.7z" }), drafts: { "j-ready": { costOpen: true, asZip: true } } }],
    ["done-checks", session({ ...readyJob({ format: "tar" }), phase: "done", lastExtract: {}, result: { type: "done", output: "C:\\Users\\me\\Downloads\\LinkUnzip\\big", files: 412, dirs: 3, extracted_bytes: 1.3 * GB, downloaded_bytes: 1.4 * GB, archive_size: 9.8 * GB, normal_needs: 11.1 * GB, elapsed_ms: 42000, retries: 0, requests: 31, zip_bytes_on_disk: 0, renamed: 3, renamed_sample: [["a:b.txt", "a_b.txt"]], stream: false, verified_files: 412, skipped_existing: 0, skipped_bytes: 0, index_bytes: 1024 ** 2, crc_checked: 0, size_checked: 412, programs: 5, program_types: ["exe", "bat"], left_out: 3, left_out_sample: ["bin/latest (a symbolic link)", "dev/null (a device file)"], output_zip_bytes: 1.25 * GB } })],
    ["settings-catch", { jobs: {}, current: null, engineInfo: ENGINE_INFO, hostError: null }, async (p) => {
      await p.click("#settings-btn");
      await p.click("#set-catch");
    }],
  ];
  const bad = [];
  let count = 0;
  // The checker itself: it must catch grey on grey.
  const probe = await openStubbedPopup(browser, { session: views[0][1] });
  await probe.waitForSelector("#view > *");
  await probe.evaluate(() => {
    const p = document.createElement("p");
    p.style.cssText = "color:#777;background:#999";
    p.textContent = "planted low contrast";
    document.getElementById("view").append(p);
  });
  const caught = (await contrastProblems(probe)).some((x) => x.includes("planted low contrast"));
  await probe.close();
  check(caught, "the contrast check catches a planted 1.3:1 line");
  for (const scheme of ["dark", "light"]) {
    for (const [name, state, prepare] of views) {
      const p = await openStubbedPopup(browser, { session: state, archive: name.startsWith("ready") ? ARCHIVE : null, scheme });
      lastPopup = p;
      await p.waitForSelector("#view > *");
      if (prepare) await prepare(p);
      await sleep(150);
      const wide = await overflowX(p);
      const low = await contrastProblems(p);
      if (wide > 0) bad.push(`${name}/${scheme}: ${wide}px too wide`);
      if (low.length) bad.push(`${name}/${scheme}: ${low.join(", ")}`);
      // Exactly what the toolbar popup shows: Chrome makes the popup as tall as the page, up to
      // 600 px, and the page scrolls inside it (the action bar stays pinned to its bottom).
      await p.setViewport({ width: 400, height: 100, deviceScaleFactor: 2 }); // the page's own height, not the window's
      const tall = await p.evaluate(() => document.documentElement.scrollHeight);
      await p.setViewport({ width: 400, height: Math.min(600, tall), deviceScaleFactor: 2 });
      await sleep(100);
      await p.screenshot({ path: path.join(dir, `${name}-${scheme}.png`) });
      count += 1;
      await p.close();
    }
    const w = await browser.newPage();
    await w.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
    await w.setViewport({ width: 900, height: 900 });
    await w.goto(`chrome-extension://${EXT_ID}/welcome.html`);
    await w.waitForFunction(() => document.getElementById("folder-status").textContent !== "", { timeout: 15000 });
    const low = await contrastProblems(w);
    if (low.length) bad.push(`welcome/${scheme}: ${low.join(", ")}`);
    await w.screenshot({ path: path.join(dir, `welcome-${scheme}.png`), fullPage: true });
    count += 1;
    await w.close();
  }
  check(bad.length === 0, `${count} views in light and dark: no sideways scrolling at 400 px, text contrast AA${bad.length ? `: ${bad.join("; ")}` : ""} (screenshots in ${dir})`);

  // The same views in every language of i18n/: German and French run longest. Nothing may scroll
  // sideways or be cut off inside a button, and the page must say which language it is in.
  const langDir = path.join(SHOTS, "languages");
  fs.mkdirSync(langDir, { recursive: true });
  const langBad = [];
  let langCount = 0;
  for (const lang of ["de", "es", "fr", "it", "ja", "pt_BR", "ro", "ru", "uk"]) {
    for (const [name, state, prepare] of views) {
      const p = await openStubbedPopup(browser, { session: state, archive: name.startsWith("ready") ? ARCHIVE : null, local: { settings: { language: lang } } });
      lastPopup = p;
      await p.waitForSelector("#view > *");
      if (prepare) await prepare(p);
      await sleep(150);
      const wide = await overflowX(p);
      if (wide > 0) langBad.push(`${lang}/${name}: ${wide}px too wide`);
      const cut = await p.evaluate(() =>
        [...document.querySelectorAll("button, .badge, .chip, legend, .segmented span, .fl-sum, .stat span")]
          .filter((el) => el.offsetParent && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== "ellipsis")
          .map((el) => el.textContent.trim().slice(0, 40)),
      );
      if (cut.length) langBad.push(`${lang}/${name}: cut off: ${cut.join(" | ")}`);
      // Pushed out of its card (a card hides what sticks out, so the page doesn't scroll).
      const out = await p.evaluate(() =>
        [...document.querySelectorAll(".card input, .card button, .card select, .card a")]
          .filter((el) => el.offsetParent && el.getBoundingClientRect().right > el.closest(".card").getBoundingClientRect().right + 1)
          .map((el) => el.placeholder || el.textContent.trim().slice(0, 40)),
      );
      if (out.length) langBad.push(`${lang}/${name}: outside its card: ${out.join(" | ")}`);
      const htmlLang = await p.evaluate(() => document.documentElement.lang);
      if (htmlLang !== lang.replace("_", "-")) langBad.push(`${lang}/${name}: page says lang=${htmlLang}`);
      await p.setViewport({ width: 400, height: 100, deviceScaleFactor: 2 });
      const tall = await p.evaluate(() => document.documentElement.scrollHeight);
      await p.setViewport({ width: 400, height: Math.min(600, tall), deviceScaleFactor: 2 });
      await sleep(100);
      await p.screenshot({ path: path.join(langDir, `${lang}-${name}.png`) });
      langCount += 1;
      await p.close();
    }
  }
  check(langBad.length === 0, `${langCount} views in 9 languages: no sideways scrolling or cut-off buttons at 400 px${langBad.length ? `: ${langBad.join("; ")}` : ""} (screenshots in ${langDir})`);
}

async function dumpFailure() {
  try {
    if (!lastPopup) return;
    await lastPopup.screenshot({ path: path.join(SHOTS, "failure.png") });
    console.error("popup text:", (await lastPopup.evaluate(() => document.body.innerText)).replaceAll("\n", " | "));
    const sw = await lastWorker.worker();
    console.error("jobs:", JSON.stringify(await sw.evaluate(() => chrome.storage.session.get("jobs"))).slice(0, 1800));
  } catch (e) {
    console.error("(could not collect diagnostics:", e.message, ")");
  }
}

try {
  await run();
} catch (e) {
  console.error("ERROR", e.message);
  failures += 1;
} finally {
  stopServers();
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
