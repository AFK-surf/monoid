import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createReadStream } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as listen } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { askTab } from "../../../station/test/support/browser/farview-agent.ts";

const [binary, archive] = process.argv.slice(2);
assert.ok(binary && archive, "pass the compiled station and the pinned Farview release for this platform");
const runFile = promisify(execFile);
const data = await mkdtemp(join(tmpdir(), "pion-browser-farview-"));
const run = join(data, "run");
const cache = join(data, "native-cache");
await mkdir(run);
await writeFile(join(data, "BUILD"), "1\n");
await writeFile(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: join(data, "account") }] }));

const requested = [];
const popupEvents = new EventEmitter();
const server = createServer((req, res) => {
  if (req.url === "/popup") {
    res.writeHead(200, { "content-type": "text/html" }).end(
      `<!doctype html><title>Popup</title><button onclick="window.open('/nested-popup')">Open nested popup</button><script>
        addEventListener('message', e => {
          if (e.origin === location.origin && e.data === 'nested-ready') fetch('/nested-message');
        });
        if (window.opener) window.opener.postMessage("popup-ready", location.origin);
      </script>`);
    return;
  }
  if (req.url === "/nested-popup") {
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Nested popup</title><script>
      if (window.opener) window.opener.postMessage("nested-ready", location.origin);
      else fetch('/nested-no-opener');
    </script>`);
    return;
  }
  if (req.url === "/nested-message" || req.url === "/nested-no-opener") {
    res.writeHead(204).end();
    popupEvents.emit("nested-message", req.url);
    return;
  }
  if (req.url === "/popup-message") {
    res.writeHead(204).end();
    popupEvents.emit("message");
    return;
  }
  if (req.url === "/fixture") {
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Farview fixture</title><h1>Farview actually loaded this page</h1><button onclick=\"window.open('/popup')\">Open popup</button><script>addEventListener('message', e => { if (e.data === 'popup-ready') fetch('/popup-message'); });</script>");
    return;
  }
  requested.push(req.url);
  if (req.url.startsWith("/bad/")) {
    res.writeHead(200, { "content-type": "application/gzip" }).end("not the pinned release");
  } else if (req.url.startsWith("/good/")) {
    res.writeHead(200, { "content-type": "application/gzip" });
    createReadStream(resolve(archive)).on("error", error => res.destroy(error)).pipe(res);
  } else {
    res.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const fixture = "http://127.0.0.1:" + server.address().port;
let worker;
let ended;
const env = () => ({ ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_FARVIEW_BIN: "", STILLFAIL_NATIVE_CACHE: cache,
  STILLFAIL_FARVIEW_SOURCES: `${fixture}/bad,${fixture}/good` });

async function start() {
  const files = watch(run, { signal: AbortSignal.timeout(12000) });
  let event = files.next();
  worker = spawn(binary, ["run", "--data", data, "--app", data], {
    env: env(),
    stdio: ["ignore", "ignore", "inherit"],
  });
  ended = once(worker, "exit");
  try {
    for (;;) {
      try {
        const info = JSON.parse(await readFile(join(run, "mcp.json"), "utf8"));
        return "http://127.0.0.1:" + info.port;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await event;
      event = files.next();
    }
  } finally {
    await files.return();
  }
}

// A station under a launcher, which alone may hand its live tabs to the next: `leave` ends it so, as a launcher does.
async function startLaunched() {
  const listeners = [listen(), listen()];
  try {
    for (const s of listeners) {
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
    }
    worker = spawn(binary, ["run", "--data", data, "--app", data, "--launcher-fds", "3,4,5", "--launcher-carries"], {
      env: env(), stdio: ["ignore", "ignore", "inherit", ...listeners.map(s => s._handle.fd), "pipe"],
    });
    ended = once(worker, "exit");
    const channel = worker.stdio[5];
    // (one that takes no more words is never told to stop: `ended` then says how it ended, instead of waiting for ever)
    const launched = worker;
    channel.on("error", () => launched.kill("SIGKILL"));
    const lines = createInterface({ input: channel })[Symbol.asyncIterator]();
    const next = async key => {
      for (;;) {
        const { value, done } = await lines.next();
        assert.ok(!done, "the launcher's channel ended before " + key);
        const message = JSON.parse(value);
        if (Object.hasOwn(message, key)) return message[key];
      }
    };
    assert.equal(await next("serving"), "admin");
    return {
      origin: "http://127.0.0.1:" + listeners[0].address().port,
      async leave() {
        channel.write(JSON.stringify({ op: "handover" }) + "\n");
        await next("carry");
        assert.deepEqual(await ended, [0, null]);
        // (left for the next station, which writes its own: `start` waits for that one)
        await rm(join(run, "mcp.json"), { force: true });
      },
    };
  } finally {
    for (const s of listeners) s.close();
  }
}

async function stop() {
  if (worker?.exitCode === null && worker.signalCode === null) {
    // (under a launcher a signal is the launcher's, and a station ends only as it is told)
    if (worker.stdio[5]) worker.stdio[5].write(JSON.stringify({ op: "stop" }) + "\n");
    else worker.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
  }
}

async function session(origin, title) {
  const response = await fetch(origin + "/admin-api/sessions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, profile: "local", runtime: "claude" }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const { key } = JSON.parse(text);
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try { return { key, token: db.prepare("SELECT token FROM sessions WHERE key=?").get(key).token }; }
  finally { db.close(); }
}

async function call(origin, token, args) {
  const reply = await fetch(origin + "/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser", arguments: args } }),
  });
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  return JSON.parse(text).result;
}

async function gone(path) {
  const parent = path.slice(0, path.lastIndexOf("/"));
  const stop = new AbortController();
  const events = watch(parent, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(12000)]) });
  let next;
  try {
    next = events.next();
    for (;;) {
      if (!await access(path).then(() => true, error => error.code !== "ENOENT")) return;
      await next;
      next = events.next();
    }
  } finally {
    stop.abort();
    await next?.catch(() => {});
    await events.return();
  }
}

const leftBehind = new Set();
// What the system says of a process: "" for none, "Z..." for one ended that its parent has not reaped.
const processState = pid => runFile("ps", ["-o", "stat=", "-p", String(pid)]).then(
  ({ stdout }) => stdout.trim(),
  error => { if (error.code === 1 && !error.stdout && !error.stderr) return ""; throw error; },
);
let failed = false;
try {
  let origin = await start();
  const { key, token: a } = await session(origin, "Farview A");
  const { key: otherKey, token: b } = await session(origin, "Farview B");
  const good = async args => {
    const r = await call(origin, a, args);
    assert.equal(r.isError ?? false, false, JSON.stringify(r));
    return r.content[0].text;
  };
  assert.match(await good({ action: "status" }), /^Not running/);
  const startText = await good({ engine: "farview" });
  assert.match(startText, /This chat's browser runs: Farview/);
  assert.equal(requested.length, 2);
  assert.match(requested[0], /^\/bad\/farview-/);
  assert.equal(requested[1], requested[0].replace("/bad/", "/good/"));
  const first = /- (fv_[a-f0-9]{24}) about:blank/.exec(startText)?.[1];
  assert.ok(first, startText);
  const pageText = await good({ action: "open", url: fixture + "/fixture" });
  const secondary = new RegExp(`Opened (${first}_\\d+) `).exec(pageText)?.[1];
  assert.ok(secondary, pageText);
  const [, agent, port] = /`(.+\/bin\/agent\.exe) 127\.0\.0\.1 (\d+) <step>\.\.\.`/.exec(pageText) ?? [];
  assert.ok(agent && port, pageText);
  const { stdout } = await runFile(agent, ["127.0.0.1", port, "go:" + fixture + "/fixture", "look"], { timeout: 20000 });
  assert.match(stdout, /Farview actually loaded this page/);
  const popupMessage = once(popupEvents, "message", { signal: AbortSignal.timeout(12000) });
  await Promise.all([popupMessage, runFile(agent, ["127.0.0.1", port, "click:button"], { timeout: 15000 })]);
  const popupTabs = await good({ action: "tabs" });
  const [, popup, popupPort] = new RegExp(String.raw`- (${first}_\d+) (?:"Popup" )?${fixture}/popup \(agent port (\d+)\)`).exec(popupTabs) ?? [];
  assert.ok(popup && popupPort, popupTabs);
  await askTab(Number(popupPort), { kind: "eval", script: "window.close()" }).catch(() => {});
  const popupDir = join(data,"browser","farview",first.slice(3),"tabs",popup.split("_").at(-1));
  await gone(popupDir);
  assert.doesNotMatch(await good({ action: "tabs" }), new RegExp(popup));
  assert.match(await good({ action: "tabs" }), new RegExp(secondary));
  assert.doesNotMatch((await call(origin, b, { action: "tabs" })).content[0].text, new RegExp(first));
  assert.match((await call(origin, a, { action: "close", tab: first })).content[0].text, /first tab stays/);
  assert.match(await good({ action: "close", tab: "browser:" + secondary }), /Closed/);
  assert.doesNotMatch(await good({ action: "tabs" }), new RegExp(secondary));
  await stop();
  origin = await start();
  const endpointPort = text => Number(/\(agent port (\d+)\)/.exec(text)?.[1]);
  async function cookies(port, verb, arg = "") {
    assert.ok(port > 0);
    const response = await askTab(port, { kind: "cookies", verb, arg });
    assert.equal(response.kind, "value");
    assert.doesNotMatch(response.value, /^error:/);
    return verb === "get" ? JSON.parse(response.value) : undefined;
  }
  const reopened = await good({});
  assert.match(reopened, new RegExp(first));
  assert.equal(requested.length, 2, "restart reuses the verified release and the chat's stored engine");
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const cookie = (name, domain) => ({ name, domain, path: "/", value: "fixture", expires });
  await cookies(endpointPort(reopened), "set", JSON.stringify([
    cookie("inherited", "fixture.test"), cookie("unrelated", "elsewhere.test"),
  ]));
  await stop();
  origin = await start();
  const beforeCleanup = await cookies(endpointPort(await good({})), "get");
  assert.deepEqual(beforeCleanup.map(item => item.name).sort(), ["inherited", "unrelated"]);
  await stop();

  const ledger = join(data, "browser", "contexts.json");
  await writeFile(ledger, "{broken");
  origin = await start();
  const refused = await call(origin, a, {});
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.match(refused.content[0].text, /sign-in ledger could not be read/);
  assert.equal(await readFile(ledger, "utf8"), "{broken");
  const inherited = { request: "r_fixture", sites: ["fixture.test"], until: expires, engine: "farview" };
  const other = { ...inherited, request: "r_other", engine: "chrome" };
  await writeFile(ledger, JSON.stringify({ ws: "", contexts: {}, signedIn: { [key]: [inherited, other] } }));
  const cleaned = await cookies(endpointPort(await good({})), "get");
  assert.deepEqual(cleaned.map(item => item.name), ["unrelated"]);
  assert.deepEqual(JSON.parse(await readFile(ledger, "utf8")).signedIn[key], [other]);
  assert.match(await good({ action: "status", engine: "chrome" }), /^Not running/);
  assert.match(await good({ action: "tabs" }), /No tabs open/);
  const otherBrowser = await call(origin, b, { engine: "farview" });
  assert.equal(otherBrowser.isError ?? false, false, otherBrowser.content[0].text);
  const otherId = /- fv_([a-f0-9]{24})/.exec(otherBrowser.content[0].text)?.[1];
  assert.ok(otherId);
  await good({ engine: "farview" });
  const folder = join(data, "browser", "farview", first.slice(3));
  const pid = JSON.parse(await readFile(join(folder, "tabs", "0", "host.json"), "utf8")).pid;
  const archive = await fetch(origin + "/admin-api/sessions/" + encodeURIComponent(key) + "/archive", { method: "POST" });
  assert.equal(archive.status, 200, await archive.text());
  await gone(folder);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const otherFolder = join(data, "browser", "farview", otherId);
  assert.equal(await readFile(join(otherFolder, "session"), "utf8"), otherKey);
  const otherPid = JSON.parse(await readFile(join(otherFolder, "tabs", "0", "host.json"), "utf8")).pid;
  process.kill(otherPid, 0);
  assert.match((await call(origin, b, { action: "status" })).content[0].text, /^Running/);

  await stop();
  const dir = dirname(dirname(agent));
  const former = await startLaunched();
  const oldChat = await session(former.origin, "Farview handover");
  const asked = async args => {
    const r = await call(former.origin, oldChat.token, args);
    assert.equal(r.isError ?? false, false, JSON.stringify(r));
    return r.content[0].text;
  };
  await asked({ engine: "farview" });
  const [, oldTab, hash, tab] = /Opened (fv_([a-f0-9]{24})_(\d+)) /.exec(await asked({ action: "open", url: fixture + "/fixture" })) ?? [];
  assert.ok(oldTab);
  const inheritedFolder = join(data, "browser", "farview", hash);
  const hostOf = async number => JSON.parse(await readFile(join(inheritedFolder, "tabs", number, "host.json"), "utf8"));
  const primary = await hostOf("0");
  const secondaryHost = await hostOf(tab);
  leftBehind.add(primary.pid).add(secondaryHost.pid);
  await runFile(agent, ["127.0.0.1", String(secondaryHost.agent), "go:" + fixture + "/fixture", "look"], { timeout: 20000 });
  const openerMessage = once(popupEvents, "message", { signal: AbortSignal.timeout(12000) });
  await Promise.all([openerMessage, runFile(agent, ["127.0.0.1", String(secondaryHost.agent), "click:button"], { timeout: 15000 })]);
  const formerTabs = await asked({ action: "tabs" });
  const [, oldPopup, popupNumber] = new RegExp(String.raw`- (fv_${hash}_(\d+)) (?:"Popup" )?${fixture}/popup `).exec(formerTabs) ?? [];
  assert.ok(oldPopup, formerTabs);
  const popupHost = await hostOf(popupNumber);
  leftBehind.add(popupHost.pid);
  await former.leave();
  for (const pid of leftBehind) process.kill(pid, 0);
  origin = await start();
  const listing = await call(origin, oldChat.token, { action: "tabs" });
  assert.equal(listing.isError ?? false, false, listing.content[0].text);
  assert.ok(listing.content[0].text.includes(oldTab), listing.content[0].text);
  const takenUp = await call(origin, oldChat.token, { engine: "farview", action: "endpoint", tab: oldTab });
  assert.equal(takenUp.isError ?? false, false, takenUp.content[0].text);
  const inheritedSecondary = await hostOf(tab);
  assert.deepEqual([inheritedSecondary.pid, inheritedSecondary.agent], [secondaryHost.pid, secondaryHost.agent]);
  assert.ok(takenUp.content[0].text.includes(`127.0.0.1 ${inheritedSecondary.agent}`));
  const { stdout: inheritedPage } = await runFile(agent, ["127.0.0.1", String(inheritedSecondary.agent), "look"], { timeout: 20000 });
  assert.match(inheritedPage, /Farview actually loaded this page/);
  assert.equal((await hostOf("0")).pid, primary.pid);
  const adoptedPopup = await call(origin, oldChat.token, { engine: "farview", action: "endpoint", tab: oldPopup });
  assert.equal(adoptedPopup.isError ?? false, false, adoptedPopup.content[0].text);
  assert.ok(adoptedPopup.content[0].text.includes(`127.0.0.1 ${popupHost.agent}`));
  assert.equal((await hostOf(popupNumber)).pid, popupHost.pid);
  const nestedMessage = once(popupEvents, "nested-message", { signal: AbortSignal.timeout(12000) });
  const [nested] = await Promise.all([
    nestedMessage, runFile(agent, ["127.0.0.1", String(popupHost.agent), "click:button"], { timeout: 15000 }),
  ]);
  assert.deepEqual(nested, ["/nested-message"], "the nested popup must post to the opener from before the handover");
  const closed = await call(origin, oldChat.token, { action: "close", tab: oldTab });
  assert.equal(closed.isError ?? false, false, closed.content[0].text);
  await assert.rejects(access(join(inheritedFolder, "tabs", tab)), { code: "ENOENT" });
  const preserved = await call(origin, b, { engine: "farview" });
  assert.equal(preserved.isError ?? false, false, preserved.content[0].text);
  const otherMetadata = await readFile(join(otherFolder, "tabs", "0", "host.json"));
  const unrelated = JSON.parse(otherMetadata).pid;
  const stale = join(inheritedFolder, "tabs", "99");
  await mkdir(stale);
  await writeFile(join(stale, "host.json"), otherMetadata);
  const archiveInherited = await fetch(origin + "/admin-api/sessions/" + encodeURIComponent(oldChat.key) + "/archive", { method: "POST" });
  assert.equal(archiveInherited.status, 200, await archiveInherited.text());
  await gone(inheritedFolder);
  for (const pid of leftBehind) {
    const state = await processState(pid);
    assert.ok(state === "" || state.startsWith("Z"), `inherited Farview ${pid} is still running (${state})`);
    leftBehind.delete(pid);
  }
  process.kill(unrelated, 0);
  assert.equal(await readFile(join(otherFolder, "session"), "utf8"), otherKey);

  await stop();
  const oldInstall = await startLaunched();
  const reinstall = await session(oldInstall.origin, "Farview reinstall handover");
  const opened = await call(oldInstall.origin, reinstall.token, { engine: "farview" });
  assert.equal(opened.isError ?? false, false, opened.content[0].text);
  const installHash = createHash("sha256").update(reinstall.key).digest("hex").slice(0, 24);
  const kept = join(data, "browser", "farview", installHash, "tabs", "0", "host.json");
  const oldHost = JSON.parse(await readFile(kept, "utf8"));
  leftBehind.add(oldHost.pid);
  await oldInstall.leave();
  const binaryPath = join(dir, "bin", "host.exe");
  await copyFile(binaryPath, binaryPath + ".replacement");
  await rename(binaryPath + ".replacement", binaryPath);
  origin = await start();
  const reinstallRefused = await call(origin, reinstall.token, { engine: "farview", action: "endpoint" });
  assert.equal(reinstallRefused.isError, true, reinstallRefused.content[0].text);
  assert.match(reinstallRefused.content[0].text, /could not verify or stop the Farview host/);
  const reinstalled = await fetch(origin + "/admin-api/sessions/" + encodeURIComponent(reinstall.key) + "/archive", { method: "POST" });
  assert.equal(reinstalled.status, 200, await reinstalled.text());
  await call(origin, b, { action: "status" });
  assert.equal(JSON.parse(await readFile(kept, "utf8")).pid, oldHost.pid);
  const oldState = await processState(oldHost.pid);
  assert.ok(oldState !== "" && !oldState.startsWith("Z"), `the replaced Farview ${oldHost.pid} is not running (${oldState})`);
} catch (error) {
  failed = true;
  throw error;
} finally {
  server.close();
  // Every step runs whatever the one before did, and none hides what the test itself failed for.
  const kill = pid => { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } };
  const errors = [];
  for (const step of [stop, ...[...leftBehind].map(pid => () => kill(pid)), () => rm(data, { force: true, recursive: true })]) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  for (const error of errors) console.error("cleaning up:", error);
  if (!failed && errors.length > 0) throw errors[0];
}
