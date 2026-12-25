// Chrome tab capture-end checks across `Tabs`, `UserTabs`, `TabView`, `StationBrowser`, `ScreenHub`, and `answerScreen`
// (no sleeps or wall-clock waits: fake CDP, deferred promises, injected `later`, `testClock`).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StationBrowser } from "../src/browser/browser.ts";
import type { Cdp, CdpEvent, CdpSendOptions } from "../src/browser/cdp.ts";
import type { ChromeHost, Running } from "../src/browser/chrome.ts";
import { CHROME_END_CHECK_MS, Tabs } from "../src/browser/tabs.ts";
import { UserTabs } from "../src/browser/user-tabs.ts";
import { TabView } from "../src/browser/view.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import { FrameIn, KIND, answerScreen } from "../src/mesh/screens.ts";
import { ALPN, Reader, writeLine } from "../src/mesh/serve.ts";
import { tr } from "../src/ops/i18n.ts";
import { RESTARTS_MOST, STEADY, TOGETHER } from "../src/screens/capture-strikes.ts";
import { ScreenHub } from "../src/screens/hub.ts";
import type { Frame, ScreenSource, ScreenView } from "../src/screens/source.ts";
import { testClock } from "./hub-fakes.ts";
import { memoryMesh } from "./memory-mesh.ts";

const member: Viewer = { sub: "u1", email: "pat@example.com", name: "Pat", role: "member", workspace: "w", device: "d" };
const TID = "0123456789ABCDEF0123456789ABCDEF";
const POPUP_TID = "FEDCBA9876543210FEDCBA9876543210";

function scratch() {
  return mkdtempSync(join(tmpdir(), "sf-chrome-end-"));
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeCdp implements Cdp {
  readonly listeners = new Set<(e: CdpEvent) => void>();
  readonly sent: { method: string; params: any; sessionId?: string }[] = [];
  readonly #close = deferred<void>();
  closed: Promise<void>;
  isClosed = false;
  handler: (method: string, params: any, sessionId?: string, options?: CdpSendOptions) => Promise<any> = async (method) => {
    if (method === "Target.attachToTarget") return { sessionId: "sid-1" };
    if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1280, clientHeight: 900 } };
    if (method === "Target.getTargets") return { targetInfos: [] };
    return {};
  };

  constructor() {
    this.closed = this.#close.promise;
  }

  send(method: string, params: any = {}, sessionId?: string, options?: CdpSendOptions): Promise<any> {
    this.sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
    if (this.isClosed) return Promise.reject(new Error("the browser's DevTools connection closed"));
    return this.handler(method, params, sessionId, options);
  }

  on(listener: (e: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(method: string, params: any = {}, sessionId?: string) {
    for (const l of [...this.listeners]) l({ method, params, ...(sessionId ? { sessionId } : {}) });
  }

  close() {
    if (this.isClosed) return;
    this.isClosed = true;
    this.#close.resolve();
  }
}

function fakeLater() {
  const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  let waitNext: (() => void) | null = null;
  const later = (ms: number, f: () => void) => {
    const entry = {
      ms,
      fire: () => {
        if (!entry.cancelled) f();
      },
      cancelled: false,
    };
    timers.push(entry);
    waitNext?.();
    waitNext = null;
    return () => {
      entry.cancelled = true;
    };
  };
  const nextTimer = (count: number) =>
    timers.length >= count ? Promise.resolve(timers[count - 1]!) : new Promise<typeof timers[number]>((r) => (waitNext = () => r(timers[count - 1]!)));
  return { later, timers, nextTimer };
}

async function openView(hub: ScreenHub, path: string, clock?: ReturnType<typeof testClock>["clock"]) {
  const mesh = memoryMesh();
  const station = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const device = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const accepting = station.accept();
  const conn = await device.connect({ id: station.id() }, ALPN);
  const stream = await conn.openBi();
  await writeLine(stream, { method: "POST", path, headers: { "stillfail-lang": "en", "stillfail-build": "0.1.0" }, screen: { maxWidth: 1920, maxHeight: 1080, codecs: ["jpeg"], control: true } });
  const incoming = (await accepting)!.acceptBi();
  const theirs = (await incoming)!;
  const heard = new Reader(theirs);
  const head = await heard.line();
  const served = answerScreen(hub, theirs, heard.carry, head, member, () => true, clock);
  const client = new Reader(stream);
  await client.line();
  return { stream, theirs, served, frames: new FrameIn(stream, client.carry) };
}

async function restStates(frames: FrameIn): Promise<any[]> {
  const states: any[] = [];
  for (let got = await frames.next(); got !== null; got = await frames.next()) {
    if (got.kind === KIND.state) states.push(JSON.parse(got.payload.toString("utf8")));
  }
  return states;
}

class OneFrameView implements ScreenView {
  #sent = false;
  #closed = false;
  readonly #gate: Promise<void> | null;
  readonly #why?: string;
  readonly #resolveEnded: (() => void) | null;
  readonly ended?: Promise<void>;
  constructor(gate: Promise<void> | null = null, why?: string, manualEnded = false) {
    this.#gate = gate;
    this.#why = why;
    if (manualEnded) {
      let res!: () => void;
      this.ended = new Promise<void>((r) => (res = r));
      this.#resolveEnded = res;
    } else {
      this.#resolveEnded = null;
    }
  }
  signalEnded() {
    this.#resolveEnded?.();
  }
  async next(): Promise<Frame | null> {
    if (this.#closed) return null;
    if (!this.#sent) {
      this.#sent = true;
      return { config: { codec: "jpeg", width: 16, height: 16 }, key: true, ts: 1000, data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    }
    if (this.#gate !== null) await this.#gate;
    if (this.#closed) return null;
    return null;
  }
  keyframe() {}
  async input() {}
  why() {
    return this.#why;
  }
  close() {
    this.#closed = true;
    this.#resolveEnded?.();
  }
}

function wrapSource(base: ScreenSource, makeView: () => ScreenView): ScreenSource {
  return {
    id: base.id,
    kind: base.kind,
    peek: base.peek,
    userTab: base.userTab,
    sleeping: base.sleeping ? () => base.sleeping!() : undefined,
    title: () => base.title(),
    size: () => base.size(),
    open: async () => makeView(),
    reopenAfter: base.reopenAfter ? (e, o, s) => base.reopenAfter!(e, o, s) : undefined,
  };
}

function pageList(ids: string[]) {
  return { targetInfos: ids.map((targetId) => ({ targetId, type: "page", title: "Page", url: "https://example.com" })) };
}

test("TabView records ended promise and why on detach, close, and encoder end", async () => {
  const cdp1 = new FakeCdp();
  const v1 = new TabView({ cdp: cdp1, session: "s1", targetId: TID, now: () => 0 });
  let ended1 = false;
  void v1.ended.then(() => { ended1 = true; });
  cdp1.emit("Target.detachedFromTarget", { sessionId: "s1" });
  await v1.ended;
  assert.equal(ended1, true);
  assert.equal(v1.why(), "Chrome detached the tab");

  const cdp2 = new FakeCdp();
  const v2 = new TabView({ cdp: cdp2, session: "s2", targetId: TID, now: () => 0 });
  cdp2.emit("Inspector.detached", { reason: "target_closed" }, "s2");
  await v2.ended;
  assert.equal(v2.why(), "target_closed");

  const cdp3 = new FakeCdp();
  const v3 = new TabView({ cdp: cdp3, session: "s3", targetId: TID, now: () => 0 });
  cdp3.emit("Inspector.detached", {}, "s3");
  await v3.ended;
  assert.equal(v3.why(), "Chrome detached the tab");

  const cdp4 = new FakeCdp();
  const v4 = new TabView({ cdp: cdp4, session: "s4", targetId: TID, now: () => 0 });
  cdp4.close();
  await v4.ended;
  assert.equal(v4.why(), "the browser's DevTools connection closed");

  const cdp5 = new FakeCdp();
  const v5 = new TabView({ cdp: cdp5, session: "s5", targetId: TID, now: () => 0 });
  v5.close();
  await v5.ended;
  assert.equal(v5.why(), undefined);

  const cdp6 = new FakeCdp();
  const v6 = new TabView({
    cdp: cdp6,
    session: "s6",
    targetId: TID,
    now: () => 0,
    createEncoder: async () => ({
      info: () => ({ encoder: "fake", hardware: false }),
      pushJpeg() {},
      requestKeyframe() {},
      setBitrate() {},
      next: async () => null,
      close() {},
    }),
  });
  await v6.start({ maxWidth: 640, maxHeight: 480, codecs: ["h264"] });
  assert.equal(await v6.next(), null);
  await v6.ended;
  assert.equal(v6.why(), "the browser video encoder ended");
});

test("agent tab: quick ends reopen 3 times, 4th fails with reason, 5th reopens, steady resets, together counts once", async () => {
  const cdp = new FakeCdp();
  cdp.handler = async (method) => (method === "Target.getTargets" ? pageList([TID]) : {});
  const hub = new ScreenHub();
  const timers = fakeLater();
  const tabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later });
  await tabs.start();
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "A", url: "https://example.com" } });
  const tab = hub.get(`browser:${TID}`)!;
  assert.ok(tab);

  const ac = new AbortController();
  for (let i = 0; i < RESTARTS_MOST; i++) {
    const t = i * 5_000;
    assert.equal(await tab.reopenAfter!(t + 100, t, ac.signal), "reopen");
  }
  const fourth = await tab.reopenAfter!(15_100, 15_000, ac.signal);
  assert.deepEqual(fourth, { failed: "" });
  // Resets after 4th failure.
  assert.equal(await tab.reopenAfter!(20_100, 20_000, ac.signal), "reopen");

  // Steady capture (>= STEADY) resets count.
  assert.equal(await tab.reopenAfter!(100_000 + STEADY, 100_000, ac.signal), "reopen");
  for (let i = 0; i < 3; i++) {
    const t = 200_000 + i * 5_000;
    assert.equal(await tab.reopenAfter!(t + 100, t, ac.signal), "reopen");
  }

  // Dual views dying together within TOGETHER count as 1 strike.
  const base = 300_000;
  assert.equal(await tab.reopenAfter!(base + STEADY, base, ac.signal), "reopen");
  const g1 = base + 50_000;
  assert.equal(await tab.reopenAfter!(g1 + 100, g1, ac.signal), "reopen");
  assert.equal(await tab.reopenAfter!(g1 + TOGETHER - 500, g1 + 50, ac.signal), "reopen");
  assert.equal(await tab.reopenAfter!(g1 + 5_100, g1 + 5_000, ac.signal), "reopen");
  assert.equal(await tab.reopenAfter!(g1 + 10_100, g1 + 10_000, ac.signal), "reopen");
  assert.deepEqual(await tab.reopenAfter!(g1 + 15_100, g1 + 15_000, ac.signal), { failed: "" });
});

test("agent tab: slow write uses endedAt so 4th quick end still reports failed after > 30 s", async () => {
  const cdp = new FakeCdp();
  cdp.handler = async (method) => (method === "Target.getTargets" ? pageList([TID]) : {});
  const hub = new ScreenHub();
  const { clock, adjust } = testClock();
  const timers = fakeLater();
  const tabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later });
  await tabs.start();
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "A", url: "https://example.com" } });
  const base = hub.get(`browser:${TID}`)!;

  const ac = new AbortController();
  for (let i = 0; i < 3; i++) {
    assert.equal(await base.reopenAfter!(i * 5_000 + 100, i * 5_000, ac.signal), "reopen");
  }
  await adjust(20_000);
  const gate = deferred<void>();
  const slowView = new OneFrameView(gate.promise, "Chrome detached the tab", true);
  hub.add(wrapSource(base, () => slowView));

  const view = await openView(hub, `/admin/api/screens/browser%3A${TID}/view`, clock);
  const first = await view.frames.next();
  assert.ok(first);
  // Capture ends quickly (100 ms), then pump waits while clock advances past STEADY.
  await adjust(100);
  slowView.signalEnded();
  await adjust(STEADY + 5_000);
  gate.resolve();
  const states = await restStates(view.frames);
  await view.served;
  assert.equal(states.at(-1)?.ended, tr("en", "station.screen.failed", { said: "Chrome detached the tab" }));
});

test("agent tab: missing target, Chrome exit, timeout, error, and missing targetInfos", async () => {
  const cdp = new FakeCdp();
  const hub = new ScreenHub();
  const timers = fakeLater();
  const tabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later });
  await tabs.start();
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "A", url: "https://example.com" } });
  const tab = hub.get(`browser:${TID}`)!;
  const ac = new AbortController();

  // Seed 2 strikes.
  cdp.handler = async () => pageList([TID]);
  assert.equal(await tab.reopenAfter!(100, 0, ac.signal), "reopen");
  assert.equal(await tab.reopenAfter!(5_100, 5_000, ac.signal), "reopen");

  // Malformed response (missing targetInfos) -> failed, no strike, tab kept.
  cdp.handler = async () => ({});
  const bad = await tab.reopenAfter!(10_100, 10_000, ac.signal);
  assert.deepEqual(bad, { failed: "Chrome did not return its targets" });
  assert.ok(hub.get(`browser:${TID}`));

  // CDP error -> failed, no strike, tab kept.
  cdp.handler = async () => { throw new Error("boom"); };
  assert.deepEqual(await tab.reopenAfter!(15_100, 15_000, ac.signal), { failed: "Chrome did not list its tabs" });
  assert.ok(hub.get(`browser:${TID}`));

  // Timeout (5 s) -> failed, no strike, tab kept.
  const hang = deferred<any>();
  cdp.handler = async () => hang.promise;
  const expectTimer = timers.timers.length + 1;
  const timed = tab.reopenAfter!(20_100, 20_000, ac.signal);
  const timer = await timers.nextTimer(expectTimer);
  assert.equal(timer.ms, CHROME_END_CHECK_MS);
  timer.fire();
  assert.deepEqual(await timed, { failed: "Chrome did not list its tabs in time" });
  assert.ok(hub.get(`browser:${TID}`));

  // Still only 2 strikes counted -> 3rd quick end reopens, 4th fails.
  cdp.handler = async () => pageList([TID]);
  assert.equal(await tab.reopenAfter!(25_100, 25_000, ac.signal), "reopen");
  assert.deepEqual(await tab.reopenAfter!(30_100, 30_000, ac.signal), { failed: "" });

  // Missing target while Chrome alive -> gone and removed.
  cdp.handler = async () => pageList([]);
  assert.equal(await tab.reopenAfter!(35_100, 35_000, ac.signal), "gone");
  assert.equal(hub.get(`browser:${TID}`), undefined);

  // Agent Chrome exit -> gone immediately (not timeout, not reopen).
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: POPUP_TID, type: "page", title: "B", url: "https://example.com" } });
  const tab2 = hub.get(`browser:${POPUP_TID}`)!;
  cdp.close();
  assert.equal(await tab2.reopenAfter!(40_100, 40_000, ac.signal), "gone");
});

test("user tabs: close, Chrome stop, malformed response, and popup handling", async () => {
  const dir = scratch();
  const cdp = new FakeCdp();
  const hub = new ScreenHub();
  const timers = fakeLater();
  let createCalls = 0;
  let activeTabs!: Tabs;
  const userTabs = new UserTabs({
    dir,
    screens: hub,
    createTarget: async (_url, claim, claimed) => {
      createCalls++;
      claim();
      cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "User", url: "https://example.com" } });
      claimed(TID, activeTabs);
      return { targetId: TID, tabs: activeTabs };
    },
  });
  activeTabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later, userTabs });
  try {
    userTabs.attaching(activeTabs);
    await activeTabs.start();
    const userId = await userTabs.openNew("https://example.com", "u_0123456789ab");
    assert.equal(createCalls, 1);
    const userTab = hub.get(userId)!;
    assert.equal(userTab.sleeping?.(), false);

    // Open a popup from the user tab.
    cdp.emit("Target.targetCreated", { targetInfo: { targetId: POPUP_TID, type: "page", openerId: TID, title: "Popup", url: "https://example.com/p" } });
    const popup = hub.list().find((s) => s.userTab && s.id !== userId)!;
    assert.ok(popup);

    const ac = new AbortController();
    // Seed 2 strikes, malformed response must NOT sleep or count.
    cdp.handler = async () => pageList([TID]);
    assert.equal(await userTab.reopenAfter!(100, 0, ac.signal), "reopen");
    assert.equal(await userTab.reopenAfter!(5_100, 5_000, ac.signal), "reopen");
    cdp.handler = async () => ({});
    assert.deepEqual(await userTab.reopenAfter!(10_100, 10_000, ac.signal), { failed: "Chrome did not return its targets" });
    assert.equal(userTab.sleeping?.(), false);
    assert.ok(hub.get(userId));

    // Still only 2 strikes counted.
    cdp.handler = async () => pageList([TID]);
    assert.equal(await userTab.reopenAfter!(15_100, 15_000, ac.signal), "reopen");

    // Target missing while Chrome alive: persistent -> finished + sleeping (never reopened); popup -> gone + removed.
    cdp.handler = async () => pageList([]);
    assert.equal(await userTab.reopenAfter!(20_100, 20_000, ac.signal), "finished");
    assert.equal(userTab.sleeping?.(), true);
    assert.ok(hub.get(userId));
    assert.equal(createCalls, 1);

    assert.equal(await popup.reopenAfter!(20_100, 20_000, ac.signal), "gone");
    assert.equal(hub.get(popup.id), undefined);

    // User Chrome stops: persistent -> finished + sleeping (no reopen); popup -> gone.
    userTabs.browserStopped();
    assert.equal(userTab.sleeping?.(), true);
    assert.equal(await userTab.reopenAfter!(25_100, 25_000, ac.signal), "finished");
    assert.equal(createCalls, 1);
  } finally {
    await userTabs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("user tab Chrome exit emits finished via answerScreen without relaunch", async () => {
  const dir = scratch();
  const cdp = new FakeCdp();
  const hub = new ScreenHub();
  const timers = fakeLater();
  let createCalls = 0;
  let activeTabs!: Tabs;
  const userTabs = new UserTabs({
    dir,
    screens: hub,
    createTarget: async (_url, claim, claimed) => {
      createCalls++;
      claim();
      cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "User", url: "https://example.com" } });
      claimed(TID, activeTabs);
      return { targetId: TID, tabs: activeTabs };
    },
  });
  activeTabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later, userTabs });
  try {
    userTabs.attaching(activeTabs);
    await activeTabs.start();
    const userId = await userTabs.openNew("https://example.com", "u_abcdef012345");
    const base = hub.get(userId)!;
    const gate = deferred<void>();
    hub.add(wrapSource(base, () => new OneFrameView(gate.promise)));
    const view = await openView(hub, `/admin/api/screens/${encodeURIComponent(userId)}/view`);
    assert.ok(await view.frames.next());
    cdp.close();
    gate.resolve();
    const states = await restStates(view.frames);
    await view.served;
    assert.equal(states.at(-1)?.ended, "finished");
    assert.equal(base.sleeping?.(), true);
    assert.ok(hub.get(userId));
    assert.equal(createCalls, 1);
  } finally {
    await userTabs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("client disconnect and station stop abort probe without counting strikes or emitting gone", async () => {
  const cdp = new FakeCdp();
  const hub = new ScreenHub();
  const timers = fakeLater();
  const tabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later });
  await tabs.start();
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "A", url: "https://example.com" } });
  const base = hub.get(`browser:${TID}`)!;

  let probes = 0;
  const hang = deferred<any>();
  cdp.handler = async (method) => {
    if (method === "Target.getTargets") {
      probes++;
      return hang.promise;
    }
    return {};
  };

  // Pre-aborted signal never queries or counts.
  const preAborted = new AbortController();
  preAborted.abort();
  assert.deepEqual(await base.reopenAfter!(100, 0, preAborted.signal), { failed: "aborted" });
  assert.equal(probes, 0);

  // Mid-probe disconnect aborts without counting or sending ended.
  const probeStarted = deferred<void>();
  const gate = deferred<void>();
  const baseBefore = probes;
  cdp.handler = async (method, _params, _sid, opts) => {
    if (method === "Target.getTargets") {
      probes++;
      probeStarted.resolve();
      return await new Promise((resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return {};
  };
  hub.add(wrapSource(base, () => new OneFrameView(gate.promise)));
  const view = await openView(hub, `/admin/api/screens/browser%3A${TID}/view`);
  assert.ok(await view.frames.next());
  gate.resolve();
  await probeStarted.promise;
  assert.equal(probes, baseBefore + 1);
  await view.stream.finish();
  await view.served;
  const states = await restStates(view.frames);
  assert.equal(states.some((s) => s.ended !== undefined), false);

  // Mid-probe client reset aborts without counting or sending ended.
  const resetStarted = deferred<void>();
  cdp.handler = async (method, _params, _sid, opts) => {
    if (method === "Target.getTargets") {
      resetStarted.resolve();
      return await new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return {};
  };
  const resetGate = deferred<void>();
  hub.add(wrapSource(base, () => new OneFrameView(resetGate.promise)));
  const resetView = await openView(hub, `/admin/api/screens/browser%3A${TID}/view`);
  assert.ok(await resetView.frames.next());
  resetGate.resolve();
  await resetStarted.promise;
  await resetView.stream.reset(0);
  await resetView.served;
  assert.equal((await restStates(resetView.frames)).some((s) => s.ended !== undefined), false);

  // Mid-probe station stop cancels without emitting gone.
  const stopStarted = deferred<void>();
  cdp.handler = async (method, _params, _sid, opts) => {
    if (method === "Target.getTargets") {
      stopStarted.resolve();
      return await new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return {};
  };
  const stopGate = deferred<void>();
  hub.add(wrapSource(base, () => new OneFrameView(stopGate.promise)));
  const stopView = await openView(hub, `/admin/api/screens/browser%3A${TID}/view`);
  assert.ok(await stopView.frames.next());
  stopGate.resolve();
  await stopStarted.promise;
  hub.close();
  const stopStates = await restStates(stopView.frames);
  await stopView.served;
  assert.equal(stopStates.at(-1)?.ended, "stopping");
  assert.equal(stopStates.some((s) => s.ended === "gone"), false);
  assert.ok(hub.get(`browser:${TID}`));
});

test("N1: hub.close during writeLine(200) emits stopping, never gone, and skips probe", async () => {
  const cdp = new FakeCdp();
  let probes = 0;
  cdp.handler = async (method) => {
    if (method === "Target.getTargets") probes++;
    return pageList([]);
  };
  const hub = new ScreenHub();
  const timers = fakeLater();
  const tabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later });
  await tabs.start();
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "A", url: "https://example.com" } });
  const base = hub.get(`browser:${TID}`)!;
  const remove = hub.add(wrapSource(base, () => new OneFrameView()));

  const mesh = memoryMesh();
  const station = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const device = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const accepting = station.accept();
  const conn = await device.connect({ id: station.id() }, ALPN);
  const stream = await conn.openBi();
  await writeLine(stream, { method: "POST", path: `/admin/api/screens/browser%3A${TID}/view`, headers: { "stillfail-lang": "en", "stillfail-build": "0.1.0" }, screen: { maxWidth: 1920, maxHeight: 1080, codecs: ["jpeg"], control: true } });
  const theirs = (await (await accepting)!.acceptBi())!;
  const heard = new Reader(theirs);
  const head = await heard.line();

  const headerEntered = deferred<void>();
  const releaseHeader = deferred<void>();
  let firstWrite = true;
  const wrapped = Object.assign(Object.create(theirs), {
    write: async (data: Parameters<typeof theirs.write>[0]) => {
      if (firstWrite) {
        firstWrite = false;
        headerEntered.resolve();
        await releaseHeader.promise;
      }
      return theirs.write(data);
    },
    read: () => theirs.read(),
    finish: () => theirs.finish(),
    stopped: () => theirs.stopped(),
    reset: (code = 0) => theirs.reset(code),
  });
  const served = answerScreen(hub, wrapped, heard.carry, head, member, () => true);
  await headerEntered.promise;
  hub.close();
  remove();
  releaseHeader.resolve();
  const client = new Reader(stream);
  await client.line();
  const states = await restStates(new FrameIn(stream, client.carry));
  await served;
  assert.equal(states.at(-1)?.ended, "stopping");
  assert.equal(states.some((s) => s.ended === "gone"), false);
  assert.equal(probes, 0);
  assert.equal(hub.list().length, 0);
});

test("N2: TabView H.264 encoder end and detach clean up fitSlot, gamepads, and dedicated CDP", async () => {
  let releasedFit = 0;
  const cdp1 = new FakeCdp();
  const v1 = new TabView({
    cdp: cdp1,
    session: "s1",
    targetId: TID,
    now: () => 0,
    fitSlot: { claim: () => 1, releaseIfOwner: (t) => { if (t === 1) { releasedFit++; return true; } return false; }, clearActive: () => true },
    createEncoder: async () => ({
      info: () => ({ encoder: "fake", hardware: false }),
      pushJpeg() {},
      requestKeyframe() {},
      setBitrate() {},
      next: async () => null,
      close() {},
    }),
  });
  await v1.start({ maxWidth: 640, maxHeight: 480, codecs: ["h264"], fit: { width: 390, height: 844, scale: 2 } });
  await v1.input({ t: "gamepad", index: 0, connected: true, buttons: 1, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 });
  assert.equal(await v1.next(), null);
  await v1.ended;
  await Promise.resolve();
  assert.equal(releasedFit, 1);
  assert.ok(cdp1.sent.some((s) => s.method === "Runtime.evaluate" && String(s.params?.expression).includes("__stillfailPad") && String(s.params?.expression).includes('"connected":false')));
  assert.ok(cdp1.sent.some((s) => s.method === "Emulation.clearDeviceMetricsOverride"));
  assert.ok(cdp1.sent.some((s) => s.method === "Page.stopScreencast"));
  assert.ok(cdp1.sent.some((s) => s.method === "Target.detachFromTarget"));
  assert.equal(cdp1.isClosed, true);

  let releasedDetached = 0;
  const cdp2 = new FakeCdp();
  const v2 = new TabView({
    cdp: cdp2,
    session: "s2",
    targetId: TID,
    now: () => 0,
    fitSlot: { claim: () => 2, releaseIfOwner: (t) => { if (t === 2) { releasedDetached++; return true; } return false; }, clearActive: () => true },
  });
  await v2.start({ maxWidth: 640, maxHeight: 480, codecs: ["jpeg"], fit: { width: 390, height: 844, scale: 2 } });
  cdp2.emit("Target.detachedFromTarget", { sessionId: "s2" });
  await v2.ended;
  assert.equal(releasedDetached, 1);
  assert.equal(cdp2.isClosed, true);
  assert.equal(cdp2.sent.some((s) => s.method === "Target.detachFromTarget"), false);
});

test("N3: Tabs.probeTarget checks browserContextId and aborts per-request signal", async () => {
  const cdp = new FakeCdp();
  let lastSignal: AbortSignal | undefined;
  cdp.handler = async (method, _params, _sid, opts) => {
    if (method === "Target.getTargets") {
      lastSignal = opts?.signal;
      return { targetInfos: [{ targetId: TID, type: "page", browserContextId: "ctx-B" }] };
    }
    return {};
  };
  const hub = new ScreenHub();
  const timers = fakeLater();
  const tabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later });
  await tabs.start();
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", browserContextId: "ctx-A", title: "A", url: "https://example.com" } });
  const tab = hub.get(`browser:${TID}`)!;
  const ac = new AbortController();
  assert.equal(await tab.reopenAfter!(100, 0, ac.signal), "gone");
  assert.equal(lastSignal?.aborted, true);

  cdp.emit("Target.targetCreated", { targetInfo: { targetId: POPUP_TID, type: "page", browserContextId: "ctx-A", title: "B", url: "https://example.com" } });
  const tab2 = hub.get(`browser:${POPUP_TID}`)!;
  cdp.handler = async () => ({ targetInfos: [{ targetId: POPUP_TID, type: "page" }] });
  assert.deepEqual(await tab2.reopenAfter!(200, 100, ac.signal), { failed: "Chrome did not return its targets" });
});

test("N5: UserTab view reopenAfter binds original targetId and skips probing a re-woken target", async () => {
  const dir = scratch();
  const cdp = new FakeCdp();
  let probes = 0;
  let seq = 0;
  const tids = [TID, POPUP_TID];
  cdp.handler = async (method) => {
    if (method === "Target.attachToTarget") return { sessionId: `sid-${seq}` };
    if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1280, clientHeight: 900 } };
    if (method === "Target.getTargets") {
      probes++;
      return pageList([POPUP_TID]);
    }
    return {};
  };
  const hub = new ScreenHub();
  const timers = fakeLater();
  let activeTabs!: Tabs;
  const userTabs = new UserTabs({
    dir,
    screens: hub,
    createTarget: async (_url, claim, claimed) => {
      const id = tids[seq++]!;
      claim();
      cdp.emit("Target.targetCreated", { targetInfo: { targetId: id, type: "page", title: "U", url: "https://example.com" } });
      claimed(id, activeTabs);
      return { targetId: id, tabs: activeTabs };
    },
  });
  activeTabs = new Tabs({ cdp, screens: hub, connect: async () => new FakeCdp(), now: () => 0, activity: () => {}, later: timers.later, userTabs });
  try {
    userTabs.attaching(activeTabs);
    await activeTabs.start();
    const userId = await userTabs.openNew("https://example.com", "u_112233445566");
    const source = hub.get(userId)!;
    const oldView = await source.open({ maxWidth: 640, maxHeight: 480, codecs: ["jpeg"] });
    await source.sleep!();
    await source.openUrl!("https://example.com/new");
    const ac = new AbortController();
    assert.equal(await oldView.reopenAfter!(100, 0, ac.signal), "finished");
    assert.equal(probes, 0);
    oldView.close();
  } finally {
    await userTabs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("StationBrowser.close calls stopping before removing tabs so views end as stopping, not gone", async () => {
  const dir = scratch();
  const cdp = new FakeCdp();
  const hub = new ScreenHub();
  const timers = fakeLater();
  const { clock } = testClock();
  const running: Running = { port: 9222, ws: "ws://127.0.0.1:9222/devtools/browser/test", binary: "chrome", headless: true, pid: 1234, started: 0, userAgent: "Chrome/test" };
  let firstConnect = true;
  const host: ChromeHost = {
    find: async () => running,
    launch: async () => running,
    connect: async () => {
      if (firstConnect) {
        firstConnect = false;
        return cdp;
      }
      return new FakeCdp();
    },
    kill: async () => {},
  };
  const browser = new StationBrowser({ dir, chrome: host, screens: hub, clock, later: timers.later, stopping: () => hub.close() });
  try {
    await browser.resume();
    cdp.emit("Target.targetCreated", { targetInfo: { targetId: TID, type: "page", title: "A", url: "https://example.com" } });
    const base = hub.get(`browser:${TID}`)!;
    const gate = deferred<void>();
    hub.add(wrapSource(base, () => new OneFrameView(gate.promise)));
    const view = await openView(hub, `/admin/api/screens/browser%3A${TID}/view`, clock);
    assert.ok(await view.frames.next());
    await browser.close();
    gate.resolve();
    const states = await restStates(view.frames);
    await view.served;
    assert.equal(states.at(-1)?.ended, "stopping");
    assert.equal(states.some((s) => s.ended === "gone"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
