import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, duplexPair } from "node:stream";
import { test } from "node:test";
import { statusServer } from "../src/api/status.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { POOL_BROWSER_CAPS_HEADER, POOL_BROWSER_CLIPBOARD_MOST, PoolBrowserKind as Kind, poolBrowserAction, poolBrowserFrame, poolBrowserHasCap, poolBrowserRead, poolBrowserUpgrade } from "../src/browser/pool-browser-wire.ts";
import { poolCallbackPort, poolRequestAllowed, poolTabUrl } from "../src/browser/pool-navigation.ts";

import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import { servePoolBrowser } from "../src/browser/pool-browser-stream.ts";
import type { PoolBrowserLike, PoolBrowserView } from "../src/browser/pool-browser.ts";
import { PoolBrowser } from "../src/browser/pool-browser.ts";
import { X11PoolView } from "../src/browser/pool-x11-browser.ts";
import { Tabs } from "../src/browser/tabs.ts";
import { helperMessage } from "../src/screens/desktop.ts";
import { makeScreens } from "../src/screens/source.ts";
import { PoolLogins, PoolLoginRefused } from "../src/share/pool-login.ts";
import type { LoginJob } from "../src/accounts/login.ts";

test("pool browser frames use fixed big-endian lengths and keep raw payload bytes", async () => {
  const frame = poolBrowserFrame(Kind.frame, Buffer.from([255, 216, 0, 13, 10]));
  assert.deepEqual([...frame], [2, 0, 0, 0, 5, 255, 216, 0, 13, 10]);
  assert.throws(() => poolBrowserFrame(Kind.frame, Buffer.alloc(480 * 1024 + 1)));
  assert.throws(() => poolBrowserFrame(Kind.config, Buffer.alloc(480 * 1024 + 1)));
  assert.equal(poolBrowserFrame(Kind.config, Buffer.alloc(480 * 1024)).length, 480 * 1024 + 5);
  const ack = poolBrowserFrame(Kind.ack, Buffer.alloc(0));
  const paste = poolBrowserFrame(Kind.paste, Buffer.from("🧪abcdef"));
  const chunks = [Buffer.concat([ack.subarray(1), paste.subarray(0, 6)]), paste.subarray(6)];
  const reader = poolBrowserRead(async () => chunks.shift() ?? null, ack.subarray(0, 1));
  assert.deepEqual(await reader.next(), { kind: Kind.ack, payload: Buffer.alloc(0) });
  const body = await reader.next();
  assert.ok(body);
  assert.deepEqual(poolBrowserAction(body.kind, body.payload), { t: "paste", text: "🧪abcdef" });
  assert.equal(await reader.next(), null);
  await assert.rejects(poolBrowserRead(async () => null, Buffer.from([16, 0, 2, 0, 1])).next(), /frame too large/);
  await assert.rejects(poolBrowserRead(async () => null, Buffer.from([18, 0, 1, 0, 1])).next(), /frame too large/);
  await assert.rejects(poolBrowserRead(async () => null, Buffer.from([17, 0, 0])).next(), /ended inside/);
  assert.equal(poolBrowserAction(Kind.paste, Buffer.from([255])), null);
});

test("the pool browser accepts only the defined client actions", () => {
  const action = (kind: number, v: unknown) => poolBrowserAction(kind, Buffer.from(JSON.stringify(v)));
  assert.deepEqual(action(Kind.resize, { width: 2048, height: 20, scale: 3 }), { t: "resize", fit: { width: 1440, height: 400, scale: 2 } });
  assert.deepEqual(action(Kind.tab, { action: "switch", tabId: "A" }), { t: "switch", tabId: "A" });
  assert.equal(action(Kind.input, { t: "gamepad", index: 0, connected: false }), null);
  assert.equal(action(Kind.input, { t: "pointer", kind: "move", x: 0, y: 0, relative: true }), null);
  assert.equal(action(Kind.nav, { action: "open" }), null);
  assert.equal(poolBrowserUpgrade("keep-alive, Upgrade", "monoid-pool-browser"), true);
  assert.equal(poolBrowserUpgrade("not-upgrade", "monoid-pool-browser"), false);
});

test("pool login requests can reach the public web and only the command's callback port", async () => {
  const port = poolCallbackPort("https://login.example.com/code?redirect_uri=http%3A%2F%2F127.0.0.1%3A7887%2Fdone");
  assert.equal(port, 7887);
  assert.equal(poolCallbackPort("http://localhost:9191/start"), 9191);
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(poolRequestAllowed(`http://${host}:7887/done`, port), true);
    assert.equal(poolRequestAllowed(`http://${host}:7888/done`, port), false);
    assert.equal(poolRequestAllowed(`https://${host}:7887/done`, port), false);
  }
  for (const url of [
    "http://example.com", "file:///tmp/page", "chrome://settings", "javascript:void(0)", "ws://example.com",
    "https://10.77.2.30", "https://172.31.0.1", "https://192.168.0.1", "https://169.254.0.1", "https://100.64.0.1",
    "https://0x7f000001", "https://[::ffff:127.0.0.1]", "https://[fd00::1]", "https://[fe80::1]",
    "https://svc.m1.internal.", "https://printer.local.", "wss://192.168.0.1", "https://a:b@example.com",
  ]) assert.equal(poolRequestAllowed(url, port), false, url);
  assert.equal(poolRequestAllowed("https://example.com", port), true);
  const url = "https://site.example/path";
  assert.equal(await poolTabUrl(url, async () => [{ address: "8.8.8.8" }, { address: "10.0.0.1" }]), null);
  assert.equal(await poolTabUrl(url, async () => []), null);
  assert.equal(await poolTabUrl(url, async () => [{ address: "8.8.8.8" }]), url);
});


class BrowserFixture implements Cdp {
  respond?: (method: string, params: Record<string, unknown>) => Promise<unknown> | undefined;
  readonly sent: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  close!: () => void;
  readonly closed = new Promise<void>((resolve) => { this.close = resolve; });
  #listeners = new Set<(event: CdpEvent) => void>();
  #next = 0;

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
    this.sent.push({ method, params, sessionId });
    const reply = this.respond?.(method, params);
    if (reply) return reply;
    if (method === "Target.createTarget") {
      const targetId = `tab-${++this.#next}`;
      this.page(targetId, String(params.browserContextId));
      return { targetId };
    }
    if (method === "Fetch.getResponseBody") return { body: "fixture", base64Encoded: false };
    if (method === "Target.closeTarget") {
      this.emit("Target.targetDestroyed", { targetId: params.targetId });
      return { success: true };
    }
    return {};
  }

  emit(method: string, params: object, sessionId?: string) {
    for (const listener of [...this.#listeners]) listener({ method, params, sessionId });
  }

  page(id: string, context: string) {
    const targetInfo = { targetId: id, browserContextId: context, type: "page", url: "about:blank", title: "" };
    this.emit("Target.targetCreated", { targetInfo });
    this.emit("Target.attachedToTarget", { targetInfo, sessionId: `session-${id}`, waitingForDebugger: true });
  }

  on(listener: (event: CdpEvent) => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
}

async function poolFixture(connectView: () => Cdp = () => new BrowserFixture()) {
  const cdp = new BrowserFixture();
  const screens = makeScreens();
  const tabs = new Tabs({ cdp, screens, connect: async () => new BrowserFixture(), now: () => 0, activity: () => {} });
  tabs.isolateContext("pool-context");
  await tabs.start();
  const asked: string[] = [];
  let disposed = 0;
  const browser = new PoolBrowser({
    cdp, context: "pool-context", connect: async () => connectView(), callbackPort: 7887, now: () => 0, used: () => {},
    noteRequest: (url) => asked.push(url), noteNavigation: () => {},
    dispose: () => { disposed++; },
  });
  const primary = await browser.start("https://example.com/login");
  return { cdp, screens, tabs, asked, primary, browser, disposed: () => disposed };
}

test("only the pool browser sees its tabs and all tab requests are checked", async () => {
  const { cdp, screens, tabs, browser, primary, asked, disposed } = await poolFixture();
  try {
    cdp.page("foreign", "other-context");
    cdp.page("popup", "pool-context");
    assert.deepEqual(screens.list().map((screen) => screen.id), ["browser:foreign"]);
    await assert.rejects(tabs.openTarget(primary, { codecs: ["jpeg"], maxWidth: 1280, maxHeight: 900 }, { sized() {} }));
    assert.deepEqual(browser.tabs().tabs.map((tab) => [tab.id, tab.primary]), [[primary, true], ["popup", false]]);
    cdp.emit("Fetch.requestPaused", { requestId: "a", request: { url: "https://10.0.0.1/image.png" }, resourceType: "Image" }, "session-popup");
    cdp.emit("Fetch.requestPaused", { requestId: "b", request: { url: "http://127.0.0.1:7887/done" }, resourceType: "Document" }, "session-popup");
    cdp.emit("Fetch.requestPaused", { requestId: "c", request: { url: "http://127.0.0.1:7887/done" }, resourceType: "XHR" }, "session-popup");
    assert.deepEqual(asked, ["http://127.0.0.1:7887/done"]);
    assert.deepEqual(cdp.sent.filter((c) => c.method === "Fetch.failRequest").map((c) => c.params), [
      { requestId: "a", errorReason: "BlockedByClient" }, { requestId: "c", errorReason: "BlockedByClient" },
    ]);
    cdp.emit("Target.targetInfoChanged", { targetInfo: { targetId: "popup", browserContextId: "pool-context", title: "https://example.com/return?code=fixture", url: "https://example.com/return?code=fixture" } });
    assert.equal(browser.tabs().tabs.find((tab) => tab.id === "popup")?.host, "example.com");
    assert.doesNotMatch(JSON.stringify(browser.tabs()), /fixture|return|code=/);
    browser.switchTab("foreign");
    assert.equal(browser.tabs().active, primary);
    await browser.closeTab("foreign");
    await browser.closeTab(primary);
    assert.equal(cdp.sent.some((call) => call.method === "Target.closeTarget"), false);
    browser.switchTab("popup");
    assert.equal(browser.tabs().active, "popup");
    const selections: string[] = [];
    browser.watch({ changed: () => selections.push(browser.tabs().active), ended() {} });
    cdp.respond = (method, params) => {
      if (method === "Target.closeTarget" && params.targetId === "popup") {
        assert.equal(browser.tabs().active, primary);
        assert.deepEqual(selections, [primary]);
      }
    };
    await browser.closeTab("popup");
    assert.equal(browser.tabs().active, primary);
    for (let i = 0; i < 6; i++) cdp.page(`popup-${i}`, "pool-context");
    assert.equal(browser.tabs().tabs.length, 6);
    assert.ok(cdp.sent.some((call) => call.method === "Target.closeTarget" && call.params.targetId === "popup-5"));
    cdp.emit("Target.targetDestroyed", { targetId: primary });
    assert.equal(browser.open, false);
    assert.equal(disposed(), 1);
  } finally {
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("a self-closing pool tab can lose its view before the browser sees the target close", { timeout: 5000 }, async () => {
  const childView = new BrowserFixture();
  const primaryView = new BrowserFixture();
  const childPicture = Buffer.from([255, 216, 1, 255, 217]);
  const primaryPicture = Buffer.from([255, 216, 2, 255, 217]);
  for (const [view, sessionId, picture] of [[childView, "child-view", childPicture], [primaryView, "primary-view", primaryPicture]] as const) {
    view.respond = (method) => {
      if (method === "Target.attachToTarget") return Promise.resolve({ sessionId });
      if (method === "Page.startScreencast") {
        view.emit("Page.screencastFrame", { sessionId: 1, data: picture.toString("base64") }, sessionId);
      }
    };
  }
  let views = 0;
  const { cdp, browser, tabs, primary } = await poolFixture(() => views++ === 0 ? childView : primaryView);
  cdp.page("popup", "pool-context");
  browser.switchTab("popup");
  const [client, server] = duplexPair();
  const serving = servePoolBrowser(server, Buffer.alloc(0), browser, () => true);
  const chunks = client[Symbol.asyncIterator]();
  const frames = poolBrowserRead(async () => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  }, Buffer.alloc(0));
  try {
    let frame = false;
    let state = false;
    while (!frame || !state) {
      const next = await frames.next();
      assert.ok(next);
      assert.notEqual(next.kind, Kind.ended, next.payload.toString());
      if (next.kind === Kind.frame) {
        assert.deepEqual(next.payload, childPicture);
        frame = true;
        client.write(poolBrowserFrame(Kind.ack, Buffer.alloc(0)));
      }
      if (next.kind === Kind.state) {
        assert.equal(JSON.parse(next.payload.toString()).tabId, "popup");
        state = true;
      }
    }
    cdp.respond = (method) => {
      if (method === "Page.getNavigationHistory" && browser.tabs().active === "popup") {
        cdp.emit("Target.targetDestroyed", { targetId: "popup" });
        return Promise.reject(new Error("the popup session is gone"));
      }
    };
    childView.emit("Target.detachedFromTarget", { sessionId: "child-view" });
    assert.equal(browser.tabs().active, "popup");

    let switched = false;
    for (;;) {
      const next = await frames.next();
      assert.ok(next);
      assert.notEqual(next.kind, Kind.ended, next.payload.toString());
      if (next.kind === Kind.tabs) {
        const snapshot = JSON.parse(next.payload.toString());
        assert.equal(snapshot.active, primary);
        assert.deepEqual(snapshot.tabs.map((tab: { id: string }) => tab.id), [primary]);
        switched = true;
      }
      if (next.kind === Kind.frame) {
        assert.equal(switched, true);
        assert.deepEqual(next.payload, primaryPicture);
        assert.equal(views, 2);
        break;
      }
    }
  } finally {
    client.destroy();
    server.destroy();
    await serving;
    childView.close();
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("pool tabs open in their own window and are brought forward before they are cast", async () => {
  const views: BrowserFixture[] = [];
  const { cdp, browser, primary, tabs } = await poolFixture(() => { const view = new BrowserFixture(); views.push(view); return view; });
  try {
    await browser.openTab("https://93.184.215.14/magic", () => true);
    const created = cdp.sent.filter((call) => call.method === "Target.createTarget").map((call) => call.params);
    assert.deepEqual(created, [
      { url: "about:blank", browserContextId: "pool-context", newWindow: true, background: true },
      { url: "about:blank", browserContextId: "pool-context", newWindow: true, background: true },
    ]);
    const second = browser.tabs().active;
    assert.notEqual(second, primary);
    for (const id of [second, primary]) {
      const view = await browser.view(id, { width: 640, height: 480, scale: 1 });
      view.close();
      const methods = views.at(-1)!.sent.map((call) => call.method);
      const activated = views.at(-1)!.sent.find((call) => call.method === "Target.activateTarget");
      assert.deepEqual(activated?.params, { targetId: id });
      assert.ok(methods.indexOf("Target.activateTarget") < methods.indexOf("Page.startScreencast"), methods.join());
    }
  } finally {
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("pool pages and worker scripts keep existing policies and add the connection policy", async () => {
  const { cdp, browser, primary, tabs } = await poolFixture();
  try {
    const session = `session-${primary}`;
    const enable = cdp.sent.find((call) => call.method === "Fetch.enable" && call.sessionId === session);
    assert.deepEqual(enable?.params.patterns, [
      { urlPattern: "*" },
      { urlPattern: "*", requestStage: "Response", resourceType: "Document" },
      { urlPattern: "*", requestStage: "Response", resourceType: "Other" },
    ]);
    const responseHeaders = [
      { name: "Content-Security-Policy", value: "img-src 'none'" },
      { name: "Set-Cookie", value: "fixture=one; Secure" },
      { name: "Set-Cookie", value: "other=two; Secure" },
      { name: "Content-Encoding", value: "gzip" },
    ];
    cdp.emit("Fetch.requestPaused", { requestId: "page", resourceType: "Document", responseStatusCode: 200, responseStatusText: "OK", responseHeaders }, session);
    cdp.emit("Fetch.requestPaused", { requestId: "redirect", resourceType: "Document", responseStatusCode: 302, responseHeaders: [{ name: "location", value: "https://example.com/next" }] }, session);
    await Promise.resolve();
    assert.deepEqual(cdp.sent.find((call) => call.method === "Fetch.continueResponse")?.params, { requestId: "redirect" });
    assert.deepEqual(cdp.sent.find((call) => call.method === "Fetch.fulfillRequest")?.params, {
      requestId: "page", responseCode: 200, responsePhrase: "OK", body: "Zml4dHVyZQ==",
      responseHeaders: [...responseHeaders.slice(0, 3), { name: "Content-Security-Policy", value: "connect-src https: wss: data: blob:" }],
    });
    cdp.emit("Target.attachedToTarget", {
      sessionId: "worker-session", waitingForDebugger: true,
      targetInfo: { targetId: "worker", browserContextId: "pool-context", type: "worker" },
    }, session);
    assert.deepEqual(cdp.sent.filter((call) => call.sessionId === "worker-session").map((call) => call.method), ["Runtime.runIfWaitingForDebugger"]);
    cdp.emit("Target.attachedToTarget", {
      sessionId: "shared-session", waitingForDebugger: true,
      targetInfo: { targetId: "shared", browserContextId: "pool-context", type: "shared_worker" },
    }, session);
    assert.ok(cdp.sent.some((call) => call.sessionId === "shared-session" && call.method === "Fetch.enable"));
    cdp.emit("Target.attachedToTarget", {
      sessionId: "service-session", waitingForDebugger: true,
      targetInfo: { targetId: "service", browserContextId: "pool-context", type: "service_worker" },
    });
    assert.ok(cdp.sent.some((call) => call.method === "Target.closeTarget" && call.params.targetId === "service"));
    assert.ok(!cdp.sent.some((call) => call.sessionId === "service-session"));
    assert.ok(cdp.sent.some((call) => call.method === "Page.addScriptToEvaluateOnNewDocument" && call.sessionId === session));
  } finally {
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("pool policy queues protected responses and skips ordinary scripts and failed resources", async () => {
  const { cdp, browser, primary, tabs, disposed } = await poolFixture();
  const body = Promise.withResolvers<unknown>();
  const completed = Promise.withResolvers<void>();
  const session = `session-${primary}`;
  const seen = (method: string) => cdp.sent.filter((call) => call.method === method).map((call) => call.params.requestId);
  cdp.respond = (method, params) => {
    if (method === "Fetch.getResponseBody") return body.promise;
    if (method === "Fetch.fulfillRequest" && params.requestId === "worker-59") completed.resolve();
    if (method === "Fetch.continueResponse" && params.requestId === "bad") return Promise.reject(new Error("the resource already failed"));
  };
  try {
    const responseHeaders = [{ name: "Content-Type", value: "application/javascript" }];
    cdp.emit("Fetch.requestPaused", { requestId: "chunk", resourceType: "Script", responseStatusCode: 200, responseHeaders,
      request: { headers: { "Sec-Fetch-Dest": "script" } } }, session);
    cdp.emit("Fetch.requestPaused", { requestId: "bad", resourceType: "Other", responseErrorReason: "Failed" }, session);
    cdp.emit("Fetch.requestPaused", { requestId: "worker-request", resourceType: "Script",
      request: { url: "https://example.com/worker.js", headers: { "Sec-Fetch-Dest": "worker" } } }, session);
    assert.deepEqual(cdp.sent.find((call) => call.method === "Fetch.continueRequest")?.params, { requestId: "worker-request", interceptResponse: true });
    for (let i = 0; i < 60; i++) {
      cdp.emit("Fetch.requestPaused", { requestId: `worker-${i}`, resourceType: "Other", responseStatusCode: 200, responseHeaders }, session);
    }
    const expected = Array.from({ length: 60 }, (_, i) => `worker-${i}`);
    assert.deepEqual(seen("Fetch.getResponseBody"), expected.slice(0, 48));
    assert.deepEqual(seen("Fetch.continueResponse"), ["chunk", "bad"]);
    body.resolve({ body: "worker", base64Encoded: false });
    await completed.promise;
    assert.deepEqual(seen("Fetch.getResponseBody"), expected);
    assert.deepEqual(seen("Fetch.fulfillRequest"), expected);
    assert.deepEqual(seen("Fetch.failRequest"), []);
    assert.equal(browser.open, true);
    assert.equal(disposed(), 0);
  } finally {
    body.resolve({ body: "worker", base64Encoded: false });
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("the same pool login can reconnect and role exit and terminal states close its browser", async () => {
  for (const state of ["done", "failed", "cancelled", "not_pool"] as const) {
    const { browser, tabs, disposed } = await poolFixture();
    let role = true;
    let generation = 0;
    let changed = () => {};
    const job: LoginJob = {
      profile: "login-1", runtime: "claude", state: "needs_code", url: "https://claude.com/cai/oauth/authorize",
      userCode: null, error: null, run: 1, startedAt: 1000, expiresAt: 2000, pool: true,
    };
    let opened = false;
    const logins = new PoolLogins({
      isPool: () => role, leftGen: () => generation, now: () => 1000, profile: () => undefined,
      newLogin: async () => ({ id: job.profile, job }), startLogin: async () => job,
      dropLogin: async () => true, cancel: () => true, job: () => job,
      pending: () => ({ created: "created-profile", error: null }), submitCode: async () => job,
      changes: (listener) => { changed = listener; return () => {}; },
      browserAvailable: () => true, browser: () => opened ? browser : null,
      openBrowser: async () => { opened = true; return browser; },
    });
    const reasons: string[] = [];
    try {
      assert.equal((await logins.start({ id: "active", runtime: "claude" })).browser_available, true);
      await assert.rejects(logins.openBrowser("foreign"), PoolLoginRefused);
      assert.throws(() => logins.browserForStream("active", generation), PoolLoginRefused);
      assert.equal(await logins.openBrowser("active"), browser);
      assert.equal((await logins.get("active")).browser_open, true);
      browser.watch({ changed() {}, ended: (reason) => reasons.push(reason) });
      browser.watch({ changed() {}, ended: (reason) => reasons.push(reason) });
      assert.deepEqual(reasons, ["replaced"]);
      if (state === "not_pool") {
        role = false;
        generation++;
        await logins.configured(undefined, generation, role);
        assert.throws(() => logins.browserForStream("active", 0), PoolLoginRefused);
        role = true;
      } else {
        job.state = state;
        changed();
      }
      assert.deepEqual(reasons, ["replaced", state === "failed" ? "error" : state]);
      assert.equal(disposed(), 1);
      assert.equal((await logins.get("active")).browser_open, false);
    } finally {
      await logins.close();
      browser.detach();
      tabs.close();
    }
  }
});

async function statusRequest(path: string, request: string) {
  const socket: Socket = createConnection(path);
  await once(socket, "connect");
  socket.write(request);
  const chunks = socket[Symbol.asyncIterator]();
  const read = async (): Promise<Buffer | null> => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  };
  let buffer = Buffer.alloc(0);
  let e = buffer.indexOf("\r\n\r\n");
  while (e < 0) {
    const chunk = await read();
    assert.ok(chunk, "server closed before the HTTP response head");
    buffer = Buffer.concat([buffer, chunk]);
    e = buffer.indexOf("\r\n\r\n");
  }
  return { socket, head: buffer.subarray(0, e).toString(), carry: buffer.subarray(e + 4), read };
}

test("status.sock upgrades the opened login, keeps input moving during a cursor query, and replaces the stream", { timeout: 5000 }, async () => {
  const firstView = new BrowserFixture();
  const cursor = Promise.withResolvers<unknown>();
  const pasted = Promise.withResolvers<unknown>();
  firstView.respond = (method, params) => {
    if (method === "Runtime.evaluate") return cursor.promise;
    if (method === "Input.insertText") pasted.resolve(params.text);
  };
  let views = 0;
  const { browser, tabs } = await poolFixture(() => views++ === 0 ? firstView : new BrowserFixture());
  const root = await mkdtemp(join(tmpdir(), "sf-pool-socket-"));
  const path = join(root, "status.sock");
  const clock = new Fibers("pool-browser-test");
  let opened = false;
  let pool = true;
  const job: LoginJob = { profile: "login-1", runtime: "claude", state: "needs_code", url: null, userCode: null, error: null, startedAt: 1, expiresAt: 1000, pool: true };
  const logins = new PoolLogins({
    isPool: () => pool, now: () => 1, profile: () => undefined, newLogin: async () => ({ id: job.profile, job }),
    startLogin: async () => job, dropLogin: async () => true, cancel: () => true, job: () => job,
    pending: () => ({ created: null, error: null }), submitCode: async () => job,
    browserAvailable: () => true, openBrowser: async () => { opened = true; return browser; },
    browser: () => opened ? browser : null,
  });
  const { server, close } = statusServer(() => { throw new Error("not a status read"); }, () => () => {}, clock, () => ({
    logins, state: async () => ({}), put: async () => ({}),
  }));
  const sockets = new Set<Socket>();
  const ask = async (request: string) => {
    const result = await statusRequest(path, request);
    sockets.add(result.socket);
    return result;
  };
  const upgrade = "GET /v1/pool/logins/active/browser/stream HTTP/1.1\r\nHost: station\r\nConnection: Upgrade\r\nUpgrade: monoid-pool-browser\r\n\r\n";
  try {
    server.listen(path);
    await once(server, "listening");
    await logins.start({ id: "active", runtime: "claude" });
    const unopened = await ask(upgrade);
    assert.match(unopened.head, /^HTTP\/1\.1 409 /);
    unopened.socket.destroy();
    const post = await ask("POST /v1/pool/logins/active/browser HTTP/1.1\r\nHost: station\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    assert.match(post.head, /^HTTP\/1\.1 200 /);
    post.socket.destroy();
    const old = await ask(upgrade);
    assert.match(old.head, /^HTTP\/1\.1 101 Switching Protocols/);
    const first = poolBrowserRead(old.read, old.carry);
    assert.equal((await first.next())?.kind, Kind.tabs);
    const move = poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "pointer", kind: "move", x: 0.5, y: 0.5, buttons: 0 })));
    old.socket.write(Buffer.concat([move, move, poolBrowserFrame(Kind.paste, Buffer.from("fixture"))]));
    assert.equal(await pasted.promise, "fixture");
    assert.equal(firstView.sent.filter((call) => call.method === "Input.dispatchMouseEvent").length, 2);
    const cursorCalls = firstView.sent.filter((call) => call.method === "Runtime.evaluate");
    assert.equal(cursorCalls.length, 1);
    assert.equal(cursorCalls[0]?.params.timeout, 75);
    cursor.resolve({ result: { value: "default" } });
    const current = await ask(upgrade);
    assert.match(current.head, /^HTTP\/1\.1 101 Switching Protocols/);
    const replacement = poolBrowserRead(current.read, current.carry);
    for (let frame = await first.next(); ; frame = await first.next()) {
      assert.ok(frame);
      if (frame.kind === Kind.ended) {
        assert.deepEqual(JSON.parse(frame.payload.toString()), { reason: "replaced" });
        break;
      }
    }
    pool = false;
    await logins.configured(undefined, 0, false);
    for (let frame = await replacement.next(); ; frame = await replacement.next()) {
      assert.ok(frame);
      if (frame.kind === Kind.ended) {
        assert.deepEqual(JSON.parse(frame.payload.toString()), { reason: "not_pool" });
        break;
      }
    }
  } finally {
    cursor.resolve({});
    for (const socket of sockets) socket.destroy();
    close();
    await logins.close();
    await clock.close();
    browser.detach();
    tabs.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("status.sock forwards pool browser clipboard frames only when X-Monoid-Pool-Browser-Caps includes clipboard", { timeout: 5000 }, async () => {
  assert.equal(poolBrowserHasCap("clipboard", "clipboard"), true);
  assert.equal(poolBrowserHasCap(["foo", " Clipboard "], "clipboard"), true);
  assert.equal(poolBrowserHasCap(undefined, "clipboard"), false);
  assert.equal(poolBrowserFrame(Kind.clipboard, Buffer.alloc(POOL_BROWSER_CLIPBOARD_MOST)).length, POOL_BROWSER_CLIPBOARD_MOST + 5);
  assert.throws(() => poolBrowserFrame(Kind.clipboard, Buffer.alloc(POOL_BROWSER_CLIPBOARD_MOST + 1)));

  const legacyView = new BrowserFixture();
  const capView = new BrowserFixture();
  const bindingReady = Promise.withResolvers<string>();
  capView.respond = (method, params) => {
    if (method === "Target.attachToTarget") return Promise.resolve({ sessionId: "view-session-1" });
    if (method === "Runtime.addBinding" && params.name === "__stillfailCopied") {
      bindingReady.resolve("added");
    }
    if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: "copy-hook-1" });
    return undefined;
  };
  let views = 0;
  const { browser, tabs } = await poolFixture(() => views++ === 0 ? legacyView : capView);
  const root = await mkdtemp(join(tmpdir(), "sf-pool-clip-"));
  const path = join(root, "status.sock");
  const clock = new Fibers("pool-clip-test");
  let opened = false;
  const job: LoginJob = { profile: "login-1", runtime: "claude", state: "needs_code", url: null, userCode: null, error: null, startedAt: 1, expiresAt: 1000, pool: true };
  const logins = new PoolLogins({
    isPool: () => true, now: () => 1, profile: () => undefined, newLogin: async () => ({ id: job.profile, job }),
    startLogin: async () => job, dropLogin: async () => true, cancel: () => true, job: () => job,
    pending: () => ({ created: null, error: null }), submitCode: async () => job,
    browserAvailable: () => true, openBrowser: async () => { opened = true; return browser; },
    browser: () => opened ? browser : null,
  });
  const { server, close } = statusServer(() => { throw new Error("not a status read"); }, () => () => {}, clock, () => ({
    logins, state: async () => ({}), put: async () => ({}),
  }));
  const sockets = new Set<Socket>();
  const ask = async (request: string) => {
    const result = await statusRequest(path, request);
    sockets.add(result.socket);
    return result;
  };
  try {
    server.listen(path);
    await once(server, "listening");
    await logins.start({ id: "active", runtime: "claude" });
    const post = await ask("POST /v1/pool/logins/active/browser HTTP/1.1\r\nHost: station\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    assert.match(post.head, /^HTTP\/1\.1 200 /);
    post.socket.destroy();

    // Legacy client without capability header: no clipboard binding installed.
    const legacy = await ask("GET /v1/pool/logins/active/browser/stream HTTP/1.1\r\nHost: station\r\nConnection: Upgrade\r\nUpgrade: monoid-pool-browser\r\n\r\n");
    assert.match(legacy.head, /^HTTP\/1\.1 101 Switching Protocols/);
    const legacyReader = poolBrowserRead(legacy.read, legacy.carry);
    assert.equal((await legacyReader.next())?.kind, Kind.tabs);
    assert.equal((await legacyReader.next())?.kind, Kind.config);
    assert.equal(legacyView.sent.some((c) => c.method === "Runtime.addBinding"), false);

    // Capable client: clipboard binding installed, unprompted copy ignored, human gesture + copy emits kind 7.
    const cap = await ask(`GET /v1/pool/logins/active/browser/stream HTTP/1.1\r\nHost: station\r\nConnection: Upgrade\r\nUpgrade: monoid-pool-browser\r\n${POOL_BROWSER_CAPS_HEADER}: clipboard\r\n\r\n`);
    assert.match(cap.head, /^HTTP\/1\.1 101 Switching Protocols/);
    const capReader = poolBrowserRead(cap.read, cap.carry);
    await bindingReady.promise;
    const attach = capView.sent.find((c) => c.method === "Runtime.addBinding");
    assert.ok(attach?.sessionId);
    // Unprompted copy before any human gesture must be ignored.
    capView.emit("Runtime.bindingCalled", { name: "__stillfailCopied", payload: "unprompted-ignore" }, attach.sessionId);
    // Send a human click gesture, then trigger copy binding.
    cap.socket.write(poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "pointer", kind: "down", x: 0.5, y: 0.5, buttons: 1 }))));
    while (!capView.sent.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed")) {
      await new Promise((r) => setTimeout(r, 10));
    }
    capView.emit("Runtime.bindingCalled", { name: "__stillfailCopied", payload: "copied-auth-code" }, attach.sessionId);
    for (let frame = await capReader.next(); ; frame = await capReader.next()) {
      assert.ok(frame);
      if (frame.kind === Kind.clipboard) {
        assert.equal(frame.payload.toString("utf8"), "copied-auth-code");
        break;
      }
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    close();
    await logins.close();
    await clock.close();
    browser.detach();
    tabs.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("pool browser skips leading about:blank in navigation history and handles nav errors cleanly", async () => {
  const { cdp, tabs, browser, primary } = await poolFixture();
  try {
    const history = {
      currentIndex: 1,
      entries: [
        { id: 10, url: "about:blank" },
        { id: 11, url: "https://example.com/login" },
      ],
    };
    const navCalls: Array<{ method: string; params: any }> = [];
    let failNav = false;
    cdp.respond = (method, params) => {
      if (method === "Page.getNavigationHistory") return Promise.resolve({ ...history, entries: [...history.entries] });
      if (method === "Page.navigateToHistoryEntry") {
        navCalls.push({ method, params });
        if (failNav) return Promise.reject(new Error("Cannot navigate"));
        const idx = history.entries.findIndex((e) => e.id === params.entryId);
        if (idx >= 0) history.currentIndex = idx;
        return Promise.resolve({});
      }
      if (method === "Page.reload") {
        navCalls.push({ method, params });
        if (failNav) return Promise.reject(new Error("Reload aborted"));
        return Promise.resolve({});
      }
      return undefined;
    };

    // On first real page (index 1 after about:blank), Back must be disabled and navigating back is a no-op.
    let s = await browser.state(primary);
    assert.equal(s?.canBack, false);
    assert.equal(s?.canForward, false);
    await browser.navigate(primary, "back", () => true);
    assert.equal(navCalls.length, 0);

    // Navigate to a second real page: Back becomes enabled and goes to entry 11 (not about:blank).
    history.entries.push({ id: 12, url: "https://example.com/verify" });
    history.currentIndex = 2;
    s = await browser.state(primary);
    assert.equal(s?.canBack, true);
    assert.equal(s?.canForward, false);

    await browser.navigate(primary, "back", () => true);
    assert.deepEqual(navCalls.at(-1), { method: "Page.navigateToHistoryEntry", params: { entryId: 11 } });
    s = await browser.state(primary);
    assert.equal(s?.canBack, false);
    assert.equal(s?.canForward, true);

    await browser.navigate(primary, "forward", () => true);
    assert.deepEqual(navCalls.at(-1), { method: "Page.navigateToHistoryEntry", params: { entryId: 12 } });
    s = await browser.state(primary);
    assert.equal(s?.canBack, true);
    assert.equal(s?.canForward, false);

    // Reload and navigation CDP errors are swallowed without closing the browser.
    failNav = true;
    await browser.navigate(primary, "reload", () => true);
    await browser.navigate(primary, "back", () => true);
    assert.equal(browser.open, true);
  } finally {
    browser.detach();
    tabs.close();
  }
});

test("pool browser tracks main-frame loading and refreshes on main-frame Page.frameNavigated", async () => {
  const { cdp, tabs, browser, primary } = await poolFixture();
  try {
    let changes = 0;
    browser.watch({ changed: () => { changes++; }, ended() {} });
    const sid = `session-${primary}`;

    // Main frame starts loading -> loading = true.
    cdp.emit("Page.frameStartedLoading", { frameId: primary }, sid);
    assert.equal((await browser.state(primary))?.loading, true);

    // Subframe stops loading -> must NOT clear main frame's loading state.
    const beforeSub = changes;
    cdp.emit("Page.frameStoppedLoading", { frameId: "subframe-1" }, sid);
    assert.equal((await browser.state(primary))?.loading, true);
    assert.equal(changes, beforeSub);

    // Subframe frameNavigated -> must NOT trigger refresh; main frame frameNavigated -> triggers refresh.
    cdp.emit("Page.frameNavigated", { frame: { id: "subframe-1", parentId: primary } }, sid);
    assert.equal(changes, beforeSub);
    cdp.emit("Page.frameNavigated", { frame: { id: primary } }, sid);
    assert.equal(changes, beforeSub + 1);

    // Main frame stops loading -> loading = false.
    cdp.emit("Page.frameStoppedLoading", { frameId: primary }, sid);
    assert.equal((await browser.state(primary))?.loading, false);
  } finally {
    browser.detach();
    tabs.close();
  }
});

test("servePoolBrowser decouples ack from slow view.input, coalesces rapid pointer moves, and forwards watchCursor", { timeout: 5000 }, async () => {
  const framesToSend = [
    Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]),
    Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]),
    Buffer.from([0xff, 0xd8, 3, 0xff, 0xd9]),
    Buffer.from([0xff, 0xd8, 4, 0xff, 0xd9]),
  ];
  let frameIdx = 0;
  const firstInputStarted = Promise.withResolvers<void>();
  const unblockFirstInput = Promise.withResolvers<void>();
  const secondInputDone = Promise.withResolvers<void>();
  const receivedInputs: Array<{ t: string; x?: number; y?: number }> = [];
  const cursorHolder: { cb: ((shape: string) => void) | null } = { cb: null };

  const mockView: PoolBrowserView & { watchCursor(cb: (shape: string) => void): () => void } = {
    async next() {
      if (frameIdx < framesToSend.length) {
        const data = framesToSend[frameIdx++]!;
        return { key: true, ts: frameIdx, data };
      }
      return new Promise(() => {});
    },
    reduceFrameSize() {},
    watchClipboard() { return () => {}; },
    watchCursor(cb) {
      cursorHolder.cb = cb;
      return () => { if (cursorHolder.cb === cb) cursorHolder.cb = null; };
    },
    async input(ev) {
      receivedInputs.push(ev.t === "pointer" ? { t: ev.t, x: ev.x, y: ev.y } : { t: ev.t });
      if (receivedInputs.length === 1) {
        firstInputStarted.resolve();
        await unblockFirstInput.promise;
      } else if (receivedInputs.length === 2) {
        secondInputDone.resolve();
      }
    },
    async cursorShape() { return null; },
    close() {},
  };

  const mockBrowser: PoolBrowserLike = {
    open: true,
    async start() { return "tab-1"; },
    tabs() { return { active: "tab-1", tabs: [{ id: "tab-1", host: "", title: "Pool", primary: true }] }; },
    watch() { return () => {}; },
    async openTab() {},
    switchTab() {},
    async closeTab() {},
    async state() { return { tabId: "tab-1", host: "", title: "Pool", canBack: false, canForward: false, loading: false }; },
    async navigate() {},
    async view() { return mockView; },
    close() {},
    detach() {},
  };

  const [client, server] = duplexPair();
  const serving = servePoolBrowser(server, Buffer.alloc(0), mockBrowser, () => true);
  const chunks = client[Symbol.asyncIterator]();
  const reader = poolBrowserRead(async () => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  }, Buffer.alloc(0));

  try {
    // Wait for the initial 2 frames (HELD = 2) to arrive.
    const gotFrames: Buffer[] = [];
    const gotCursors: string[] = [];
    while (gotFrames.length < 2) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.frame) gotFrames.push(f.payload);
      if (f.kind === Kind.cursor) gotCursors.push(JSON.parse(f.payload.toString()).shape);
    }

    // Blast 20 rapid pointer moves followed by 2 acks while the first view.input() is STILL blocked.
    const burst: Buffer[] = [];
    for (let i = 0; i < 20; i++) {
      const pos = Number(((i + 1) / 20).toFixed(2));
      burst.push(poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "pointer", kind: "move", x: pos, y: pos, buttons: 0 }))));
    }
    burst.push(poolBrowserFrame(Kind.ack, Buffer.alloc(0)));
    burst.push(poolBrowserFrame(Kind.ack, Buffer.alloc(0)));
    client.write(Buffer.concat(burst));

    await firstInputStarted.promise;

    // Frames 3 and 4 MUST arrive even though view.input() is still blocked!
    while (gotFrames.length < 4) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.frame) gotFrames.push(f.payload);
      if (f.kind === Kind.cursor) gotCursors.push(JSON.parse(f.payload.toString()).shape);
    }
    assert.deepEqual(gotFrames, framesToSend);

    // Emit a real cursor shape via watchCursor and verify Kind.cursor is forwarded.
    cursorHolder.cb?.("text");
    for (;;) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.cursor) {
        const shape = JSON.parse(f.payload.toString()).shape;
        gotCursors.push(shape);
        if (shape === "text") break;
      }
    }
    assert.ok(gotCursors.includes("text"));

    // Unblock first input and verify the 19 queued moves coalesced into 1 final move (total 2 dispatches).
    unblockFirstInput.resolve();
    await secondInputDone.promise;
    await Promise.resolve();
    assert.equal(receivedInputs.length, 2);
    assert.deepEqual(receivedInputs[0], { t: "pointer", x: 0.05, y: 0.05 });
    assert.deepEqual(receivedInputs[1], { t: "pointer", x: 1, y: 1 });
  } finally {
    unblockFirstInput.resolve();
    client.destroy();
    server.destroy();
    await serving;
  }
});

test("servePoolBrowser keeps input A -> input B -> reload/resize strictly ordered while ack still flows immediately", { timeout: 5000 }, async () => {
  const framesToSend = [
    Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]),
    Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]),
    Buffer.from([0xff, 0xd8, 3, 0xff, 0xd9]),
    Buffer.from([0xff, 0xd8, 4, 0xff, 0xd9]),
  ];
  let frameIdx = 0;
  const inputAStarted = Promise.withResolvers<void>();
  const unblockInputA = Promise.withResolvers<void>();
  const resizeDone = Promise.withResolvers<void>();
  const events: string[] = [];

  const makeView = (label: string): PoolBrowserView => ({
    async next() {
      if (label === "v1" && frameIdx < framesToSend.length) {
        const data = framesToSend[frameIdx++]!;
        return { key: true, ts: frameIdx, data };
      }
      return new Promise(() => {});
    },
    reduceFrameSize() {},
    watchClipboard() { return () => {}; },
    async input(ev) {
      if (ev.t === "text") {
        events.push(`input:${ev.text}`);
        if (ev.text === "A") {
          inputAStarted.resolve();
          await unblockInputA.promise;
        }
      }
    },
    async cursorShape() { return null; },
    close() {},
  });

  let viewCount = 0;
  const mockBrowser: PoolBrowserLike = {
    open: true,
    async start() { return "tab-1"; },
    tabs() { return { active: "tab-1", tabs: [{ id: "tab-1", host: "", title: "Pool", primary: true }] }; },
    watch() { return () => {}; },
    async openTab() {},
    switchTab() {},
    async closeTab() {},
    async state() { return { tabId: "tab-1", host: "", title: "Pool", canBack: true, canForward: false, loading: false }; },
    async navigate(_id, action) {
      events.push(`nav:${action}`);
    },
    async view(_id, fit) {
      viewCount++;
      if (viewCount === 2) {
        events.push(`view:${fit.width}x${fit.height}`);
        resizeDone.resolve();
      }
      return makeView(`v${viewCount}`);
    },
    close() {},
    detach() {},
  };

  const [client, server] = duplexPair();
  const serving = servePoolBrowser(server, Buffer.alloc(0), mockBrowser, () => true);
  const chunks = client[Symbol.asyncIterator]();
  const reader = poolBrowserRead(async () => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  }, Buffer.alloc(0));

  try {
    const gotFrames: Buffer[] = [];
    while (gotFrames.length < 2) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.frame) gotFrames.push(f.payload);
    }

    // Send input A (blocks), input B, nav(reload), resize(800x600), and 2 acks in one burst.
    client.write(Buffer.concat([
      poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "text", text: "A" }))),
      poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "text", text: "B" }))),
      poolBrowserFrame(Kind.nav, Buffer.from(JSON.stringify({ action: "reload" }))),
      poolBrowserFrame(Kind.resize, Buffer.from(JSON.stringify({ width: 800, height: 600, scale: 1 }))),
      poolBrowserFrame(Kind.ack, Buffer.alloc(0)),
      poolBrowserFrame(Kind.ack, Buffer.alloc(0)),
    ]));

    await inputAStarted.promise;

    // Acks must still bypass the queue and deliver frames 3 & 4 while input A is blocked.
    while (gotFrames.length < 4) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.frame) gotFrames.push(f.payload);
    }
    assert.deepEqual(gotFrames, framesToSend);
    // Neither input B nor reload nor resize may have jumped ahead of input A.
    assert.deepEqual(events, ["input:A"]);

    // Unblock input A and verify strict FIFO ordering: A -> B -> reload -> resize.
    unblockInputA.resolve();
    await resizeDone.promise;
    assert.deepEqual(events, ["input:A", "input:B", "nav:reload", "view:800x600"]);
  } finally {
    unblockInputA.resolve();
    client.destroy();
    server.destroy();
    await serving;
  }
});

test("servePoolBrowser delivers inputs queued after resize and switchTab to the new view/tab without dropping", { timeout: 5000 }, async () => {
  const delivered: string[] = [];
  const bothDelivered = Promise.withResolvers<void>();
  let activeTab = "tab-1";
  let onChanged: (() => void) | null = null;

  const makeView = (label: string): PoolBrowserView => ({
    async next() { return new Promise(() => {}); },
    reduceFrameSize() {},
    watchClipboard() { return () => {}; },
    async input(ev) {
      if (ev.t === "text") {
        delivered.push(`${label}:${ev.text}`);
        if (delivered.length === 2) bothDelivered.resolve();
      }
    },
    async cursorShape() { return null; },
    close() {},
  });

  const mockBrowser: PoolBrowserLike = {
    open: true,
    async start() { return "tab-1"; },
    tabs() {
      return {
        active: activeTab,
        tabs: [
          { id: "tab-1", host: "", title: "One", primary: true },
          { id: "tab-2", host: "", title: "Two", primary: false },
        ],
      };
    },
    watch(events) {
      onChanged = events.changed;
      return () => { onChanged = null; };
    },
    async openTab() {},
    switchTab(tabId) {
      activeTab = tabId;
      onChanged?.();
    },
    async closeTab() {},
    async state(id) { return { tabId: id, host: "", title: id, canBack: false, canForward: false, loading: false }; },
    async navigate() {},
    async view(id, fit) { return makeView(`${id}@${fit.width}x${fit.height}`); },
    close() {},
    detach() {},
  };

  const [client, server] = duplexPair();
  const serving = servePoolBrowser(server, Buffer.alloc(0), mockBrowser, () => true);
  const chunks = client[Symbol.asyncIterator]();
  const reader = poolBrowserRead(async () => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  }, Buffer.alloc(0));

  try {
    // Wait until initial view/state is established.
    for (;;) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.state) break;
    }

    // Burst [resize(800x600), input("after-resize"), switchTab("tab-2"), input("after-switch")] together.
    client.write(Buffer.concat([
      poolBrowserFrame(Kind.resize, Buffer.from(JSON.stringify({ width: 800, height: 600, scale: 1 }))),
      poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "text", text: "after-resize" }))),
      poolBrowserFrame(Kind.tab, Buffer.from(JSON.stringify({ action: "switch", tabId: "tab-2" }))),
      poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "text", text: "after-switch" }))),
    ]));

    await bothDelivered.promise;
    assert.deepEqual(delivered, [
      "tab-1@800x600:after-resize",
      "tab-2@800x600:after-switch",
    ]);
  } finally {
    client.destroy();
    server.destroy();
    await serving;
  }
});

test("servePoolBrowser + X11PoolView cancels in-flight paste on disconnect (Ctrl down -> Ctrl up -> close, zero KeyV)", { timeout: 5000 }, async () => {
  const makeFakeChild = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      stdin,
      stdout,
      stderr: null,
      pid: 42440,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      kill() {
        if (!this.killed) {
          this.killed = true;
          this.exitCode = 0;
          emitter.emit("close", 0, null);
        }
        return true;
      },
    }) as unknown as ChildProcess;
    return { child, stdin, stdout, emitter };
  };

  const native = makeFakeChild();
  const xclipProc = makeFakeChild();
  const xclipStarted = Promise.withResolvers<void>();
  const viewClosed = Promise.withResolvers<void>();
  const events: string[] = [];

  let inBuf = Buffer.alloc(0);
  let sawHandshake = false;
  native.stdin.on("data", (chunk: Buffer) => {
    inBuf = Buffer.concat([inBuf, chunk]);
    if (!sawHandshake) {
      const nl = inBuf.indexOf(0x0a);
      if (nl < 0) return;
      sawHandshake = true;
      inBuf = inBuf.subarray(nl + 1);
      native.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg" }))));
    }
    while (inBuf.length >= 5) {
      const kind = inBuf[0]!;
      const len = inBuf.readUInt32BE(1);
      if (inBuf.length < 5 + len) break;
      const body = inBuf.subarray(5, 5 + len);
      inBuf = inBuf.subarray(5 + len);
      if (kind === 3) {
        const op = JSON.parse(body.toString("utf8"));
        if (op.op === "key") events.push(`key:${op.evdev}:${op.down ? "down" : "up"}`);
      }
    }
  });

  const viewHolder: { view: X11PoolView | null } = { view: null };
  const mockBrowser: PoolBrowserLike = {
    open: true,
    async start() { return "tab-1"; },
    tabs() { return { active: "tab-1", tabs: [{ id: "tab-1", host: "", title: "Pool", primary: true }] }; },
    watch() { return () => {}; },
    async openTab() {},
    switchTab() {},
    async closeTab() {},
    async state() { return { tabId: "tab-1", host: "", title: "Pool", canBack: false, canForward: false, loading: false }; },
    async navigate() {},
    async view() {
      viewHolder.view = new X11PoolView({
        env: { PATH: "/usr/bin", DISPLAY: ":112" },
        display: ":112",
        xauthority: "/tmp/run/xauth",
        screen: { width: 1280, height: 900 },
        outSize: { width: 1280, height: 900 },
        now: () => 1000,
        used: () => {},
        onClose: () => {
          events.push("close");
          viewClosed.resolve();
        },
        screenLinuxBinary: "/fake/stillfail-screen-linux",
        startScreenLinux: () => native.child,
        spawnXclip: () => {
          xclipStarted.resolve();
          return xclipProc.child;
        },
      });
      return viewHolder.view;
    },
    close() {},
    detach() {},
  };

  const [client, server] = duplexPair();
  const serving = servePoolBrowser(server, Buffer.alloc(0), mockBrowser, () => true);
  const chunks = client[Symbol.asyncIterator]();
  const reader = poolBrowserRead(async () => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  }, Buffer.alloc(0));

  try {
    for (;;) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.state) break;
    }

    // Hold Ctrl (evdev 29) and start paste; disconnect while xclip is still running, then let xclip exit 0.
    client.write(Buffer.concat([
      poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "key", kind: "down", key: "Control", code: "ControlLeft", mods: 2 }))),
      poolBrowserFrame(Kind.paste, Buffer.from("secret-otp")),
    ]));
    await xclipStarted.promise;
    client.destroy();
    await serving;
    xclipProc.emitter.emit("exit", 0, null);
    await viewClosed.promise;

    assert.equal(events.includes("key:47:down"), false, "must never send KeyV down after disconnect");
    assert.equal(events.includes("key:47:up"), false, "must never send KeyV up after disconnect");
    assert.deepEqual(events, ["key:29:down", "key:29:up", "close"]);
  } finally {
    client.destroy();
    server.destroy();
    await serving;
    viewHolder.view?.close();
  }
});

test("servePoolBrowser fails closed on non-hover queue overflow instead of silently dropping Shift key-up", { timeout: 5000 }, async () => {
  const shiftDownStarted = Promise.withResolvers<void>();
  const unblockShiftDown = Promise.withResolvers<void>();
  const shiftReleased = Promise.withResolvers<void>();
  const seenKeys: string[] = [];

  const mockView: PoolBrowserView = {
    async next() { return new Promise(() => {}); },
    reduceFrameSize() {},
    watchClipboard() { return () => {}; },
    async input(ev) {
      if (ev.t === "key") {
        seenKeys.push(`${ev.code}:${ev.kind}`);
        if (ev.code === "ShiftLeft" && ev.kind === "down") {
          shiftDownStarted.resolve();
          await unblockShiftDown.promise;
        }
        if (ev.code === "ShiftLeft" && ev.kind === "up") {
          shiftReleased.resolve();
        }
      }
    },
    async cursorShape() { return null; },
    close() {},
  };

  const mockBrowser: PoolBrowserLike = {
    open: true,
    async start() { return "tab-1"; },
    tabs() { return { active: "tab-1", tabs: [{ id: "tab-1", host: "", title: "Pool", primary: true }] }; },
    watch() { return () => {}; },
    async openTab() {},
    switchTab() {},
    async closeTab() {},
    async state() { return { tabId: "tab-1", host: "", title: "Pool", canBack: false, canForward: false, loading: false }; },
    async navigate() {},
    async view() { return mockView; },
    close() {},
    detach() {},
  };

  const [client, server] = duplexPair();
  const serving = servePoolBrowser(server, Buffer.alloc(0), mockBrowser, () => true);
  const chunks = client[Symbol.asyncIterator]();
  const reader = poolBrowserRead(async () => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  }, Buffer.alloc(0));

  try {
    for (;;) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.state) break;
    }

    // Send ShiftDown (blocks), then ShiftUp + 256 text events + Ack to overflow the 256-slot action queue.
    const burst: Buffer[] = [
      poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "key", kind: "down", key: "Shift", code: "ShiftLeft", mods: 8 }))),
      poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "key", kind: "up", key: "Shift", code: "ShiftLeft", mods: 0 }))),
    ];
    for (let i = 0; i < 256; i++) {
      burst.push(poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "text", text: "x" }))));
    }
    burst.push(poolBrowserFrame(Kind.ack, Buffer.alloc(0)));
    client.write(Buffer.concat(burst));

    await shiftDownStarted.promise;

    // Stream must fail closed with reason "error" rather than silently dropping ShiftUp.
    let endedReason = "";
    for (;;) {
      const f = await reader.next();
      assert.ok(f);
      if (f.kind === Kind.ended) {
        endedReason = JSON.parse(f.payload.toString()).reason;
        break;
      }
    }
    assert.equal(endedReason, "error");

    unblockShiftDown.resolve();
    await shiftReleased.promise;
    assert.ok(seenKeys.includes("ShiftLeft:down"));
    assert.ok(seenKeys.includes("ShiftLeft:up"), "ShiftLeft must be released on fail-closed overflow");
  } finally {
    unblockShiftDown.resolve();
    client.destroy();
    server.destroy();
    await serving;
  }
});
