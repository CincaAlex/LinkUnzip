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
const app = { queue: [], busy: false, calls: [], broken: false, loseAnswers: 0, last: 0, keys: new Set(), received: [] };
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

globalThis.chrome = {
  runtime: {
    getURL: (p) => `safari-web-extension://test/${p}`,
    async sendNativeMessage(to, body) {
      app.calls.push(body);
      if (app.broken) throw new Error("the app is gone");
      assert.equal(to, "application.id");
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

const { inlineEnginePort, nativePort } = await import("../extension/safari.js");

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
