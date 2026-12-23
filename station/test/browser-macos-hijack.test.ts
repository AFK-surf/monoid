// macOS station Chrome LaunchServices hijack defenses: non-default Chromium selection, empty headless idle shutdown,
// and interception/forwarding of unsolicited external links delivered into the station's headless Chrome.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { IDLE_MS, MACOS_EMPTY_IDLE_MS, StationBrowser } from "../src/browser/browser.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import type { ChromeHost, Running } from "../src/browser/chrome.ts";
import { externalOpenErrorFields, externalWebUrl, forwardMacosExternalUrl, isDefaultBrowserContext, macosAppBundleOf } from "../src/browser/macos-external.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { macBrowserBundleIdOf, orderMacBrowserPaths, parseMacDefaultBrowserBundleId } from "../src/platform/unix.ts";
import { makeScreens, type ScreenSource } from "../src/screens/source.ts";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "browser-macos-"));
  dirs.push(d);
  return d;
};
const scopes: Scope.Closeable[] = [];
after(async () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  for (const s of scopes) await Effect.runPromise(Scope.close(s, Exit.void));
});

const turn = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const makeClock = () => {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const c = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return {
    clock: c,
    adjust: async (ms: number) => {
      await Effect.runPromise(c.adjust(ms));
      await turn();
    },
  };
};

const connectOnce = (primary: FakeCdp) => {
  let first = true;
  return async () => {
    if (first) {
      first = false;
      return primary;
    }
    return new FakeCdp();
  };
};

class FakeCdp implements Cdp {
  sent: { method: string; params: any; sessionId?: string }[] = [];
  answers: Record<string, (params: any) => any> = {};
  #listeners = new Set<(e: CdpEvent) => void>();
  #end!: () => void;
  closed = new Promise<void>((r) => (this.#end = r));
  gone = false;
  async send(method: string, params: object = {}, sessionId?: string) {
    if (this.gone) throw new Error("closed");
    this.sent.push({ method, params, sessionId });
    return this.answers[method]?.(params) ?? {};
  }
  on(listener: (e: CdpEvent) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  emit(method: string, params: any, sessionId?: string) {
    for (const l of [...this.#listeners]) l({ method, params, sessionId });
  }
  close() {
    this.gone = true;
    this.#end();
  }
  of(method: string) {
    return this.sent.filter((s) => s.method === method);
  }
}

test("parseMacDefaultBrowserBundleId prefers https over http and latest modification date", () => {
  const json = JSON.stringify({
    LSHandlers: [
      { LSHandlerURLScheme: "http", LSHandlerRoleAll: "org.mozilla.firefox", LSHandlerModificationDate: 100 },
      { LSHandlerURLScheme: "https", LSHandlerRoleAll: "com.apple.Safari", LSHandlerModificationDate: 200 },
      { LSHandlerURLScheme: "https", LSHandlerRoleAll: "com.google.Chrome", LSHandlerModificationDate: 300 },
    ],
  });
  assert.equal(parseMacDefaultBrowserBundleId(json), "com.google.chrome");

  const httpOnly = JSON.stringify({
    LSHandlers: [{ LSHandlerURLScheme: "http", LSHandlerRoleViewer: "com.microsoft.edgemac" }],
  });
  assert.equal(parseMacDefaultBrowserBundleId(httpOnly), "com.microsoft.edgemac");

  assert.equal(parseMacDefaultBrowserBundleId(JSON.stringify({ LSHandlers: [] })), null);
  assert.equal(parseMacDefaultBrowserBundleId("not json"), null);
});

test("orderMacBrowserPaths demotes the person's default browser and keeps it as fallback", () => {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const cft = "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const chromium = "/Applications/Chromium.app/Contents/MacOS/Chromium";
  const canary = "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary";
  const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";

  assert.equal(macBrowserBundleIdOf(chrome), "com.google.chrome");
  assert.equal(macBrowserBundleIdOf(cft), "com.google.chrome.for.testing");
  assert.equal(macBrowserBundleIdOf(canary), "com.google.chrome.canary");
  assert.equal(macBrowserBundleIdOf("/usr/bin/google-chrome"), null);

  // Default is Chrome: non-default Chromium browsers move ahead of Chrome.
  assert.deepEqual(orderMacBrowserPaths([chrome, chromium, canary, edge], "com.google.chrome"), [chromium, canary, edge, chrome]);
  // Only Chrome installed: still returned as fallback.
  assert.deepEqual(orderMacBrowserPaths([chrome], "com.google.chrome"), [chrome]);
  // Default is Safari: order is unchanged.
  assert.deepEqual(orderMacBrowserPaths([chrome, chromium, edge], "com.apple.safari"), [chrome, chromium, edge]);
  // Default is Edge: Chrome and Chromium stay ahead of Edge.
  assert.deepEqual(orderMacBrowserPaths([edge, chrome, chromium], "com.microsoft.edgemac"), [chrome, chromium, edge]);
});

test("macosAppBundleOf, externalWebUrl, and isDefaultBrowserContext validate strictly", () => {
  assert.equal(macosAppBundleOf("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), "/Applications/Google Chrome.app");
  assert.equal(macosAppBundleOf("/Users/u/Applications/Chromium.app/Contents/MacOS/Chromium"), "/Users/u/Applications/Chromium.app");
  assert.equal(macosAppBundleOf("/usr/bin/google-chrome"), null);

  assert.equal(externalWebUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(externalWebUrl("http://localhost:3000/cb"), "http://localhost:3000/cb");
  for (const bad of ["", "about:blank", "chrome://newtab/", "file:///etc/hosts", "mailto:a@b.c", "javascript:alert(1)", "--headless", "https:", "https://a\nb", "https://user:pass@example.com/", "https://user@example.com/"]) {
    assert.equal(externalWebUrl(bad), null, JSON.stringify(bad));
  }

  assert.equal(isDefaultBrowserContext(undefined, "def"), true);
  assert.equal(isDefaultBrowserContext("", "def"), true);
  assert.equal(isDefaultBrowserContext("def", "def"), true);
  assert.equal(isDefaultBrowserContext("chat-ctx", "def"), false);
  assert.equal(isDefaultBrowserContext("chat-ctx", null), false);
});

test("macOS headless Chrome intercepts and forwards unsolicited default-context links without polluting Screens", async () => {
  const cdp = new FakeCdp();
  const defaultCtx = "DEFAULT_CTX";
  const chatCtx = "CHAT_CTX";
  let nextId = 0;
  cdp.answers["Target.getBrowserContexts"] = () => ({ browserContextIds: [chatCtx], defaultBrowserContextId: defaultCtx });
  cdp.answers["Target.setDiscoverTargets"] = () => {
    // Pre-existing startup tab already present before ready: must never be forwarded.
    cdp.emit("Target.targetCreated", { targetInfo: { targetId: "startup-1", type: "page", url: "https://restored.example/", browserContextId: defaultCtx } });
    return {};
  };
  cdp.answers["Target.createTarget"] = ({ url, browserContextId }: any) => {
    const id = `created-${++nextId}`;
    cdp.emit("Target.targetCreated", { targetInfo: { targetId: id, type: "page", url, browserContextId: browserContextId ?? defaultCtx } });
    return { targetId: id };
  };

  const running: Running = {
    pid: 1234,
    started: 100,
    port: 9222,
    ws: "ws://127.0.0.1:9222/devtools/browser/test",
    binary: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    userAgent: "Chrome/159",
  };
  const chrome: ChromeHost = {
    find: async () => null,
    launch: async () => running,
    kill: async () => {},
    connect: connectOnce(cdp),
  };
  const screens = makeScreens();
  const forwarded: Array<[string, string]> = [];
  const { clock } = makeClock();
  const browser = new StationBrowser({
    dir: scratch(),
    chrome,
    screens,
    clock,
    isMacos: true,
    contextOwner: (ctx) => (ctx === chatCtx ? "chat:1" : undefined),
    forwardExternalUrl: (app, url) => forwarded.push([app, url]),
  });

  await browser.endpoint();
  assert.deepEqual(forwarded, [], "startup targets are never forwarded");

  // 1. Unsolicited external link arriving directly on Target.targetCreated in default context.
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "ext-1", type: "page", url: "https://slack.example/thread/1", browserContextId: defaultCtx },
  });
  await turn();
  assert.deepEqual(forwarded, [["/Applications/Google Chrome.app", "https://slack.example/thread/1"]]);
  assert.ok(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "ext-1"));
  assert.equal(browser.hasTab("ext-1"), false);

  // 2. Unsolicited external link arriving blank first, then populated on Target.targetInfoChanged.
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "ext-2", type: "page", url: "about:blank", browserContextId: defaultCtx },
  });
  await turn();
  assert.equal(forwarded.length, 1);
  cdp.emit("Target.targetInfoChanged", {
    targetInfo: { targetId: "ext-2", type: "page", url: "https://docs.example/page", browserContextId: defaultCtx },
  });
  await turn();
  assert.deepEqual(forwarded, [
    ["/Applications/Google Chrome.app", "https://slack.example/thread/1"],
    ["/Applications/Google Chrome.app", "https://docs.example/page"],
  ]);
  assert.ok(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "ext-2"));
  assert.equal(browser.hasTab("ext-2"), false);

  // 3. Isolated chat context target is never forwarded.
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "chat-tab-1", type: "page", url: "https://chat.example/", browserContextId: chatCtx },
  });
  await turn();
  assert.equal(forwarded.length, 2);
  assert.equal(browser.hasTab("chat-tab-1"), true);

  // 4. Popup with openerId in default context is never forwarded.
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "popup-1", type: "page", url: "https://oauth.example/", openerId: "startup-1", browserContextId: defaultCtx },
  });
  await turn();
  assert.equal(forwarded.length, 2);
  assert.equal(browser.hasTab("popup-1"), true);

  // 5. Station's own openTab and openUserTab in default context are never forwarded.
  const ownTab = await browser.openTab("https://station-own.example/");
  assert.equal(browser.hasTab(ownTab), true);
  await browser.openUserTab("https://user-tab.example/");
  await turn();
  assert.equal(forwarded.length, 2);

  await browser.close();
});

test("macOS headless Chrome does not forward links when headful or on Linux", async () => {
  for (const mode of [{ isMacos: true, headless: false }, { isMacos: false, headless: true }]) {
    const cdp = new FakeCdp();
    cdp.answers["Target.getBrowserContexts"] = () => ({ browserContextIds: [], defaultBrowserContextId: "DEF" });
    const running: Running = {
      pid: 1, started: 1, port: 9222, ws: "ws://127.0.0.1:9222/devtools/browser/t",
      binary: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      headless: mode.headless, userAgent: "Chrome/159",
    };
    const forwarded: Array<[string, string]> = [];
    const browser = new StationBrowser({
      dir: scratch(),
      chrome: { find: async () => null, launch: async () => running, kill: async () => {}, connect: connectOnce(cdp) },
      clock: makeClock().clock,
      isMacos: mode.isMacos,
      forwardExternalUrl: (app, url) => forwarded.push([app, url]),
    });
    await browser.endpoint();
    cdp.emit("Target.targetCreated", {
      targetInfo: { targetId: "t-1", type: "page", url: "https://example.com/", browserContextId: "DEF" },
    });
    await turn();
    assert.deepEqual(forwarded, []);
    assert.equal(browser.hasTab("t-1"), true);
    await browser.close();
  }
});

test("macOS empty headless Chrome closes after MACOS_EMPTY_IDLE_MS while active contexts keep full IDLE_MS", async () => {
  const cdp = new FakeCdp();
  const running: Running = {
    pid: 42, started: 1, port: 9222, ws: "ws://127.0.0.1:9222/devtools/browser/idle",
    binary: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true, userAgent: "Chrome/159",
  };
  let killed = 0;
  let activeContexts = true;
  const { clock, adjust } = makeClock();
  const browser = new StationBrowser({
    dir: scratch(),
    chrome: {
      find: async () => null,
      launch: async () => running,
      kill: async () => { killed++; },
      connect: connectOnce(cdp),
    },
    clock,
    isMacos: true,
    hasActiveContexts: () => activeContexts,
  });

  await browser.endpoint();
  assert.equal(browser.status().running, true);

  // While a chat context is active, advancing past MACOS_EMPTY_IDLE_MS keeps Chrome alive.
  await adjust(MACOS_EMPTY_IDLE_MS + 1000);
  assert.equal(browser.status().running, true);
  assert.equal(killed, 0);

  // Once the last chat context is gone and idle is rechecked, Chrome exits once MACOS_EMPTY_IDLE_MS has elapsed.
  activeContexts = false;
  browser.recheckIdle();
  await adjust(1000);
  assert.equal(browser.status().running, false);
  assert.equal(killed, 1);
  assert.ok(MACOS_EMPTY_IDLE_MS < IDLE_MS);
  await browser.close();
});

test("macOS empty headless Chrome treats startup about:blank and chrome://newtab/ as idle while keeping real tabs alive", async () => {
  const mkBrowser = async (startupUrl: string) => {
    const cdp = new FakeCdp();
    cdp.answers["Target.setDiscoverTargets"] = () => {
      cdp.emit("Target.targetCreated", { targetInfo: { targetId: "startup-tab", type: "page", url: startupUrl, browserContextId: "DEF" } });
      return {};
    };
    let killed = 0;
    const { clock, adjust } = makeClock();
    const browser = new StationBrowser({
      dir: scratch(),
      chrome: {
        find: async () => null,
        launch: async () => ({
          pid: 55, started: 1, port: 9222, ws: "ws://127.0.0.1:9222/devtools/browser/startup",
          binary: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          headless: true, userAgent: "Chrome/158",
        }),
        kill: async () => { killed++; },
        connect: connectOnce(cdp),
      },
      clock,
      isMacos: true,
    });
    await browser.endpoint();
    return { browser, cdp, adjust, killed: () => killed };
  };

  for (const placeholder of ["about:blank", "chrome://newtab/"]) {
    const s = await mkBrowser(placeholder);
    await s.adjust(MACOS_EMPTY_IDLE_MS + 1000);
    assert.equal(s.browser.status().running, false, `${placeholder} should exit after MACOS_EMPTY_IDLE_MS`);
    assert.equal(s.killed(), 1);
    await s.browser.close();
  }

  const restored = await mkBrowser("https://restored.example/");
  await restored.adjust(MACOS_EMPTY_IDLE_MS + 1000);
  assert.equal(restored.browser.status().running, true, "restored real page keeps IDLE_MS");
  assert.equal(restored.killed(), 0);
  await restored.browser.close();

  const navigated = await mkBrowser("chrome://newtab/");
  navigated.cdp.emit("Target.targetInfoChanged", {
    targetInfo: { targetId: "startup-tab", type: "page", url: "https://opened.example/", browserContextId: "DEF" },
  });
  await turn();
  await navigated.adjust(MACOS_EMPTY_IDLE_MS + 1000);
  assert.equal(navigated.browser.status().running, true, "navigated startup tab keeps IDLE_MS");
  assert.equal(navigated.killed(), 0);
  await navigated.browser.close();
});

test("macOS headless Chrome matches Target.createTarget by ID so concurrent external links are forwarded instead of published", async () => {
  const cdp = new FakeCdp();
  const defaultCtx = "DEFAULT_CTX";
  cdp.answers["Target.getBrowserContexts"] = () => ({ browserContextIds: [], defaultBrowserContextId: defaultCtx });
  const pendingCreates: Array<{ resolve: (v: any) => void; reject: (e: Error) => void }> = [];
  cdp.answers["Target.createTarget"] = () =>
    new Promise((resolve, reject) => {
      pendingCreates.push({ resolve, reject });
    });

  const innerScreens = makeScreens();
  const published = new Map<string, ScreenSource>();
  const screens = {
    list: () => innerScreens.list(),
    get: (id: string) => innerScreens.get(id),
    watch: (listener: (sources: ScreenSource[]) => void) => innerScreens.watch(listener),
    changed: () => innerScreens.changed?.(),
    add(source: ScreenSource) {
      const rm = innerScreens.add(source);
      published.set(source.id, source);
      return () => {
        published.delete(source.id);
        rm();
      };
    },
  };
  const forwarded: Array<[string, string]> = [];
  const browser = new StationBrowser({
    dir: scratch(),
    chrome: {
      find: async () => null,
      launch: async () => ({
        pid: 77, started: 1, port: 9222, ws: "ws://127.0.0.1:9222/devtools/browser/race",
        binary: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        headless: true, userAgent: "Chrome/159",
      }),
      kill: async () => {},
      connect: connectOnce(cdp),
    },
    screens,
    clock: makeClock().clock,
    isMacos: true,
    forwardExternalUrl: (app, url) => forwarded.push([app, url]),
  });

  await browser.endpoint();

  // 1. Concurrent Slack links during openTab's in-flight Target.createTarget.
  const openOwn = browser.openTab("https://station-own.example/");
  await turn();
  assert.equal(pendingCreates.length, 1);

  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "ext-race", type: "page", url: "https://slack.example/race", browserContextId: defaultCtx },
  });
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "ext-race-blank", type: "page", url: "about:blank", browserContextId: defaultCtx },
  });
  cdp.emit("Target.targetInfoChanged", {
    targetInfo: { targetId: "ext-race-blank", type: "page", url: "https://slack.example/race2", browserContextId: defaultCtx },
  });
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "ext-gone", type: "page", url: "https://slack.example/gone", browserContextId: defaultCtx },
  });
  cdp.emit("Target.targetDestroyed", { targetId: "ext-gone" });
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "created-1", type: "page", url: "about:blank", browserContextId: defaultCtx },
  });
  await turn();
  assert.equal(forwarded.length, 0, "ambiguous targets wait until createTarget returns");
  assert.equal(published.has("browser:ext-race"), false);
  assert.equal(published.has("browser:ext-race-blank"), false);

  pendingCreates.shift()!.resolve({ targetId: "created-1" });
  assert.equal(await openOwn, "created-1");
  await turn();
  assert.deepEqual(forwarded, [
    ["/Applications/Google Chrome.app", "https://slack.example/race"],
    ["/Applications/Google Chrome.app", "https://slack.example/race2"],
  ]);
  assert.equal(published.has("browser:ext-race"), false);
  assert.equal(published.has("browser:ext-race-blank"), false);
  assert.equal(published.has("browser:ext-gone"), false);
  assert.equal(published.has("browser:created-1"), true);
  assert.equal(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "ext-race"), true);
  assert.equal(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "ext-race-blank"), true);
  assert.equal(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "ext-gone"), false);
  assert.equal(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "created-1"), false);

  // 2. Concurrent Slack link during openUserTab must not be stolen by UserTabs.#claiming.
  const openUser = browser.openUserTab("https://user.example/");
  await turn();
  assert.equal(pendingCreates.length, 1);
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "ext-user-race", type: "page", url: "https://slack.example/user-race", browserContextId: defaultCtx },
  });
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "created-user-1", type: "page", url: "https://user.example/", browserContextId: defaultCtx },
  });
  await turn();
  pendingCreates.shift()!.resolve({ targetId: "created-user-1" });
  const userScreenId = await openUser;
  await turn();
  assert.equal(forwarded.length, 3);
  assert.deepEqual(forwarded[2], ["/Applications/Google Chrome.app", "https://slack.example/user-race"]);
  assert.equal(published.has("browser:ext-user-race"), false);
  assert.equal(published.has(userScreenId), true);
  assert.equal(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "ext-user-race"), true);

  // 3. Rejected Target.createTarget still drains and forwards deferred external targets.
  const failingOpen = browser.openTab("https://failing.example/");
  await turn();
  cdp.emit("Target.targetCreated", {
    targetInfo: { targetId: "ext-reject-race", type: "page", url: "https://slack.example/reject", browserContextId: defaultCtx },
  });
  await turn();
  pendingCreates.shift()!.reject(new Error("createTarget failed"));
  await assert.rejects(failingOpen, /createTarget failed/);
  await turn();
  assert.equal(forwarded.length, 4);
  assert.deepEqual(forwarded[3], ["/Applications/Google Chrome.app", "https://slack.example/reject"]);
  assert.equal(cdp.of("Target.closeTarget").some((c) => c.params.targetId === "ext-reject-race"), true);

  await browser.close();
});

test("forwardMacosExternalUrl logs safe error metadata without leaking URL query tokens", () => {
  const secretUrl = "https://oauth.example/callback?code=SECRET_CODE_VALUE&state=XYZ";
  const err = Object.assign(
    new Error(`Command failed: /usr/bin/open -n -a /Applications/Google Chrome.app --args ${secretUrl}`),
    { cmd: `/usr/bin/open --args ${secretUrl}`, code: 1, signal: "SIGTERM" as NodeJS.Signals, killed: true },
  );
  assert.deepEqual(externalOpenErrorFields(err), { code: 1, signal: "SIGTERM", killed: true });

  const lines: Line[] = [];
  hearLines((line) => lines.push(line));
  try {
    forwardMacosExternalUrl("/Applications/Google Chrome.app", secretUrl, (_file, _args, _opts, cb) => {
      cb(err);
    });
  } finally {
    hearLines(null);
  }
  const dump = JSON.stringify(lines);
  assert.ok(dump.includes("oauth.example"), "logs host");
  assert.ok(dump.includes("\"code\":1"), "logs exit code");
  assert.ok(dump.includes("\"signal\":\"SIGTERM\""), "logs signal");
  assert.ok(dump.includes("\"killed\":true"), "logs killed flag");
  assert.equal(dump.includes("SECRET_CODE_VALUE"), false, "never leaks OAuth code");
  assert.equal(dump.includes(secretUrl), false, "never leaks full URL");
  assert.equal(dump.includes("code="), false, "never leaks query string");
});
