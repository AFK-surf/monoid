import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

const SOURCE_URL = new URL("../web/ui/src/backClose.ts", import.meta.url);
const TRANSPILED = ts.transpileModule(readFileSync(SOURCE_URL, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

interface HarnessOptions {
  initialEntries?: { state: unknown; url: string }[];
  initialAt?: number;
  touch?: boolean;
  cloneStateOnRead?: boolean;
}

function createHarness(opts: HarnessOptions = {}) {
  const entries = (opts.initialEntries ?? [
    { state: { idx: 0 }, url: "/prev" },
    { state: { idx: 1 }, url: "/chat" },
  ]).map((e) => ({ ...e }));
  let at = opts.initialAt ?? entries.length - 1;
  const pendingNavs: number[] = [];
  const popListeners: (() => void)[] = [];
  let throwNextWrite: Error | null = null;
  let backCalls = 0;
  let forwardCalls = 0;
  let pushCalls = 0;
  let replaceCalls = 0;

  // Fake clock for setTimeout / clearTimeout (zero real sleeps).
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; due: number }>();
  const fakeSetTimeout = (fn: () => void, ms = 0): number => {
    const id = nextTimerId++;
    timers.set(id, { fn, due: now + Math.max(0, ms) });
    return id;
  };
  const fakeClearTimeout = (id: number | undefined): void => {
    if (id !== undefined) timers.delete(id);
  };
  const runTimers = (advanceMs = 0): void => {
    now += advanceMs;
    for (;;) {
      let pick: [number, { fn: () => void; due: number }] | null = null;
      for (const entry of timers) {
        if (entry[1].due <= now && (!pick || entry[1].due < pick[1].due)) pick = entry;
      }
      if (!pick) break;
      timers.delete(pick[0]);
      pick[1].fn();
    }
  };

  const fakeHistory = {
    get state(): unknown {
      const s = entries[at]!.state;
      return opts.cloneStateOnRead && s && typeof s === "object" ? structuredClone(s) : s;
    },
    pushState(state: unknown, _title: string, url?: string | URL | null) {
      if (throwNextWrite) {
        const err = throwNextWrite;
        throwNextWrite = null;
        throw err;
      }
      pushCalls++;
      entries.length = at + 1;
      entries.push({ state, url: url ? String(url) : entries[at]!.url });
      at++;
    },
    replaceState(state: unknown, _title: string, url?: string | URL | null) {
      if (throwNextWrite) {
        const err = throwNextWrite;
        throwNextWrite = null;
        throw err;
      }
      replaceCalls++;
      entries[at] = { state, url: url ? String(url) : entries[at]!.url };
    },
    back() {
      backCalls++;
      pendingNavs.push(-1);
    },
    forward() {
      forwardCalls++;
      pendingNavs.push(1);
    },
  };

  const fakeWindow = {
    matchMedia: () => ({ matches: opts.touch ?? true }),
    addEventListener(type: string, fn: () => void) {
      if (type === "popstate") popListeners.push(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      if (type === "popstate") {
        const i = popListeners.indexOf(fn);
        if (i >= 0) popListeners.splice(i, 1);
      }
    },
  };

  // Minimal per-component hook runner supporting useRef + useEffect([open]).
  let activeComp: {
    ref?: { current: unknown };
    effectCleanup?: (() => void) | void;
    effectDeps?: unknown[] | undefined;
  } | null = null;

  const mockPreactCompat = {
    useRef<T>(initial: T): { current: T } {
      const c = activeComp!;
      if (!c.ref) c.ref = { current: initial };
      return c.ref as { current: T };
    },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]): void {
      const c = activeComp!;
      const changed = !c.effectDeps || !deps || deps.length !== c.effectDeps.length || deps.some((d, i) => !Object.is(d, c.effectDeps![i]));
      if (changed) {
        c.effectDeps = deps;
        if (typeof c.effectCleanup === "function") c.effectCleanup();
        c.effectCleanup = fn();
      }
    },
  };

  const exportsObj: Record<string, unknown> = {};
  const mockRequire = (spec: string): unknown => {
    if (spec === "preact/compat") return mockPreactCompat;
    throw new Error(`Unexpected require(${spec})`);
  };
  const runModule = new Function("exports", "require", "window", "history", "setTimeout", "clearTimeout", TRANSPILED);
  runModule(exportsObj, mockRequire, fakeWindow, fakeHistory, fakeSetTimeout, fakeClearTimeout);
  const useBackClose = exportsObj.useBackClose as (open: boolean, close: () => void) => void;

  const mount = (initialOpen: boolean, close: () => void) => {
    const comp: NonNullable<typeof activeComp> = {};
    let currentOpen = initialOpen;
    let currentClose = close;
    const render = () => {
      activeComp = comp;
      try {
        useBackClose(currentOpen, currentClose);
      } finally {
        activeComp = null;
      }
    };
    render();
    return {
      setOpen(next: boolean, nextClose = currentClose) {
        currentOpen = next;
        currentClose = nextClose;
        render();
      },
      unmount() {
        if (typeof comp.effectCleanup === "function") {
          const cleanup = comp.effectCleanup;
          comp.effectCleanup = undefined;
          cleanup();
        }
      },
    };
  };

  const person = (by: number): boolean => {
    const next = at + by;
    if (next < 0 || next >= entries.length) return false;
    at = next;
    for (const fn of [...popListeners]) fn();
    return true;
  };

  const land = (): number => {
    let landed = 0;
    while (pendingNavs.length > 0) {
      const by = pendingNavs.shift()!;
      if (person(by)) landed++;
    }
    return landed;
  };

  return {
    mount,
    person,
    land,
    runTimers,
    entries,
    history: fakeHistory,
    setThrowNextWrite: (err: Error | null) => { throwNextWrite = err; },
    get at() { return at; },
    get current() { return entries[at]!; },
    get pendingNavCount() { return pendingNavs.length; },
    get activeTimerCount() { return timers.size; },
    counts: () => ({ backCalls, forwardCalls, pushCalls, replaceCalls }),
  };
}

test("closing a layer, reusing its entry for another layer, and closing it calls history.back() once", () => {
  const h = createHarness();
  const a = h.mount(true, () => {});
  assert.equal(h.at, 2);

  // Close A, immediately open B reusing A's history entry, then close B before release timers run.
  a.setOpen(false);
  const b = h.mount(true, () => {});
  b.setOpen(false);

  h.runTimers(0);
  h.land();

  assert.equal(h.counts().backCalls, 1, "reused entry must trigger only one history.back()");
  assert.equal(h.at, 1, "must stay on /chat instead of navigating back to /prev");
  assert.equal(h.current.url, "/chat");
});

test("closing a lower layer while a higher layer's history.back() is in flight does not navigate off the page", () => {
  const h = createHarness();
  const a = h.mount(true, () => {});
  const b = h.mount(true, () => {});
  assert.equal(h.at, 3);

  // Close B and let its release timer call history.back() (async popstate has NOT landed yet).
  b.setOpen(false);
  h.runTimers(0);
  assert.equal(h.counts().backCalls, 1);

  // Before B's popstate lands, close A too and let its release timer run.
  a.setOpen(false);
  h.runTimers(0);

  // Now let all queued browser navigations land.
  h.land();

  assert.equal(h.at, 1, "must land on /chat, not step past it onto /prev");
  assert.equal(h.current.url, "/chat");
  assert.equal(h.counts().backCalls, 2, "B steps 3->2, then popstate on stale layer 1 steps 2->1");
});

test("out-of-order close allocates a distinct depth for a new layer so Back closes only the top layer", () => {
  const h = createHarness();
  let closedA = 0;
  let closedB = 0;
  let closedC = 0;

  const a = h.mount(true, () => { closedA++; });
  h.mount(true, () => { closedB++; });
  assert.equal(h.at, 3);

  // Close lower layer A while B stays open.
  a.setOpen(false);
  h.runTimers(0);
  assert.equal(h.counts().backCalls, 0);

  // Open layer C on top of B: must get depth 3 and push a new entry (not replace B's depth 2).
  h.mount(true, () => { closedC++; });
  assert.equal(h.at, 4, "C must push its own history entry above B");
  assert.equal((h.current.state as { stillfailLayer?: number }).stillfailLayer, 3);

  // Pressing Back once must close ONLY C, leaving B open.
  h.person(-1);
  assert.equal(closedC, 1);
  assert.equal(closedB, 0, "B must remain open after one Back press");
  assert.equal(closedA, 0);

  // Pressing Back again closes B and steps past stale A's entry to /chat.
  h.person(-1);
  h.land();
  assert.equal(closedB, 1);
  assert.equal(h.at, 1);
  assert.equal(h.current.url, "/chat");
});

test("popstate closes all deeper layers and skips stale entries even when a close callback throws", () => {
  const h = createHarness();
  const closed: string[] = [];

  const a = h.mount(true, () => { closed.push("a"); });
  h.mount(true, () => { closed.push("b"); });
  h.mount(true, () => {
    closed.push("c");
    throw new Error("close C failed");
  });
  // Close A first so entry 2 (stillfailLayer: 1) becomes stale.
  a.setOpen(false);
  h.runTimers(0);
  assert.equal(h.at, 4);

  // Browser jumps directly back from layer 3 (index 4) to stale layer 1 (index 2).
  assert.throws(() => h.person(-2), /close C failed/);
  assert.deepEqual(closed, ["c", "b"], "lower layer B must still close after C throws");

  // Orphan layer 1 must still step back to /chat (index 1).
  h.land();
  assert.equal(h.at, 1);
  assert.equal(h.current.url, "/chat");
});

test("failed history.pushState does not leak a layer and non-object history.state is not character-spread", () => {
  const h = createHarness({
    initialEntries: [
      { state: "plain-string-state", url: "/chat" },
    ],
    initialAt: 0,
  });

  // First open fails in pushState: must not leak into the layer stack.
  let leakedClosed = 0;
  h.setThrowNextWrite(new Error("SecurityError"));
  assert.throws(() => h.mount(true, () => { leakedClosed++; }), /SecurityError/);

  // Second open succeeds: must get depth 1 (not 2) and must not spread string characters into state.
  let okClosed = 0;
  h.mount(true, () => { okClosed++; });
  assert.equal(h.at, 1);
  assert.deepEqual(h.current.state, { stillfailLayer: 1 });

  h.person(-1);
  assert.equal(okClosed, 1);
  assert.equal(leakedClosed, 0, "failed hold must not have registered a close callback");
});

test("forward onto a dead-end stale layer steps back even when history.state returns cloned objects and cancels on navigation", () => {
  // 1. Cloned history.state getter: forward onto dead-end stale layer at the end of history must still step back after 200ms.
  const h = createHarness({ cloneStateOnRead: true });
  const a = h.mount(true, () => {});
  a.setOpen(false);
  // Navigate back manually onto /chat and flush A's release timer (a no-op at /chat), leaving stale entry at index 2.
  h.person(-1);
  h.runTimers(0);
  assert.equal(h.at, 1);
  // Forward onto dead-end stale entry at index 2.
  h.person(1);
  assert.equal(h.at, 2);
  // history.forward() has nowhere past index 2; after 200ms it must step back to /chat even with cloned history.state.
  h.land();
  h.runTimers(200);
  h.land();
  assert.equal(h.at, 1, "must step back from dead-end stale layer even when history.state clones");
  assert.equal(h.current.url, "/chat");

  // 2. If another navigation happens within 200ms, the pending dead-end fallback timer is cancelled.
  const h2 = createHarness();
  const a2 = h2.mount(true, () => {});
  a2.setOpen(false);
  h2.person(-1);
  h2.runTimers(0);
  h2.person(1); // lands on dead-end stale entry 2, schedules 200ms fallback
  h2.history.pushState({ idx: 2 }, "", "/next");
  assert.equal(h2.activeTimerCount, 0, "fallback timer must be cancelled immediately on pushState");
  const backsBefore = h2.counts().backCalls;
  h2.runTimers(200);
  assert.equal(h2.counts().backCalls, backsBefore, "fallback timer must not fire after pushState");
  assert.equal(h2.current.url, "/next");
});

test("opening a replacement layer synchronously inside a popstate close callback does not immediately close it", () => {
  const h = createHarness();
  let confirmClosed = 0;
  let confirmHandle: ReturnType<typeof h.mount> | null = null;
  h.mount(true, () => {
    // Unsaved-changes pattern: dismissing a dialog on Back opens a confirmation dialog.
    confirmHandle = h.mount(true, () => { confirmClosed++; });
  });
  assert.equal(h.at, 2);

  h.person(-1);
  assert.ok(confirmHandle !== null, "confirmation dialog must have mounted");
  assert.equal(confirmClosed, 0, "newly opened confirmation dialog must not be immediately popped by the same popstate");
  assert.equal(h.at, 2, "confirmation dialog holds its own layer entry");
  assert.equal((h.current.state as { stillfailLayer?: number }).stillfailLayer, 1);
});

test("non-touch screens leave history untouched and touch Back calls the latest close callback", () => {
  const desktop = createHarness({ touch: false });
  const d = desktop.mount(true, () => {});
  assert.equal(desktop.at, 1);
  assert.equal(desktop.counts().pushCalls, 0);
  d.setOpen(false);
  desktop.runTimers(0);
  assert.equal(desktop.counts().backCalls, 0);

  const phone = createHarness({ touch: true });
  const called: string[] = [];
  const layer = phone.mount(true, () => { called.push("first"); });
  layer.setOpen(true, () => { called.push("latest"); });
  phone.person(-1);
  assert.deepEqual(called, ["latest"]);
  assert.equal(phone.at, 1);
});
