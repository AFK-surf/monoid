// Isolated login browser context sibling tabs (`POST /screens/browser` with `from`):
// sibling tabs stay in the same isolated BrowserContext, never fall back to the default profile,
// reject cross-workspace / non-login / ended / read-only requests fail-closed, and respect
// child-close vs primary-close lifecycle.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Admin } from "../src/api/admin.ts";
import { StationBrowser } from "../src/browser/browser.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import type { ChromeHost, Running } from "../src/browser/chrome.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import { ScreenHub } from "../src/screens/hub.ts";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "login-tab-ctx-"));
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

function fakeChrome() {
  const made: FakeCdp[] = [];
  const targets = new Map<string, { targetId: string; type: string; title: string; url: string; browserContextId?: string }>();
  let n = 0;
  let targetSeq = 0;
  const running = (): Running => ({
    pid: 200 + n,
    started: 0,
    port: 9310,
    ws: `ws://127.0.0.1:9310/devtools/browser/${n}`,
    binary: "chrome",
    headless: false,
    userAgent: "UA",
  });
  const host: ChromeHost = {
    async find() {
      return null;
    },
    async launch() {
      n++;
      return running();
    },
    async kill() {},
    async connect() {
      const c = new FakeCdp();
      c.answers["Browser.close"] = () => {
        queueMicrotask(() => c.close());
        return {};
      };
      c.answers["Target.createBrowserContext"] = () => ({
        browserContextId: `CTX-${c.of("Target.createBrowserContext").length}`,
      });
      c.answers["Target.createTarget"] = (p) => {
        targetSeq++;
        const targetId = String(targetSeq).padStart(32, "a");
        const info = {
          targetId,
          type: "page",
          title: "",
          url: p.url,
          attached: false,
          ...(p.browserContextId ? { browserContextId: p.browserContextId } : {}),
        };
        targets.set(targetId, info);
        setImmediate(() => c.emit("Target.targetCreated", { targetInfo: info }));
        return { targetId };
      };
      c.answers["Target.closeTarget"] = (p) => {
        const id = p.targetId as string;
        targets.delete(id);
        setImmediate(() => c.emit("Target.targetDestroyed", { targetId: id }));
        return { success: true };
      };
      c.answers["Target.disposeBrowserContext"] = (p) => {
        const ctx = p.browserContextId as string;
        for (const [tid, info] of [...targets.entries()]) {
          if (info.browserContextId === ctx) {
            targets.delete(tid);
            setImmediate(() => c.emit("Target.targetDestroyed", { targetId: tid }));
          }
        }
        return {};
      };
      c.answers["Target.attachToTarget"] = (p) => ({ sessionId: `S-${p.targetId}` });
      c.answers["Storage.getCookies"] = () => ({ cookies: [] });
      made.push(c);
      return c;
    },
  };
  return { host, made, targets };
}

function makeClock(): Clock.Clock {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  return Effect.runSync(Scope.provide(TestClock.make(), scope)) as Clock.Clock;
}

test("POST /screens/browser with `from` opens sibling tabs in the same isolated login context and fails closed otherwise", async () => {
  const chrome = fakeChrome();
  const c = makeClock();
  const dir = scratch();
  const homeWs1 = join(dir, "homes", "ws1-login");
  mkdirSync(homeWs1, { recursive: true });
  const stateFile = join(homeWs1, ".stillfail-login-state.json");

  const hub = new ScreenHub();
  const browser = new StationBrowser({ later: () => () => {}, dir, chrome: chrome.host, clock: c, screens: hub });
  await browser.endpoint();
  const cdp = chrome.made[0]!;

  // Open an isolated login tab owned by workspace "ws-1".
  const loginTargetId = await browser.openTab("https://login.example.com/start", {
    stateFile: () => stateFile,
    workspace: "ws-1",
  });
  await turn();

  const loginScreen = `browser:${loginTargetId}`;
  const initialCreates = cdp.of("Target.createTarget");
  assert.equal(initialCreates.length, 1);
  const loginCtx = initialCreates[0]!.params.browserContextId as string;
  assert.ok(loginCtx, "login tab must have an isolated browserContextId");

  // Also open a normal default-profile user tab to verify `from` refuses non-login tabs.
  const userScreen = await browser.openUserTab("https://docs.example.com");
  await turn();

  const admin = new Admin({ names: new Map(), read: async () => "{}", data: dir } as any, { screens: hub, clock: c });
  const memberWs1: Viewer = { sub: "u1", email: "lin@example.com", name: "Lin", role: "admin", workspace: "ws-1", device: "d1" };
  const memberWs2: Viewer = { sub: "u2", email: "other@example.com", name: "Other", role: "admin", workspace: "ws-2", device: "d2" };
  const viewerWs1: Viewer = { sub: "v1", email: "viewer@example.com", name: "Viewer", role: "viewer", workspace: "ws-1", device: "d3" };

  const req = (method: string, path: string, body?: object, who: Viewer = memberWs1) =>
    admin.handle({
      method,
      path,
      query: [],
      search: "",
      headers: { "accept-language": "en" },
      body: Buffer.from(body ? JSON.stringify(body) : ""),
      viewer: who,
      lang: "en",
    });

  const parseBody = (res: { body: unknown }): { screen: string } => {
    assert.ok(Buffer.isBuffer(res.body), "expected buffered JSON response body");
    return JSON.parse(res.body.toString("utf8")) as { screen: string };
  };

  // 1. Opening a sibling tab from the login tab (including whitespace-padded `from`) shares the exact same isolated browserContextId.
  const openRes = await req("POST", "/screens/browser", { url: "", from: `  ${loginScreen}  ` }, memberWs1);
  assert.equal(openRes.status, 200);
  const siblingScreen = parseBody(openRes).screen;
  assert.ok(siblingScreen.startsWith("browser:") && siblingScreen !== loginScreen);
  await turn();

  const siblingCreate = cdp.of("Target.createTarget").at(-1)!;
  assert.equal(siblingCreate.params.browserContextId, loginCtx, "sibling tab must stay in the isolated login context");
  assert.equal(siblingCreate.params.url, "about:blank");

  // 2. Opening a second sibling from the first sibling also stays in the same isolated login context.
  const openRes2 = await req("POST", "/screens/browser", { url: "https://login.example.com/magic?token=abc", from: siblingScreen }, memberWs1);
  assert.equal(openRes2.status, 200);
  const siblingScreen2 = parseBody(openRes2).screen;
  await turn();
  const siblingCreate2 = cdp.of("Target.createTarget").at(-1)!;
  assert.equal(siblingCreate2.params.browserContextId, loginCtx);
  assert.equal(siblingCreate2.params.url, "https://login.example.com/magic?token=abc");

  // 3. Cross-workspace `from` is rejected with 404 (fail-closed, no target created).
  const createsBeforeReject = cdp.of("Target.createTarget").length;
  assert.equal((await req("POST", "/screens/browser", { url: "", from: loginScreen }, memberWs2)).status, 404);

  // 4. Read-only member is rejected with 403.
  assert.equal((await req("POST", "/screens/browser", { url: "", from: loginScreen }, viewerWs1)).status, 403);

  // 5. `from` + `id` together, empty `from`, or oversized URL -> 400.
  assert.equal((await req("POST", "/screens/browser", { url: "", id: "u_0123456789ab", from: loginScreen }, memberWs1)).status, 400);
  assert.equal((await req("POST", "/screens/browser", { url: "", from: "" }, memberWs1)).status, 400);
  assert.equal((await req("POST", "/screens/browser", { url: "https://login.example.com/" + "a".repeat(9000), from: loginScreen }, memberWs1)).status, 400);

  // 6. `from` on a non-login default-profile user tab or unknown screen fails closed with 404 (never falls back to default profile).
  assert.equal((await req("POST", "/screens/browser", { url: "", from: userScreen }, memberWs1)).status, 404);
  assert.equal((await req("POST", "/screens/browser", { url: "", from: "browser:ffffffffffffffffffffffffffffffff" }, memberWs1)).status, 404);
  assert.equal(cdp.of("Target.createTarget").length, createsBeforeReject, "rejected `from` requests must never create any target");

  // 7. Closing a sibling tab closes ONLY that child target; primary login tab and context stay alive.
  const closeChild = await req("POST", `/screens/${encodeURIComponent(siblingScreen)}/close`, undefined, memberWs1);
  assert.equal(closeChild.status, 200);
  await turn();
  assert.equal(cdp.of("Target.disposeBrowserContext").length, 0, "closing child tab must not dispose login context");
  assert.equal(browser.hasTab(loginTargetId), true, "primary login tab must stay open");
  assert.equal(browser.hasTab(siblingScreen.slice("browser:".length)), false, "closed sibling tab is gone");
  assert.equal(browser.hasTab(siblingScreen2.slice("browser:".length)), true, "other sibling tab stays open");

  // 8. Closing the primary login tab disposes the browser context and cleans up remaining sibling tabs.
  const closePrimary = await req("POST", `/screens/${encodeURIComponent(loginScreen)}/close`, undefined, memberWs1);
  assert.equal(closePrimary.status, 200);
  await turn();
  await browser.flushed();
  await turn();
  assert.equal(cdp.of("Target.disposeBrowserContext").length, 1);
  assert.equal(cdp.of("Target.disposeBrowserContext")[0]!.params.browserContextId, loginCtx);
  assert.equal(browser.hasTab(loginTargetId), false);
  assert.equal(browser.hasTab(siblingScreen2.slice("browser:".length)), false);

  // 9. After the login session ends, `from` fails closed with 404.
  assert.equal((await req("POST", "/screens/browser", { url: "", from: loginScreen }, memberWs1)).status, 404);

  await browser.close();
});
