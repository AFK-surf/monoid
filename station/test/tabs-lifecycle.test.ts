import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Cdp, CdpEvent, CdpSendOptions } from "../src/browser/cdp.ts";
import { Owners } from "../src/browser/owners.ts";
import { Tabs, type TargetSnapshot } from "../src/browser/tabs.ts";
import { ScreenRefused } from "../src/screens/hub.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeCdp implements Cdp {
  readonly listeners = new Set<(e: CdpEvent) => void>();
  readonly sent: { method: string; params: any; sessionId?: string; signal?: AbortSignal }[] = [];
  readonly #close = deferred<void>();
  readonly closed: Promise<void>;
  isClosed = false;
  handler: (method: string, params: any, sessionId?: string, options?: CdpSendOptions) => Promise<any> = async (method) => {
    if (method === "Target.attachToTarget") return { sessionId: "sid-1" };
    if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
    if (method === "Target.getTargets") return { targetInfos: [] };
    return {};
  };

  constructor() {
    this.closed = this.#close.promise;
  }

  send(method: string, params: any = {}, sessionId?: string, options?: CdpSendOptions): Promise<any> {
    this.sent.push({ method, params, ...(sessionId ? { sessionId } : {}), ...(options?.signal ? { signal: options.signal } : {}) });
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
  const later = (ms: number, f: () => void) => {
    const entry = {
      ms,
      fire: () => {
        if (!entry.cancelled) f();
      },
      cancelled: false,
    };
    timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return { later, timers };
}

test("Tabs.start() detaches listener on error and does not wipe Owners if closed mid-start", async () => {
  // A: Target.setDiscoverTargets rejects -> #heard listener must be detached.
  const cdpA = new FakeCdp();
  cdpA.handler = async (method) => {
    if (method === "Target.setDiscoverTargets") throw new Error("discover failed");
    return {};
  };
  const tabsA = new Tabs({
    cdp: cdpA,
    connect: async () => new FakeCdp(),
    now: () => 1000,
    activity: () => {},
    later: fakeLater().later,
  });
  await assert.rejects(tabsA.start(), /discover failed/);
  assert.equal(cdpA.listeners.size, 0, "failed start() must detach its CDP event listener");

  // B: close() during pending Target.setDiscoverTargets must not wipe persisted owners.json via owners.keep(empty).
  const dir = mkdtempSync(join(tmpdir(), "sf-tabs-life-"));
  try {
    writeFileSync(join(dir, "owners.json"), JSON.stringify({ "t-persisted": "chat-1" }) + "\n");
    const owners = new Owners(dir);
    await owners.ready();
    assert.equal(owners.of("t-persisted"), "chat-1");

    const discoverGate = deferred<Record<string, unknown>>();
    const cdpB = new FakeCdp();
    cdpB.handler = async (method) => {
      if (method === "Target.setDiscoverTargets") return discoverGate.promise;
      return {};
    };
    const tabsB = new Tabs({
      cdp: cdpB,
      connect: async () => new FakeCdp(),
      now: () => 1000,
      activity: () => {},
      later: fakeLater().later,
      owners,
    });
    const starting = tabsB.start();
    await Promise.resolve();
    tabsB.close();
    discoverGate.resolve({});
    await starting;
    assert.equal(owners.of("t-persisted"), "chat-1", "close() mid-start must not prune persisted tab owners");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Tabs.close() immediately wakes and aborts in-flight probeTarget() (Pion chrome_view_end.pion:151-153,339 parity)", async () => {
  const probeGate = deferred<any>();
  let observedSignal: AbortSignal | undefined;
  const cdp = new FakeCdp();
  cdp.handler = async (method, _params, _sid, options) => {
    if (method === "Target.getTargets") {
      observedSignal = options?.signal;
      return probeGate.promise;
    }
    return {};
  };
  const clock = fakeLater();
  const tabs = new Tabs({
    cdp,
    connect: async () => new FakeCdp(),
    now: () => 1000,
    activity: () => {},
    later: clock.later,
  });

  const ac = new AbortController();
  const probing = tabs.probeTarget("t-1", ac.signal);
  await Promise.resolve();
  assert.ok(observedSignal, "probeTarget should pass a local AbortSignal to Target.getTargets");
  assert.equal(observedSignal.aborted, false);

  // Close Tabs while cdp.closed has NOT resolved yet.
  tabs.close();
  const outcome = await Promise.race([
    probing,
    new Promise<string>((r) => setImmediate(() => setImmediate(() => r("hung")))),
  ]);
  assert.equal(outcome, "closed", "Tabs.close() must resolve in-flight probeTarget() immediately as closed");
  assert.equal(observedSignal.aborted, true, "Tabs.close() must abort the in-flight Target.getTargets signal");
  assert.equal(clock.timers.every((t) => t.cancelled), true, "probe timeout timer must be cancelled");
});

test("Tabs.openTarget() aborts cleanly when closed mid-open and avoids view leaks or double ended hooks on start() failure", async () => {
  // A: Tabs.close() while connect() is pending must reject, close the late CDP, and keep viewing() === 0.
  const connectGate = deferred<Cdp>();
  const lateCdp = new FakeCdp();
  const cdpA = new FakeCdp();
  let connectsA = 0;
  const tabsA = new Tabs({
    cdp: cdpA,
    connect: () => (++connectsA === 1 ? Promise.resolve(new FakeCdp()) : connectGate.promise),
    now: () => 1000,
    activity: () => {},
    later: fakeLater().later,
  });
  await tabsA.start();
  cdpA.emit("Target.targetCreated", { targetInfo: { targetId: "t-open-a", type: "page", title: "A", url: "https://example.com" } });

  const openingA = tabsA.openTarget("t-open-a", { maxWidth: 800, maxHeight: 600, codecs: ["jpeg"] }, { sized: () => {} });
  await Promise.resolve();
  tabsA.close();
  connectGate.resolve(lateCdp);
  await assert.rejects(openingA, /This tab is closed/);
  assert.equal(lateCdp.isClosed, true, "late CDP connection must be closed when Tabs closed mid-connect");
  assert.equal(tabsA.viewing(), 0, "closed Tabs must not retain an ActiveView");

  // B: view.start() throws after claiming fitSlot -> viewing() === 0, hooks.ended NOT called (no double-decrement), and fit override cleared.
  const viewCdpB = new FakeCdp();
  viewCdpB.handler = async (method) => {
    if (method === "Target.attachToTarget") return { sessionId: "sid-b" };
    if (method === "Page.startScreencast") throw new Error("screencast boom");
    return {};
  };
  let endedHooksB = 0;
  const cdpB = new FakeCdp();
  const tabsB = new Tabs({
    cdp: cdpB,
    connect: async () => viewCdpB,
    now: () => 1000,
    activity: () => {},
    later: fakeLater().later,
  });
  await tabsB.start();
  await assert.rejects(
    tabsB.openTarget(
      "t-open-b",
      { maxWidth: 800, maxHeight: 600, codecs: ["jpeg"], fit: { width: 390, height: 844, scale: 2 } },
      { sized: () => {}, ended: () => void endedHooksB++ },
    ),
    /screencast boom/,
  );
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(tabsB.viewing(), 0, "failed view.start() must remove ActiveView from #views");
  assert.equal(endedHooksB, 0, "failed openTarget() must not also invoke hooks.ended");
  assert.equal(viewCdpB.sent.some((m) => m.method === "Emulation.clearDeviceMetricsOverride"), true, "failed view.start() must clear claimed device metrics override");
  assert.equal(viewCdpB.isClosed, true, "failed view.start() must close view CDP connection");
  tabsB.close();

  // C: Tabs.close() while view.start() is awaiting Page.startScreencast -> openTarget rejects and hooks.ended stays 0.
  const screencastGate = deferred<Record<string, unknown>>();
  const viewCdpC = new FakeCdp();
  viewCdpC.handler = async (method) => {
    if (method === "Target.attachToTarget") return { sessionId: "sid-c" };
    if (method === "Page.startScreencast") return screencastGate.promise;
    return {};
  };
  let endedHooksC = 0;
  const cdpC = new FakeCdp();
  const tabsC = new Tabs({
    cdp: cdpC,
    connect: async () => viewCdpC,
    now: () => 1000,
    activity: () => {},
    later: fakeLater().later,
  });
  await tabsC.start();
  const openingC = tabsC.openTarget("t-open-c", { maxWidth: 800, maxHeight: 600, codecs: ["jpeg"] }, { sized: () => {}, ended: () => void endedHooksC++ });
  await new Promise<void>((r) => setImmediate(r));
  tabsC.close();
  screencastGate.resolve({});
  await assert.rejects(openingC, /This tab is closed/);
  assert.equal(tabsC.viewing(), 0);
  assert.equal(endedHooksC, 0, "close() during view.start() must not invoke hooks.ended");
});

test("Tabs.close() stops post-close title timers from in-flight navigation/reload and skips stale refreshTitles()", async () => {
  // A: close() while navigateTarget() awaits connect() must reject without navigating or arming new timers.
  const navConnect = deferred<Cdp>();
  const navCdp = new FakeCdp();
  const clockA = fakeLater();
  let activitiesA = 0;
  let navConnectsA = 0;
  const cdpA = new FakeCdp();
  const tabsA = new Tabs({
    cdp: cdpA,
    connect: () => (++navConnectsA === 1 ? Promise.resolve(new FakeCdp()) : navConnect.promise),
    now: () => 1000,
    activity: () => void activitiesA++,
    later: clockA.later,
  });
  await tabsA.start();
  cdpA.emit("Target.targetCreated", { targetInfo: { targetId: "t-nav", type: "page", title: "Nav", url: "https://example.com" } });
  const beforeTimersA = clockA.timers.length;
  const beforeActA = activitiesA;

  const navigating = tabsA.navigateTarget("t-nav", "https://example.org");
  await Promise.resolve();
  tabsA.close();
  navConnect.resolve(navCdp);
  await assert.rejects(navigating, (e: unknown) => e instanceof ScreenRefused && e.status === 404);
  assert.equal(navCdp.isClosed, true);
  assert.equal(navCdp.sent.some((m) => m.method === "Page.navigate"), false, "closed Tabs must not send Page.navigate");
  assert.equal(clockA.timers.length, beforeTimersA, "closed Tabs must not schedule new title reread timers");
  assert.equal(activitiesA, beforeActA, "closed Tabs must not signal activity");

  // B: close() while Page.reload is in flight must not re-arm title reread timers after close().
  const reloadGate = deferred<Record<string, unknown>>();
  const reloadCdp = new FakeCdp();
  reloadCdp.handler = async (method) => {
    if (method === "Target.attachToTarget") return { sessionId: "sid-r" };
    if (method === "Page.reload") return reloadGate.promise;
    return {};
  };
  const clockB = fakeLater();
  let activitiesB = 0;
  let reloadConnectsB = 0;
  const cdpB = new FakeCdp();
  const tabsB = new Tabs({
    cdp: cdpB,
    connect: async () => (++reloadConnectsB === 1 ? new FakeCdp() : reloadCdp),
    now: () => 1000,
    activity: () => void activitiesB++,
    later: clockB.later,
  });
  await tabsB.start();
  cdpB.emit("Target.targetCreated", { targetInfo: { targetId: "t-rel", type: "page", title: "Rel", url: "https://example.com" } });
  // Cancel existing targetCreated timers via close() after reload starts.
  const reloading = tabsB.reloadTarget("t-rel");
  await new Promise<void>((r) => setImmediate(r));
  tabsB.close();
  const timersAtCloseB = clockB.timers.length;
  const actAtCloseB = activitiesB;
  reloadGate.resolve({});
  await reloading;
  assert.equal(clockB.timers.length, timersAtCloseB, "reload finishing after close() must not re-arm #rereads timers");
  assert.equal(activitiesB, actAtCloseB, "reload finishing after close() must not fire activity()");

  // C: close() while #titles() awaits Target.getTargets must not call userTabs.refreshTitles().
  const targetsGate = deferred<{ targetInfos: TargetSnapshot[] }>();
  const clockC = fakeLater();
  let refreshes = 0;
  const cdpC = new FakeCdp();
  cdpC.handler = async (method) => {
    if (method === "Target.getTargets") return targetsGate.promise;
    return {};
  };
  const tabsC = new Tabs({
    cdp: cdpC,
    connect: async () => new FakeCdp(),
    now: () => 1000,
    activity: () => {},
    later: clockC.later,
    userTabs: {
      targetCreated: () => undefined,
      targetInfoChanged: () => false,
      targetDestroyed: () => false,
      refreshTitles: () => void refreshes++,
    },
  });
  await tabsC.start();
  cdpC.emit("Target.targetCreated", { targetInfo: { targetId: "t-tit", type: "page", title: "T", url: "https://example.com" } });
  // Trigger the first #titlesLater timer.
  assert.ok(clockC.timers.length >= 1);
  clockC.timers[0]!.fire();
  await Promise.resolve();
  tabsC.close();
  targetsGate.resolve({ targetInfos: [{ targetId: "t-tit", type: "page", title: "Updated", url: "https://example.com" }] });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(refreshes, 0, "closed Tabs must not call userTabs.refreshTitles() after Target.getTargets resolves");
});

test("Tabs.measureTarget() skips attach, fallback Browser.getWindowForTarget, and sized() after close or target destruction", async () => {
  const connectGate = deferred<Cdp>();
  const measureCdp = new FakeCdp();
  const cdp = new FakeCdp();
  let sizedCalls = 0;
  let connects = 0;
  const tabs = new Tabs({
    cdp,
    connect: () => (++connects === 1 ? Promise.resolve(new FakeCdp()) : connectGate.promise),
    now: () => 1000,
    activity: () => {},
    later: fakeLater().later,
  });
  await tabs.start();
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: "t-m", type: "page", title: "M", url: "https://example.com" } });

  const measuring = tabs.measureTarget("t-m", () => void sizedCalls++, () => 0);
  await Promise.resolve();
  cdp.emit("Target.targetDestroyed", { targetId: "t-m" });
  connectGate.resolve(measureCdp);
  await measuring;

  assert.equal(measureCdp.isClosed, true, "measureTarget must still close the resolved CDP connection");
  assert.equal(measureCdp.sent.length, 0, "destroyed target must not receive Target.attachToTarget");
  assert.equal(cdp.sent.some((m) => m.method === "Browser.getWindowForTarget"), false, "destroyed target must not trigger fallback Browser.getWindowForTarget");
  assert.equal(sizedCalls, 0, "destroyed target must not invoke sized()");
  tabs.close();
});

test("Tabs.arrived() handles synchronous later callbacks without TDZ ReferenceError", async () => {
  const cdp = new FakeCdp();
  const tabs = new Tabs({
    cdp,
    connect: async () => new FakeCdp(),
    now: () => 1000,
    activity: () => {},
    later: (_ms, f) => {
      f();
      return () => {};
    },
  });
  await tabs.arrived("t-sync", 0);
  tabs.close();
});
