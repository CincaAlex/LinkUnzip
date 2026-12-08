// Tests for the Safari stand-ins (extension/safari.js), run under Node with a pretend Mac app:
//
//   node tools/safari_test.mjs
//
// The pretend app answers like src/ffi.rs: `{send}` passes a message on, `{poll}` only collects,
// and both answer `{events, busy, last}`; events stay queued until a request acknowledges them,
// and a `send` whose key was seen before is not passed on again.

import assert from "node:assert/strict";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The app: `hello` answers at once; `extract` reports progress twice, then done, over ~600 ms.
const app = { queue: [], busy: false, calls: [], broken: false, loseAnswers: 0, last: 0, keys: new Set(), received: [], notes: [] };
app.queue.push = (m) => Array.prototype.push.call(app.queue, [++app.last, m]);
function appReceives(m) {
  app.received.push(m.type);
  if (m.type === "hello") app.queue.push({ type: "hello", version: "test", features: ["marks", "drop_top"] });
  if (m.type === "extract") {
    app.busy = true;
    setTimeout(() => app.queue.push({ type: "progress", id: m.id, n: 1 }), 100);
    setTimeout(() => app.queue.push({ type: "progress", id: m.id, n: 2 }), 300);
    setTimeout(() => {
      app.queue.push({ type: "done", id: m.id });
      app.busy = false;
    }, 600);
  }
}

// The app's files (src/appfs.rs): pieces go into "<name>.part", the last one gives the name.
const disk = new Map();
function appFile(fs) {
  const name = [fs.root, ...(fs.path || [])].join("/");
  const bytes = (text) => Uint8Array.from(Buffer.from(text, "base64"));
  switch (fs.op) {
    case "write": {
      const old = fs.offset === 0 ? new Uint8Array(0) : disk.get(`${name}.part`);
      const data = bytes(fs.data);
      const next = new Uint8Array(fs.offset + data.length);
      next.set(old.subarray(0, fs.offset));
      next.set(data, fs.offset);
      disk.set(`${name}.part`, next);
      if (fs.last) {
        disk.set(name, next);
        disk.delete(`${name}.part`);
      }
      return { ok: true };
    }
    case "abort":
      disk.delete(`${name}.part`);
      return { ok: true };
    case "stat":
      return { ok: true, size: disk.get(name)?.length ?? null };
    case "read": {
      const piece = disk.get(name).subarray(fs.offset, fs.offset + fs.len);
      return { ok: true, data: Buffer.from(piece).toString("base64"), eof: piece.length < fs.len };
    }
    case "list": {
      const tops = new Map();
      for (const key of disk.keys()) {
        const rest = key.slice(fs.root.length + 1).split("/");
        if (key.startsWith(`${fs.root}/`)) tops.set(rest[0], rest.length > 1);
      }
      return { ok: true, entries: [...tops].map(([n, dir]) => ({ name: n, dir })) };
    }
    case "mkdir":
      return fs.path.includes("full") ? { ok: false, code: "disk_full", detail: "No space left on device" } : { ok: true };
    case "where":
      return { ok: true, path: `/Users/me/Downloads/${fs.root}` };
  }
  return { ok: false, code: "bad_request", detail: "unknown op" };
}

globalThis.chrome = {
  runtime: {
    getURL: (p) => `safari-web-extension://test/${p}`,
    async sendNativeMessage(to, body) {
      app.calls.push(body);
      if (app.broken) throw new Error("the app is gone");
      assert.equal(to, "application.id");
      if (body.folder) {
        if (body.folder === "pick") app.folder = "/Volumes/Big/unzipped";
        if (body.folder === "reset") app.folder = null;
        return { ok: true, path: app.folder || "/Users/me/Downloads", custom: Boolean(app.folder), cancelled: false };
      }
      if (body.notify) {
        app.notes.push(body.notify);
        return { ok: true };
      }
      if (body.fs) {
        const answer = appFile(body.fs);
        if (app.loseAnswers-- > 0) throw new Error("Safari lost the answer");
        return answer;
      }
      if (body.send && !app.keys.has(body.key)) {
        app.keys.add(body.key);
        appReceives(body.send);
      }
      while (app.queue.length && app.queue[0][0] <= body.ack) app.queue.shift();
      if (app.loseAnswers-- > 0) throw new Error("Safari lost the answer");
      return { events: app.queue.map(([, m]) => m), busy: app.busy, last: app.queue.at(-1)?.[0] ?? app.last };
    },
  },
};

const { appFolder, appNotify, appSink, inlineEnginePort, nativePort } = await import("../extension/safari.js");

// --- appFolder: Downloads until the person picks a folder, and again after "reset".
{
  assert.deepEqual(await appFolder(), { ok: true, path: "/Users/me/Downloads", custom: false, cancelled: false });
  assert.equal((await appFolder("pick")).path, "/Volumes/Big/unzipped");
  assert.equal((await appFolder("get")).custom, true);
  assert.equal((await appFolder("reset")).path, "/Users/me/Downloads");
  app.broken = true;
  assert.deepEqual(await appFolder("pick"), { ok: false });
  app.broken = false;
}

// --- appNotify: the app gets the text and the folder a click opens (a path, or one in Downloads).
{
  await appNotify({ id: "done:1", title: "Extracted 3 files", message: "1 MB", root: "zip" });
  await appNotify({ id: "done:2", title: "t", message: "m", path: "/Users/me/Downloads/other" });
  await appNotify({ id: "error:3", title: "t", message: "m" });
  assert.deepEqual(app.notes[0], { id: "done:1", title: "Extracted 3 files", message: "1 MB", path: "/Users/me/Downloads/zip" });
  assert.equal(app.notes[1].path, "/Users/me/Downloads/other");
  assert.equal(app.notes[2].path, null);
}

// --- appSink: a file goes to the app in pieces, gets its name at the end, and reads back.
{
  const sink = appSink("zip", "Downloads > zip");
  const big = new Uint8Array(700_000).map((_, i) => (i * 31) & 255);
  const file = await sink.create(["top", "big.bin"]);
  await file.write(big.subarray(0, 300_000));
  assert.equal(await sink.stat(["top", "big.bin"]), null, "no name before it is complete");
  app.loseAnswers = 2; // Safari drops two answers: the pieces are simply sent again
  await file.write(big.subarray(300_000));
  await file.close();
  assert.equal(await sink.stat(["top", "big.bin"]), big.length);
  assert.ok(!disk.has("zip/top/big.bin.part"));
  const back = [];
  for await (const chunk of sink.read(["top", "big.bin"])) back.push(Buffer.from(chunk));
  assert.ok(Buffer.concat(back).equals(Buffer.from(big)), "read back in pieces, byte for byte");

  const empty = await sink.create(["top", "empty.txt"]);
  await empty.close();
  assert.equal(await sink.stat(["top", "empty.txt"]), 0);

  const dropped = await sink.create(["top", "dropped.bin"]);
  await dropped.write(big);
  await dropped.abort();
  assert.ok(!disk.has("zip/top/dropped.bin.part") && !disk.has("zip/top/dropped.bin"));

  assert.equal(await sink.holdsOnly("TOP"), true);
  assert.equal(await sink.holdsOnly("other"), false);
  await assert.rejects(sink.mkdir(["full"]), (e) => e.code === "disk_full");
  app.loseAnswers = 0;
}

// --- nativePort: replies arrive in order, polling runs while the app is busy and then stops.
{
  const port = nativePort();
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  port.postMessage({ type: "hello" });
  await sleep(50);
  assert.deepEqual(got.map((m) => m.type), ["hello"]);

  port.postMessage({ type: "extract", id: "j1" });
  await sleep(1200);
  assert.deepEqual(got.map((m) => m.type + (m.n ?? "")), ["hello", "progress1", "progress2", "done"]);
  assert.ok(app.calls.some((c) => c.poll), "it asked again while the job ran");

  // Quiet for longer than QUIET_MS: no more questions.
  await sleep(5500);
  const before = app.calls.length;
  await sleep(1000);
  assert.equal(app.calls.length, before, "polling stops once the app is idle");

  // Safari loses two answers in a row: the message is not delivered twice, its reply not lost.
  app.received.length = 0;
  got.length = 0;
  app.loseAnswers = 2;
  port.postMessage({ type: "hello" });
  await sleep(1000);
  assert.deepEqual(app.received, ["hello"]);
  assert.deepEqual(got.map((m) => m.type), ["hello"]);

  // A new message starts it again; an app that keeps failing disconnects the port, once.
  let disconnects = 0;
  port.onDisconnect.addListener(() => disconnects++);
  app.broken = true;
  port.postMessage({ type: "hello" });
  await sleep(1300);
  assert.equal(disconnects, 1);
  assert.throws(() => port.postMessage({ type: "hello" }));
  app.broken = false;
}

// --- inlineEnginePort: the engine answers hello through the port, and stops after disconnect.
{
  const port = inlineEnginePort();
  assert.equal(port.name, "engine");
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  port.postMessage({ type: "hello" });
  await sleep(50);
  assert.equal(got[0]?.type, "hello");
  port.postMessage({ type: "list", id: "nope", dir: "" });
  await sleep(50);
  assert.equal(got[1]?.code, "unknown_job");
  port.disconnect();
  port.postMessage({ type: "hello" });
  await sleep(50);
  assert.equal(got.length, 2);
}

console.log("safari_test: ok");
