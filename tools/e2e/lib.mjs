// What the popup tests share (extension.mjs, live.mjs): local servers, the file list's rows,
// buttons by their label, files on disk by SHA-256.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const EXT = path.join(root, "extension");
export const EXT_ID = "mgmhodmhlmedihmpiofacdffdekaehhk";
export const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const servers = [];

/**
 * tools/range_server.py on `port`, serving `data` (`mbps` slows it down, `dropEvery` cuts a
 * connection after that many bytes), or Python's own server with no Range support.
 */
export function serve(port, data, { mbps = 0, rangeless = false, dropEvery = 0 } = {}) {
  const args = rangeless ? ["-m", "http.server", String(port), "--bind", "127.0.0.1"] : [path.join(root, "tools", "range_server.py"), data, String(port)];
  const child = spawn("python", args, {
    cwd: data,
    env: { ...process.env, MBPS: String(mbps), DROP_EVERY: String(dropEvery), PYTHONUNBUFFERED: "1" },
    stdio: "ignore",
  });
  servers.push(child);
  return child;
}

export const stopServers = () => servers.forEach((s) => s.kill());

export async function waitForPort(port) {
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/small.zip`, { method: "HEAD" });
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`server on ${port} did not start`);
}

export const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

export function listFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

export const text = (page, sel) => page.$eval(sel, (el) => el.textContent).catch(() => null);

/** Click the button whose text is exactly `label`. */
export async function clickButton(page, label) {
  const handle = await page.evaluateHandle(
    (l) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === l && b.checkVisibility()) || null,
    label,
  );
  const el = handle.asElement();
  if (!el) throw new Error(`no button "${label}"`);
  await el.click();
}

export const buttonLabels = (page) => page.$$eval("button", (bs) => bs.filter((b) => !b.hidden).map((b) => b.textContent.trim()));

// The file list is a tree: a row's name, with "/" after a folder's, as the tests name them.
export const rowNames = (page) =>
  page.$$eval(".fl-node", (els) =>
    els.filter((e) => e.checkVisibility()).map((e) => e.querySelector(":scope > .fl-row .fl-name").textContent + (e.hasAttribute("aria-expanded") ? "/" : "")),
  );

/** The visible tree row named `n` (folders end in "/"), as a page expression. */
export const ROW = (n) =>
  `[...document.querySelectorAll(".fl-node")].find((e) => e.checkVisibility() && e.querySelector(":scope > .fl-row .fl-name").textContent + (e.hasAttribute("aria-expanded") ? "/" : "") === ${JSON.stringify(n)})`;

/** Tick or untick the file-list row named `name`. */
export const clickRow = (page, name) => page.evaluate(`${ROW(name)}.querySelector(":scope > .fl-row .fl-tick").click()`);

export const waitFor = (page, fn, arg) =>
  page.waitForFunction(fn, { timeout: 8000 }, arg).catch((e) => {
    throw new Error(`${e.message} waiting for ${arg === undefined ? fn : JSON.stringify(arg)}`);
  });

/** Open a folder row in place, and wait for its rows. */
export async function openFolderRow(page, name) {
  await page.evaluate(`${ROW(name)}.querySelector(":scope > .fl-row .fl-name").click()`);
  await waitFor(page, `(() => { const r = ${ROW(name)}; return r?.getAttribute("aria-expanded") === "true" && r.querySelector(":scope > .fl-kids").childElementCount > 0; })()`);
}

/** A command in the file list's More menu (Select all, Select none, Pattern...). */
export async function fromMore(page, label) {
  // Once more if the view was drawn again just as it was clicked.
  for (let i = 0; i < 2 && !(await page.$(".menu:popover-open")); i++) {
    await page.click(".fl-foot .menu-btn");
    await page.waitForSelector(".menu:popover-open", { timeout: 3000 }).catch(() => {});
  }
  await clickButton(page, label);
}
