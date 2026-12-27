// End-to-end Chromium verification of the real `web/src/core/worker.ts` running compiled
// `pion/client-core` wasm32: startup, OPFS+IDB persistence, multi-tab BroadcastChannel relay,
// Web Lock leader takeover on tab close, reports held till the device's prefs are read, and zero loading of `client/core-ts`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { chromium } from "playwright-core";
import { coreWords } from "../../app/scripts/web-words.mjs";

const dir = process.env.PION_CORE_WASM_DIR;
assert.ok(dir, "Set PION_CORE_WASM_DIR to the pinned runtime and core_runtime wasm builds");

const sqlite = import.meta.resolve("@sqlite.org/sqlite-wasm");

const workerBundle = execFileSync(process.env.ESBUILD_BINARY_PATH ?? "esbuild", [
  join(import.meta.dirname, "../../../web/src/core/worker.ts"),
  "--bundle", "--format=esm", "--define:__BUILD__='\"0.1.0-e2e\"'", "--define:__APP_VERSION__='\"e2e\"'", "--define:import.meta.env.DEV=true",
  "--external:./iroh-pkg/built.js",
  "--external:./iroh-pkg/stillfail_iroh_wasm.js",
  "--alias:@sqlite.org/sqlite-wasm=/sqlite.mjs",
  "--external:/sqlite.mjs",
], { maxBuffer: 48 * 1024 * 1024 });
assert.doesNotMatch(workerBundle.toString("utf8"), /client\/core-ts|@stillfail\/core-ts/, "worker bundle must not reference client/core-ts");

const js = "text/javascript";
const files = new Map([
  ...[...coreWords(join(import.meta.dirname, "../../app"))].map(([name, data]) => ["/" + name, ["text/plain", data]]),
  ["/", ["text/html", "<!doctype html><link rel=icon href='data:,'><title>Worker E2E</title>"]],
  ["/worker.js", [js, workerBundle]],
  ["/iroh-pkg/built.js", [js, "export const BUILT_AT = 1797116149000;\n"]],
  ["/iroh-pkg/stillfail_iroh_wasm.js", [js, 'export default async function initIroh() {}\nexport async function bind() { throw new Error("offline test"); }\n']],
  ["/pion_wasm_rt.mjs", [js, readFileSync(join(dir, "pion_wasm_rt.mjs"))]],
  ["/core.wasm", ["application/wasm", readFileSync(join(dir, "core.wasm"))]],
  ["/core.opt.wasm", ["application/wasm", readFileSync(join(dir, "core.opt.wasm"))]],
  ["/sqlite.mjs", [js, readFileSync(new URL("index.mjs", sqlite))]],
  ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL("sqlite3.wasm", sqlite))]],
]);

// The worker with its reads of `device/prefs` held (their IndexedDB transaction kept open till the page says so) and
// its clock moved on by the page, so a batch's wait passes without waiting for it.
files.set("/held-worker.js", [js, `{
let held = true, ahead = 0;
const now = performance.now.bind(performance), wall = Date.now, set = setTimeout, clear = clearTimeout;
const timers = new Map();
performance.now = () => now() + ahead;
Date.now = () => wall() + ahead;
globalThis.setTimeout = (run, ms = 0, ...args) => {
  const fire = () => { clear(id); if (timers.delete(id)) run(...args); };
  const id = set(fire, ms);
  timers.set(id, { at: performance.now() + ms, fire });
  return id;
};
globalThis.clearTimeout = id => { timers.delete(id); clear(id); };
new BroadcastChannel("held-worker").onmessage = e => {
  if (e.data === "release") { held = false; return; }
  ahead += e.data;
  for (const t of [...timers.values()].sort((a, b) => a.at - b.at)) if (t.at <= performance.now()) t.fire();
};
const get = IDBObjectStore.prototype.get;
IDBObjectStore.prototype.get = function (key) {
  const request = get.call(this, key);
  if (key === "device/prefs" && held) {
    const store = this;
    const wait = () => { if (held) get.call(store, "held").onsuccess = wait; };
    wait();
  }
  return request;
};
}
${workerBundle}`]);

/** What the cloud (this page's own origin) was sent of traces: the spans' names, as they came. */
const sent = [];
let heard = () => {};

const catalogs = [];
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (path.startsWith("/core-words-")) catalogs.push(path);
  if (path === "/v1/telemetry/traces") {
    const chunks = [];
    req.on("data", c => chunks.push(c)).on("end", () => {
      for (const r of JSON.parse(Buffer.concat(chunks).toString("utf8")).resourceSpans)
        for (const s of r.scopeSpans) for (const span of s.spans) sent.push(span.name);
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      heard();
    });
    return;
  }
  const entry = files.get(path);
  if (!entry) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": entry[0], "cache-control": "no-store" }).end(entry[1]);
});

const listening = (async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
})();
after(() => { server.close(); server.closeAllConnections(); });
const launch = () => chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM || undefined,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

for (const kept of ["off", "none"]) {
  test(`the web's reports wait for the device's prefs, read late: ${kept}`, { timeout: 60_000 }, async t => {
    const origin = await listening;
    const browser = await launch();
    t.after(() => browser.close());
    sent.length = 0;
    const until = name => new Promise(resolve => {
      heard = () => { if (sent.includes(name)) resolve(); };
      heard();
    });
    const page = await (await browser.newContext()).newPage();
    await page.goto(origin);
    // (what an earlier run left: an account signed in, and the device's prefs)
    await page.evaluate(async prefs => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open("stillfail-core", 2);
        open.onupgradeneeded = () => { open.result.createObjectStore("values"); open.result.createObjectStore("records"); };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction("values", "readwrite");
      const put = (key, value) => tx.objectStore("values").put(new TextEncoder().encode(JSON.stringify(value)), key);
      put("accounts", [{ sub: "u-lin", email: "lin@example.com", name: "Lin", picture: "", access: "acc", refresh: "ref", access_expires: 2000000000, session: "s-lin" }]);
      if (prefs === "off") put("device/prefs", { device: { reports: "off" } });
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
      db.close();
    }, kept);
    await page.evaluate(url => {
      const w = new Worker(url, { type: "module" });
      const seen = [], waiters = new Set();
      w.onmessage = e => { seen.push(e.data); for (const look of waiters) look(); };
      const when = pred => new Promise(resolve => {
        const look = () => { const m = seen.find(pred); if (m) { waiters.delete(look); resolve(m); } };
        waiters.add(look);
        look();
      });
      let id = 100;
      globalThis.call = async (call, params) => {
        const mine = ++id;
        w.postMessage({ id: mine, call, params });
        return when(m => m?.id === mine && ("ok" in m || "error" in m));
      };
      globalThis.shown = text => when(m => m?.id === 1 && JSON.stringify(m).includes(text));
      const worker = new BroadcastChannel("held-worker");
      globalThis.tell = what => worker.postMessage(what);
      w.postMessage({ id: 1, subscribe: { topic: "prefs" } });
    }, "/held-worker.js?pionCore=/core.wasm&pionRt=/pion_wasm_rt.mjs&pionDir=e2e-reports-" + kept);

    await page.evaluate(() => shown('"traced":true'));
    await page.evaluate(() => call("client.reports", { on: true }));
    await page.evaluate(() => call("client.error", { source: "ui_fault", message: "while unread" }));
    // (past the wait of a batch, and what it would have sent then heard here)
    await page.evaluate(() => tell(5000));
    await page.evaluate(() => call("client.reports", { on: true }));
    await page.evaluate(() => fetch("/").then(r => r.text()));
    assert.deepEqual(sent, [], "nothing sent while unread");

    await page.evaluate(() => tell("release"));
    if (kept === "off") {
      await page.evaluate(() => shown('"path":["reports"],"set":"off"'));
      // (said of the prefs shown before the late ones; then the person's switch, as the app presses it)
      await page.evaluate(() => call("client.reports", { on: true }));
      await page.evaluate(() => call("client.error", { source: "ui_fault", message: "after off" }));
      const pressed = await page.evaluate(() => call("prefs.set", { reports: null }));
      assert.ok("ok" in pressed, JSON.stringify(pressed));
      await page.evaluate(() => call("client.reports", { on: true }));
      await page.evaluate(() => call("client.wake", { away: 1 }));
      await page.evaluate(() => tell(5000));
      await until("client.wake");
      assert.ok(!sent.includes("client.error") && !sent.includes("core.start"), "what was held is gone: " + sent);
    } else {
      await until("client.error");
    }
  });
}

test("real web/src/core/worker.ts boots Pion wasm32, relays across tabs, and takes over on leader close", async t => {
  const origin = await listening;
  const browser = await launch();
  t.after(() => browser.close());

  for (const file of ["core.wasm", "core.opt.wasm"]) {
    catalogs.length = 0;
    const context = await browser.newContext({ locale: "en-GB" });
    try {
      const failures = [];
      const watch = page => {
        page.on("pageerror", e => failures.push("pageerror: " + e.message));
        page.on("console", m => { if (m.type() === "error") failures.push("console: " + m.text()); });
      };
      const tab1 = await context.newPage();
      const tab2 = await context.newPage();
      watch(tab1);
      watch(tab2);
      await tab1.goto(origin);
      await tab2.goto(origin);

      const workerUrl = `/worker.js?pionCore=/${file}&pionRt=/pion_wasm_rt.mjs&pionDir=e2e-${file.replace(".", "-")}`;
      const startPageWorker = async (page, url) => page.evaluate(u => new Promise((resolve, reject) => {
        const w = new Worker(u, { type: "module" });
        const seen = [];
        globalThis.__w = w;
        globalThis.__seen = seen;
        const timer = setTimeout(() => reject(new Error("timeout waiting for accounts; seen=" + JSON.stringify(seen))), 20000);
        w.onerror = e => { clearTimeout(timer); reject(new Error("worker error: " + e.message)); };
        w.onmessage = e => {
          seen.push(e.data);
          if (e.data?.fatal) { clearTimeout(timer); reject(new Error("worker fatal: " + e.data.fatal)); return; }
          if (e.data?.id === 1 && ("value" in e.data || "same" in e.data)) {
            clearTimeout(timer);
            resolve(seen.slice());
          }
        };
        w.postMessage({ id: 1, subscribe: { topic: "accounts" }, keyed: true });
      }), workerUrl);

      // 1. Tab 1 becomes leader and boots Pion Wasm core against OPFS + IDB.
      const t1Boot = await startPageWorker(tab1, workerUrl);
      assert.ok(t1Boot.some(m => m?.id === 1 && Array.isArray(m.value)), `${file} tab1 accounts: ${JSON.stringify(t1Boot)}`);
      t.diagnostic(`WORKER_E2E_TAB1 ${file} frames=${t1Boot.length}`);

      // Each language loads once in the leader. Reuse English and verify the selected words in a real device name.
      assert.deepEqual(catalogs, ["/core-words-en.txt"]);
      const names = await tab1.evaluate(async () => {
        const worker = globalThis.__w;
        let id = 100;
        const call = (call, params) => new Promise((resolve, reject) => {
          const mine = ++id;
          const reply = ({ data }) => {
            if (data?.id !== mine && !data?.fatal) return;
            worker.removeEventListener("message", reply);
            if ("ok" in data) resolve(data.ok);
            else reject(new Error(JSON.stringify(data)));
          };
          worker.addEventListener("message", reply);
          worker.postMessage({ id: mine, call, params });
        });
        const names = [];
        for (const language of ["ja", "ko", "zh-TW", "zh", "en"]) {
          await call("prefs.set", { language });
          await call("client.device", { app: "web", locale: "en-GB", client: "Test" });
          const prefs = await call("prefs.get", {});
          names.push([prefs.lang, prefs.device.name]);
        }
        return names;
      });
      assert.deepEqual(names, [
        ["ja", "Test Web · ブラウザ"], ["ko", "Test Web · 브라우저"], ["zh-TW", "Test Web · 瀏覽器"],
        ["zh", "Test 网页版 · 浏览器"], ["en", "Test Web · Browser"],
      ]);
      assert.deepEqual(catalogs, ["en", "ja", "ko", "zh-TW", "zh"].map(l => `/core-words-${l}.txt`));
      t.diagnostic(`WORKER_LANGUAGES ${file} ${JSON.stringify(names)} ${catalogs}`);

      // 2. Tab 2 joins as follower and receives relayed Pion Wasm responses over BroadcastChannel.
      const t2Boot = await startPageWorker(tab2, workerUrl);
      assert.ok(t2Boot.some(m => m?.id === 1 && Array.isArray(m.value)), `${file} tab2 accounts: ${JSON.stringify(t2Boot)}`);
      t.diagnostic(`WORKER_E2E_TAB2 ${file} frames=${t2Boot.length}`);

      // 3. Close Tab 1 -> Tab 2 must receive { rejoin: true } and take over CORE_LOCK on the same OPFS + IDB!
      const takeoverPromise = tab2.evaluate(() => new Promise((resolve, reject) => {
        const w = globalThis.__w;
        const after = [];
        let rejoined = false;
        const timer = setTimeout(() => reject(new Error("timeout waiting for takeover; after=" + JSON.stringify(after))), 20000);
        w.onmessage = e => {
          after.push(e.data);
          if (e.data?.fatal) { clearTimeout(timer); reject(new Error("takeover fatal: " + e.data.fatal)); return; }
          if (e.data?.rejoin) {
            rejoined = true;
            w.postMessage({ id: 2, subscribe: { topic: "accounts" }, keyed: true });
          } else if (rejoined && e.data?.id === 2 && Array.isArray(e.data.value)) {
            clearTimeout(timer);
            resolve(after);
          }
        };
      }));

      await tab1.close();
      const takeover = await takeoverPromise;
      assert.ok(takeover.some(m => m?.rejoin === true), `${file} missing rejoin`);
      assert.ok(takeover.some(m => m?.id === 2 && Array.isArray(m.value)), `${file} missing post-takeover accounts`);
      t.diagnostic(`WORKER_E2E_TAKEOVER ${file} frames=${takeover.length}`);
      assert.deepEqual(failures, []);
    } finally {
      await context.close();
    }
  }
});
