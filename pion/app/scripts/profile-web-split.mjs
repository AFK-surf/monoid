#!/usr/bin/env node
// node pion/app/scripts/profile-web-split.mjs BUNDLE NEW_DIRECTORY
// Use the output of build-stillfail.sh web, before Vite hashes it. Set WASM_SPLIT
// and PION_WASM_OPT to Binaryen 134.a, ESBUILD and CHROMIUM_PATH as for web tests.
// The output includes both checked hot/cold pairs and the profiles and keep lists
// that made them. Nothing in the input bundle or in the shipped host changes.
// For a separate Vite replay use --mode split-test on localhost, 127.0.0.1 or
// [::1]. A cloud build with the split enabled selects it only on app.youdid.wtf.
// This offline host uses the same local split mode but blocks service workers:
// every demand load must cross the server gate, including on a repeat visit.
// OpenSSL creates a one-day loopback certificate for this run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { setTimeout as delayFrame } from "node:timers/promises";
import { chromium } from "playwright-core";
import { heldFixture, prepareVisit } from "./profile-web-fixture.mjs";
import { observeWasm, observeReconnect, readProfile, observePage, replies, loginOpening, loginReady, holdLogin, holdList, holdChat } from "./profile-web-probe.mjs";
import { modules, samples, repeats, repeated, digest, hits, inspect, instrument, calibration, makeSplit, saveFailureMap } from "./profile-web-binary.mjs";

const repo = resolve(import.meta.dirname, "../../..");
const sqlite = import.meta.resolve("@sqlite.org/sqlite-wasm");
const js = "text/javascript";
const probe = mode => `(${observeWasm})(${JSON.stringify(mode)},${readProfile});\n`;

// HTTP loopback activates the core's test transport. Keep visits on HTTPS,
// trusting only this ephemeral key in the test browser.
let tls;
function loopback() {
  if (tls) return tls;
  const dir = mkdtempSync(join(tmpdir(), "profile-web-"));
  try {
    const path = join(dir, "key.pem");
    const cert = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path,
      "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
    tls = { cert, key: readFileSync(path) };
    return tls;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function bundle(inputs, dir, mode) {
  const builtAt = Date.now();
  const sizes = Object.fromEntries(Object.entries(inputs).map(([name, data]) => [name, data.byteLength]));
  const hashes = Object.fromEntries(Object.entries(inputs).map(([name, data]) => [name, digest(data)]));
  const catalogs = Object.fromEntries(readdirSync(dir).filter(name => /^core-words-.*\.txt$/.test(name))
    .map(name => [name, digest(readFileSync(join(dir, name)))]));
  function compile(file) {
    return execFileSync(process.env.ESBUILD || process.env.ESBUILD_BINARY_PATH || "esbuild", [
      join(repo, "web/src", file), "--bundle", "--define:__BUILT_AT__=" + builtAt, "--format=esm",
      "--define:import.meta.env.DEV=false",
      "--define:__APP_VERSION__=globalThis.__PROFILE_VISIT__", '--define:__BUILD__="0.1.99999"', '--define:__PREVIEW_ORIGIN__="https://preview.invalid"',
      // Match Vite's split-test mode in both the page and the worker. The server binds to 127.0.0.1 only.
      '--define:__WASM_SPLIT__="local"', "--define:__APP_WASM_SIZES__=" + JSON.stringify(sizes),
      "--define:__APP_SPLIT__=" + Boolean(inputs["stillfail_web.hot.wasm"]),
      "--define:__APP_WASM_HASHES__=" + JSON.stringify(hashes), "--define:__APP_CORE_WORD_HASHES__=" + JSON.stringify(catalogs),
      "--loader:.woff2=dataurl", "--external:./iroh-pkg/built.js", "--external:./iroh-pkg/stillfail_iroh_wasm.js",
      "--alias:@sqlite.org/sqlite-wasm=/sqlite.mjs", "--external:/sqlite.mjs",
    ], { maxBuffer: 48 * 1024 * 1024 });
  }
  const files = new Map([
    ["/seed", ["text/html", "<!doctype html><link rel=icon href='data:,'>"]],
    ["/", ["text/html", readFileSync(join(repo, "web/app.html"), "utf8")]],
    ["/src/app/start.ts", [js, compile("app/start.ts")]],
    ["/web-idb.mjs", [js, compile("core/web-idb.ts")]],
    ["/src/core/worker.ts", [js, probe(mode) + `(${observeReconnect})();\n` + compile("core/worker.ts")]],
    ["/sqlite.mjs", [js, readFileSync(new URL("index.mjs", sqlite))]],
    ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL("sqlite3.wasm", sqlite))]],
  ]);
  return files;
}

export async function serve(dir, variant) {
  // Pages share an origin for OPFS. Playwright stops routing when page.close()
  // starts, so the page and worker must put their visit ID in the URL themselves.
  const visits = new Map();
  let current;
  const server = createServer(loopback(), (req, res) => {
    const url = new URL(req.url, "https://127.0.0.1");
    const id = url.searchParams.get("b");
    const target = id?.startsWith("visit-") ? visits.get(id) : current;
    if (!target) {
      res.writeHead(400).end();
      if (current && !current.closed) current.fail(Error("Unknown profile visit"));
      return;
    }
    answer(url.pathname, res, target).catch(error => {
      res.destroy();
      if (!target.closed) target.fail(error);
    });
  });
  async function answer(path, res, state) {
    if (state.closed) {
      if (path.startsWith("/mbui/") && path.endsWith(".wasm")) {
        console.log("Late Wasm request", state.mode, state.sample, basename(path));
      }
      return res.writeHead(410).end();
    }
    const send = (type, data) => res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "stillfail-build": "0.1.99999" }).end(data);
    const file = state.files.get(path.startsWith("/o/") ? "/" : path);
    if (file && (path === "/src/app/start.ts" || path === "/src/core/worker.ts")) {
      return send(js, `globalThis.__PROFILE_VISIT__=${JSON.stringify(state.id)};\n` + file[1]);
    }
    if (file) return send(...file);
    if (path.endsWith("/iroh-pkg/built.js")) return send(js, "export const BUILT_AT = 1");
    if (path.endsWith("/iroh-pkg/stillfail_iroh_wasm.js")) return send(js, 'export default async function init() {} export function bind(){throw Error("offline")}');
    if (path.startsWith("/mbui/")) {
      const name = basename(path);
      if (name.endsWith(".wasm")) {
        state.requests.push(name);
        if (name.endsWith(".cold.wasm") && !state.release) {
          state.fail(Object.assign(Error("Cold request before checkpoint: " + name), { cold: name }));
          return;
        }
      }
      if (name === "core.wasm" || name === "core.hot.wasm") await state.slowCore;
      const asset = state.assets && path.startsWith("/mbui/assets/") ? join(state.assets, name) : join(dir, path.slice(6));
      const data = Object.hasOwn(state.inputs, name) ? state.inputs[name] : readFileSync(asset);
      return send(extname(name) === ".wasm" ? "application/wasm" : /\.m?js$/.test(name) ? js : "application/octet-stream", data);
    }
    if (path === "/login") throw Error("External login in offline replay");
    if (path.startsWith("/favicon") || path === "/site.webmanifest") return res.writeHead(204).end();
    res.writeHead(503).end();
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "https://127.0.0.1:" + server.address().port, cert: loopback().cert,
    startVisit(mode, sample, fail) {
      const id = "visit-" + mode + "-" + (visits.size + 1);
      current = { ...variant, files: new Map(variant.files), id, mode, sample, fail,
        requests: [], release: mode === "calibrate", closed: false };
      visits.set(id, current);
      return current;
    },
    get sample() { return current?.sample; },
    closeIdleConnections() { server.closeIdleConnections(); },
    close() { server.close(); server.closeAllConnections(); },
  };
}

// Check the server and both JSPI call sites. A cached response, a fallback to
// the whole module or a warm install must not look like a successful cold call.
export function checkTraffic(requests, status, released) {
  const expected = modules.flatMap(n => released ? [n + ".hot.wasm", n + ".cold.wasm"] : [n + ".hot.wasm"]);
  assert.deepEqual([...requests].sort(), expected.sort(), "Unexpected Wasm requests");
  assert.equal(status.length, modules.length);
  for (const [i, s] of status.entries()) {
    const module = modules[i];
    assert(s.slots > 0, "No deferred imports in " + module);
    assert.equal(s.attempts.length, Number(released), module + " calls");
    assert.equal(s.links, Number(released), module + " links");
    assert.equal(s.resumes, Number(released), module + " resumes");
    if (released) {
      assert(s.samePrimary && s.stale === 0, "Incomplete cold table in " + module);
    }
  }
}

// Sample the work queued by the checkpoint frame, including its next paints.
// Run this in the page for capture and calibration only. Replay checks immediately.
export async function settleProfile() {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise(resolve => setTimeout(resolve, 250));
  if (globalThis.checkpoint.error) throw Error(globalThis.checkpoint.error);
  return performance.now();
}

// Drive only the page. The worker can take as long as it needs to reply
// without changing the phase of the button's 200 ms opening animation.
async function turnLogin(page) {
  for (;;) {
    const { openingAt, releasedAt, error, frame } = await page.evaluate(() => globalThis.checkpoint);
    if (error) throw Error(error);
    if (frame) return;
    if (openingAt != null && releasedAt == null) {
      const elapsed = await page.evaluate(() => performance.now() - globalThis.checkpoint.openingAt);
      await page.clock.runFor(80 - elapsed);
      await page.evaluate(() => globalThis.releaseAuth());
    }
    await page.clock.runFor(16);
    await delayFrame(16);
  }
}

// One origin per pass. Keep the signed-out case separate. For the held
// account each fresh page opens the same files after the old worker exits.
export async function visits(browser, dir, plain, variant, out, mode, record, groups = [samples.slice(0, 1), samples.slice(1)]) {
  const fixture = heldFixture();
  const server = await serve(dir, { ...variant, assets: plain.assets });
  try {
    for (const group of groups) {
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1240, height: 840 }, locale: "en-US" });
      try {
        // Keep remote sync pending while the app reads the held data.
        // The slow visit closes the socket to exercise the real retry.
        await context.routeWebSocket("**/*", socket => {
          if (server.sample === "list-slow" || server.sample === "login") socket.close();
        });
        await context.route(url => url.origin !== server.origin, route => route.abort());
        if (group[0] !== "login") {
          await context.route(url => url.origin === server.origin && url.pathname !== "/v1/changelog" &&
            /^\/(v1|sessions|lock|screens|terminals|jobs|vault|drive)(\/|$)/.test(url.pathname), () => {});
        }
        for (const sample of group) {
          const { reject, promise: fail } = Promise.withResolvers();
          const state = server.startVisit(mode, sample, reject);
          const page = await context.newPage();
          const deadline = AbortSignal.timeout(480_000);
          deadline.onabort = () => reject(Error("Deadline for " + sample));
          try {
            page.on("pageerror", reject);
            page.on("console", msg => {
              if (msg.text().startsWith("First deferred call ")) console.log(sample, msg.text());
            });
            const result = await visit(page, server.origin, fixture, state, plain.sizes, out, mode, fail);
            record(sample, result);
          } finally {
            state.closed = true;
            deadline.onabort = null;
            page.off("pageerror", reject);
            await page.close();
            server.closeIdleConnections();
          }
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    server.close();
  }
}

// The worker can still have immediate work when the page is ready. In calibration
// the first cold call can also start as we read the counters. Bound both waits.
export async function snapshot(hosts, requests, mode, { now = () => performance.now(), delay = delayFrame, limit = 30_000 } = {}) {
  const take = host => host.evaluate(() => globalThis.takeProfile());
  const reports = await Promise.all(hosts.map(take));
  const end = now() + limit;
  for (;;) {
    const i = modules.findIndex((name, i) => reports[i] === undefined ||
      reports[i] === null && requests.includes(name + ".cold.wasm"));
    // Return with no await after this check, so that no later call can come between.
    if (i < 0) return reports;
    const name = modules[i];
    let work = "The first cold call in " + name;
    if (mode === "capture") work = name === "core" ? "The core wake sequence" : "The " + name + " profile";
    assert(now() < end, `${work} did not finish in ${limit / 1000} s`);
    await delay(250);
    if (mode === "capture") {
      reports[i] = await take(hosts[i]);
      continue;
    }
    if (!await take(hosts[i])) continue;
    // The call is back. Give the work after it the same time as every other visit has.
    await delay(250);
    reports[i] = await take(hosts[i]);
  }
}

async function visit(page, origin, fixture, state, sizes, out, mode, fail) {
  const { sample } = state;
  const scene = sample.split("-")[0];
  const slow = sample === "list-slow";
  const slowChat = sample === "chat-slow";
  const migrate = scene === "migrate";
  const replay = mode === "replay";
  let worker;
  // Keep both realms alive until the server failure and the suspended
  // placeholder have been recorded. The caller closes the page afterwards.
  try {
    return await Promise.race([run(), fail]);
  } catch (error) {
    const [web, core] = await Promise.all([
      page.evaluate(() => ({ checkpoint: globalThis.checkpoint, status: globalThis.splitStatus,
        text: document.body?.innerText.slice(0, 360) })).catch(e => ({ error: String(e) })),
      worker?.evaluate(() => globalThis.splitStatus).catch(e => ({ error: String(e) })),
    ]);
    console.error("Visit failed", mode, sample, String(error), JSON.stringify({ requests: state.requests, web, core }));
    throw error;
  }
  async function run() {
    const delay = Promise.withResolvers();
    if (slow) state.slowCore = delay.promise;
    if (slow || slowChat) await page.clock.install();
    if (scene === "login") {
      const now = Date.now();
      await page.clock.install({ time: now - 60_000 });
      await page.clock.pauseAt(now);
    }
    const data = scene === "login" ? fixture.data : await prepareVisit(page, origin, state, sample, fixture);
    page.on("worker", w => { if (w.url().endsWith("/src/core/worker.ts")) worker = w; });
    await page.addInitScript({ content: probe(mode) + `(${observePage})(${JSON.stringify(sample)},${JSON.stringify(data)},${replies},${loginOpening},${loginReady},${holdLogin},${holdList},${holdChat});` });
    const path = scene === "chat" ? `/o/${data.station}/${data.session}?web=1` : "/";
    await page.goto(origin + path, { waitUntil: "domcontentloaded" });
    if (scene === "login") await turnLogin(page);
    if (slow) {
      await page.waitForFunction(() => globalThis.checkpoint.accountsSent);
      await page.evaluate(() => new Promise(resolve => globalThis.__mbhost.addOnFirstPresented(resolve)));
      // Make one run cover the loading screen past the one-second label
      // threshold. Hold the core response while the real app draws that frame.
      await page.clock.fastForward(1250);
      await page.evaluate(() => globalThis.__mbhost.requestFrame());
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      delay.resolve();
      await page.waitForFunction(() => checkpoint.listHeldAt != null && checkpoint.newHeldAt != null);
      // Advance only the page while both real replies are queued. Require
      // the expired first frame and its blank New chat pane before release.
      await page.clock.fastForward(1250);
      await page.evaluate(() => globalThis.__mbhost.requestFrame());
      await page.waitForFunction(() => !document.getElementById("boot") && document.body.innerText.includes("New chat"));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.evaluate(() => globalThis.releaseList());
    }
    if (slowChat) {
      const draw = async () => {
        await page.clock.fastForward(1250);
        await page.evaluate(() => globalThis.__mbhost.requestFrame());
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      };
      // Pass the first page's deadline, so that it shows the blank New chat.
      await page.waitForFunction(() => checkpoint.linkHeldAt != null && checkpoint.list);
      await draw();
      await page.waitForFunction(() => !document.getElementById("boot") && document.body.innerText.includes("New chat"));
      await page.evaluate(settleProfile);
      await page.evaluate(() => globalThis.releaseChat("link"));
      // Let the composer move to the chat before the made-up messages come.
      await page.waitForFunction(() => checkpoint.chatHeldAt != null);
      await page.evaluate(settleProfile);
      await draw();
      await page.evaluate(() => globalThis.releaseChat("chat"));
      await page.waitForFunction(() => checkpoint.composerHeldAt != null);
      await page.evaluate(settleProfile);
      await draw();
      await page.evaluate(() => globalThis.releaseChat("composer"));
    }
    await page.waitForFunction(scene => {
      const c = globalThis.checkpoint;
      if (c.error) throw Error(c.error);
      if (!c.frame) return false;
      if (scene === "login") return c.empty && c.signIn && c.declined && c.button;
      if (scene === "migrate") return c.migratedAt && c.account && c.prefs && c.list && !localStorage.getItem("stillfail.signedIn");
      return c.account && c.prefs && c.list && (scene !== "chat" || c.chat && c.jobs && c.draft && c.bodyFrame);
    }, scene, { timeout: 90000 });
    const checkpoint = await page.evaluate(() => globalThis.checkpoint);
    assert(!checkpoint.error, checkpoint.error);
    if (migrate) {
      checkpoint.snapshot = data.counts;
      assert(checkpoint.migrateAt <= checkpoint.readyAt && checkpoint.readyAt <= checkpoint.migratedAt, "Missing startup handover");
    }
    if (scene === "login") {
      const { signInAt, openingAt, releasedAt, declinedAt, at } = checkpoint;
      assert(signInAt <= openingAt && releasedAt - openingAt === 80, "Missed login phase");
      assert(releasedAt <= declinedAt && declinedAt - openingAt < 200 && declinedAt <= at, "Late login reply");
    }
    if (scene !== "login" && !migrate) checkpoint.persistedSums = data.sums;
    assert(worker, "Missing core worker");
    // The slow visit also covers the first offline reconnect. In every pass,
    // wait for the real second dial, even if the list appeared before it.
    if (slow) {
      assert(checkpoint.expired && checkpoint.readyMetricAt >= checkpoint.listReleasedAt, "Missing late first page");
      checkpoint.eventsDials = await worker.evaluate(() => globalThis.eventsRetry);
      assert.equal(checkpoint.eventsDials?.length, 2, "No events reconnect");
    }
    console.log(mode, sample, JSON.stringify(checkpoint), state.requests);
    const hosts = [page, worker];
    if (!replay) {
      if (scene === "login") await page.clock.resume();
      checkpoint.sampleAt = await page.evaluate(settleProfile);
      if (scene === "chat" && !slowChat) {
        // Exercise the real detail subscription and replace the first chat
        // without editing, searching or sending. Replay still gates on the
        // original direct link and edits the same unsent draft after release.
        await page.waitForFunction(() => globalThis.checkpoint.summaryAt);
        const initialPath = await page.evaluate(() => location.pathname);
        await page.evaluate(() => globalThis.readJob());
        await page.mouse.click(...await page.evaluate(() => globalThis.nextChat()));
        await page.waitForFunction(path => globalThis.checkpoint.switchedAt && location.pathname !== path, initialPath);
        // Follow a real browser history step so the second chat is removed
        // from the app's stack even when the initial switch pushed an entry.
        await page.evaluate(() => history.back());
        await page.waitForFunction(path => location.pathname === path, initialPath);
        checkpoint.sampleAt = await page.evaluate(settleProfile);
        const { summaryAt, detailJobs, detailAt, switchAt, switchedAt } = await page.evaluate(() => globalThis.checkpoint);
        Object.assign(checkpoint, { summaryAt, detailJobs, detailAt, switchAt, switchedAt });
        console.log(mode, "chat details", JSON.stringify({ summaryAt, detailJobs, detailAt, switchAt, switchedAt }));
      }
      // Snapshot both instances before any edits, search or cleanup.
      const reports = await snapshot(hosts, state.requests, mode);
      const expected = [];
      for (const [i, name] of modules.entries()) {
        const calibrate = mode === "calibrate";
        expected.push(name + (calibrate ? ".hot.wasm" : ".wasm"));
        if (calibrate && reports[i] === null) continue;
        if (calibrate) expected.push(name + ".cold.wasm");
        const bytes = Buffer.from(reports[i], "base64");
        const count = calibrate ? state.cold[name].length : sizes[name].length;
        const found = hits(bytes, count);
        const file = sample + "." + name + (calibrate ? ".cold.prof" : ".prof");
        console.log(file, found.size, count, digest(bytes));
        writeFileSync(join(out, file), bytes);
      }
      assert.deepEqual([...state.requests].sort(), expected.sort(), mode + " Wasm requests");
    } else {
      const status = () => Promise.all(hosts.map(scope => scope.evaluate(() => globalThis.splitStatus)));
      assert.equal((await page.evaluate(() => globalThis.checkpoint)).error, undefined);
      checkpoint.before = await status();
      // Do not yield to a pending request between the last check and release.
      checkTraffic(state.requests, checkpoint.before, false);
      state.release = true;
      if (scene === "login") await page.clock.resume();
      if (scene === "chat") {
        // The accessible textbox mirrors the draft but does not take input.
        // Click the canvas at its bounds and wait for Invar's actual editor.
        const box = await page.locator('[role="textbox"]').filter({ hasText: data.draft }).boundingBox();
        assert(box && box.width && box.height, "Missing draft field");
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForFunction(draft => {
          const ime = document.querySelector("#ime");
          return ime && document.activeElement === ime && ime.value === draft;
        }, data.draft);
        await page.keyboard.press("End");
        await page.keyboard.press("z");
        await page.waitForFunction(text => globalThis.checkpoint.edited &&
          [...document.querySelectorAll('[role="textbox"]')].some(e => e.innerText === text), data.draft + "z");
      }
      for (const appearance of ["dark", "light"]) {
        await page.keyboard.press("ControlOrMeta+k");
        if (scene === "login") {
          assert.equal(await page.evaluate(a => globalThis.setAppearance(a), appearance), appearance);
          await page.waitForFunction(() => globalThis.splitStatus.resumes > 0);
        } else {
          await page.waitForFunction(() => document.body.innerText.includes("Recent chats") &&
            document.body.innerText.includes("Filter"));
          await page.keyboard.press("Escape");
          await page.waitForFunction(() => !document.body.innerText.includes("Recent chats"));
        }
        checkpoint.after = await status();
        checkTraffic(state.requests, checkpoint.after, true);
        assert.equal((await page.evaluate(() => globalThis.checkpoint)).error, undefined);
      }
      await page.waitForFunction(() => globalThis.checkpoint.held, undefined, { timeout: 10000 });
      const final = await page.evaluate(() => globalThis.checkpoint);
      assert(!final.error, final.error);
      checkTraffic(state.requests, await status(), true);
      Object.assign(checkpoint, final);
    }
    // Setup between visits must not contribute hits to either profile.
    if (migrate) {
      await page.evaluate(() => globalThis.finishMigration());
      // The prefs.set reply can precede durable storage. Keep its worker alive
      // until an independent reader sees the requested values on disk.
      await page.waitForFunction(() => globalThis.savedPreferences());
      checkpoint.devicePrefs = await page.evaluate(() => globalThis.checkpoint.devicePrefs);
      console.log(mode, "persisted preferences", checkpoint.devicePrefs);
    }
    return { ...checkpoint, requests: state.requests };
  }
}

export function launch() {
  const key = new X509Certificate(loopback().cert).publicKey.export({ type: "spki", format: "der" });
  return chromium.launch({ executablePath: process.env.CHROMIUM_PATH || process.env.CHROMIUM, headless: true, args: [
    "--ignore-certificate-errors-spki-list=" + createHash("sha256").update(key).digest("base64"),
    "--disable-background-networking", "--disable-dev-shm-usage", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ] });
}

// Publish a complete set only after the final modules passed a separate
// blocked replay. A failed calibration or replay never supplies a fallback.
async function profile(dir, stage) {
  const plain = {}, measured = {}, trial = {}, split = {}, sizes = {};
  const report = { seconds: {}, coverage: {}, capture: {}, calibrate: {}, replay: {}, files: {} };
  const start = performance.now();
  let previous = start;
  function step(label) {
    const now = performance.now();
    report.seconds[label] = Math.round(now - previous) / 1000;
    previous = now;
    console.log("seconds", label, report.seconds[label]);
  }
  for (const name of modules) {
    const file = name + ".wasm";
    plain[file] = readFileSync(join(dir, file));
    sizes[name] = inspect(plain[file]);
    writeFileSync(join(stage, file), plain[file]);
    measured[file] = instrument(stage, name);
    step("instrument." + name);
  }
  // The merge queue archives build-stillfail.sh's output before web-app.sh
  // adds the carried fonts. Use the same checked files without changing it.
  const assets = join(stage, "assets");
  execFileSync("bash", [join(import.meta.dirname, "assets"), assets]);
  step("setup");
  async function run(inputs, mode) {
    const variant = { inputs, files: bundle(inputs, dir, mode), cold: {} };
    for (const name of modules) variant.cold[name] = trial[name]?.ids;
    // Each pass has its own browser. When one fails, close the others at once:
    // their files belong to a staging directory that is about to go.
    const open = new Set();
    let failure;
    async function pass(out, record, groups) {
      try {
        const browser = await launch();
        open.add(browser);
        if (failure) throw failure;
        if (out === stage) {
          report.browser = browser.version();
          step(mode + ".launch");
        }
        await visits(browser, dir, { sizes, assets }, variant, out, mode, record, groups);
      } catch (error) {
        failure ??= error;
        await Promise.allSettled([...open].map(browser => browser.close()));
      }
    }
    // The replay has no repeats: it checks each visit once, with nothing beside it.
    const beside = mode === "replay" ? [] : repeats;
    for (const repeat of beside) mkdirSync(join(stage, repeat), { recursive: true });
    await Promise.all([
      pass(stage, (sample, result) => {
        report[mode][sample] = result;
        if (result.after) console.log("demand", sample, JSON.stringify(result.after));
        step(mode + "." + sample);
      }),
      ...beside.map(repeat => pass(join(stage, repeat), () => {}, repeated)),
    ]);
    await Promise.allSettled([...open].map(browser => browser.close()));
    if (failure) throw failure;
    if (beside.length) step(mode + ".repeats");
  }

  await run(measured, "capture");
  for (const name of modules) {
    trial[name] = calibration(stage, name, sizes[name]);
    step("trial." + name);
  }
  // One pass only. Let a real call link the instrumented cold module while
  // idle warmup stays blocked. Include the same two frames and 250 ms as capture.
  await run({ ...plain, ...trial.stillfail_web.inputs, ...trial.core.inputs }, "calibrate");
  for (const name of modules) {
    report.coverage[name] = makeSplit(stage, name, trial[name], sizes[name]);
    console.log(name, report.coverage[name]);
    for (const part of ["hot", "cold"]) {
      const file = name + "." + part + ".wasm";
      split[file] = readFileSync(join(stage, file));
    }
    unlinkSync(join(stage, name + ".instrumented.wasm"));
    step("split." + name);
  }
  try {
    await run({ ...plain, ...split }, "replay");
  } catch (error) {
    const name = modules.find(n => error.cold === n + ".cold.wasm");
    if (name) {
      try {
        console.error("Failed replay slot map", saveFailureMap(stage, name));
      } catch (cause) {
        console.error("Cannot recover the failed replay slot map", cause);
      }
    }
    throw error;
  }
  for (const name of modules) unlinkSync(join(stage, name + ".wasm"));
  rmSync(assets, { recursive: true });
  for (const [file, bytes] of Object.entries({ ...plain, ...split })) {
    report.files[file] = { bytes: bytes.length, sha256: digest(bytes) };
  }
  report.seconds.total = Math.round(performance.now() - start) / 1000;
  console.log("seconds total", report.seconds.total);
  writeFileSync(join(stage, "profile.json"), JSON.stringify(report, null, 2) + "\n");
}

export async function publish(out, build) {
  assert(!existsSync(out), "Use a new output directory");
  mkdirSync(dirname(out), { recursive: true });
  const stage = mkdtempSync(join(dirname(out), ".profiles-"));
  try {
    await build(stage);
    renameSync(stage, out);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 4, "Usage: node profile-web-split.mjs BUNDLE NEW_DIRECTORY");
  const [dir, out] = process.argv.slice(2).map(p => resolve(p));
  await publish(out, stage => profile(dir, stage));
  console.log("Verified hot and cold modules in", out);
}
