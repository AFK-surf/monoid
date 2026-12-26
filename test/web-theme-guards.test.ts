// Deterministic unit tests for web/src/theme.ts lifecycle and environment guards.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import * as preact from "preact";
import * as preactCompat from "preact/compat";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

class FakeNode {
  nodeType = 1;
  localName = "div";
  data = "";
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  dataset: Record<string, string | undefined> = {};
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): FakeNode | null {
    const s = this.parentNode?.childNodes ?? [];
    return s[s.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join("");
  }
  appendChild(n: FakeNode): FakeNode { return this.insertBefore(n, null); }
  insertBefore(n: FakeNode, ref: FakeNode | null): FakeNode {
    n.parentNode?.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(n);
    else this.childNodes.splice(i, 0, n);
    n.parentNode = this;
    return n;
  }
  removeChild(n: FakeNode): FakeNode {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  remove(): void { this.parentNode?.removeChild(this); }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
}

class FakeDocument {
  documentElement = new FakeNode();
  body = new FakeNode();
  constructor() {
    this.documentElement.appendChild(this.body);
  }
  createElement(): FakeNode { return new FakeNode(); }
  createElementNS(): FakeNode { return new FakeNode(); }
  createTextNode(data: string): FakeNode {
    const n = new FakeNode();
    n.nodeType = 3;
    n.data = String(data);
    return n;
  }
  createComment(): FakeNode {
    const n = new FakeNode();
    n.nodeType = 8;
    return n;
  }
}

function loadTheme(deps: {
  prefsMod: Record<string, unknown>;
  followMotion?: (choice: () => string | undefined) => () => void;
  eventName?: string;
  onAnnounce?: () => void;
}): Record<string, any> {
  const eventName = deps.eventName ?? "stillfail:appearance";
  const source = readFileSync(new URL("../web/src/theme.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: "../web/src/theme.ts",
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const req = (spec: string): unknown => {
    if (spec === "preact/compat") return preactCompat;
    if (spec === "./prefs.ts") return deps.prefsMod;
    if (spec === "@stillfail/ui/motion.ts") {
      return { followMotion: deps.followMotion ?? (() => () => {}) };
    }
    if (spec === "./appearanceEvent.ts") {
      return {
        APPEARANCE_EVENT: eventName,
        announceAppearance: deps.onAnnounce ?? (() => {}),
      };
    }
    throw new Error(`Unexpected require(${spec}) from theme.ts`);
  };
  const fn = new Function("exports", "require", "module", outputText) as (
    exports: Record<string, unknown>,
    require: (spec: string) => unknown,
    module: { exports: Record<string, unknown> },
  ) => void;
  fn(mod.exports, req, mod);
  return mod.exports;
}

function withGlobals(overrides: Record<string, unknown>, run: () => void): void {
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, val] of Object.entries(overrides)) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (val === undefined) delete (globalThis as Record<string, unknown>)[key];
    else Object.defineProperty(globalThis, key, { value: val, configurable: true, writable: true });
  }
  try {
    run();
  } finally {
    for (const [key, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

function makeFakeWindow() {
  const winListeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, fn: () => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn();
    },
    listenerCount(type: string) {
      return winListeners.get(type)?.size ?? 0;
    },
  };
}

function withPreactQueue(run: (flush: () => void) => void): void {
  const options = preact.options as Record<string, unknown>;
  const prevRaf = options.requestAnimationFrame;
  const prevDebounce = options.debounceRendering;
  const queued: (() => void)[] = [];
  options.requestAnimationFrame = (fn: () => void) => { queued.push(fn); };
  options.debounceRendering = (fn: () => void) => { queued.push(fn); };
  const flush = () => { while (queued.length > 0) queued.shift()!(); };
  try {
    run(flush);
  } finally {
    options.requestAnimationFrame = prevRaf;
    options.debounceRendering = prevDebounce;
  }
}

test("followAppearance is idempotent, returns teardown, and survives missing matchMedia or document", () => {
  const doc = new FakeDocument();
  const listeners = new Set<() => void>();
  let currentPrefs: { appearance: "system" | "light" | "dark"; motion?: string } = { appearance: "dark" };
  let motionCalls = 0;
  let announces = 0;

  // Missing document and matchMedia must not throw.
  const themeNoDom = loadTheme({
    prefsMod: {
      prefs: () => currentPrefs,
      onPrefs: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    },
    followMotion: () => {
      motionCalls += 1;
      throw new Error("matchMedia missing");
    },
    onAnnounce: () => { announces += 1; },
  });
  withGlobals({ document: undefined, matchMedia: undefined }, () => {
    let stop: (() => void) | undefined;
    assert.doesNotThrow(() => { stop = themeNoDom.followAppearance(); });
    assert.equal(motionCalls, 0);
    assert.equal(typeof stop, "function");
    stop?.();
  });

  // Missing matchMedia with document present still applies appearance.
  listeners.clear();
  motionCalls = 0;
  announces = 0;
  const themeNoMedia = loadTheme({
    prefsMod: {
      prefs: () => currentPrefs,
      onPrefs: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    },
    followMotion: () => {
      motionCalls += 1;
      throw new Error("matchMedia missing");
    },
    onAnnounce: () => { announces += 1; },
  });
  withGlobals({ document: doc, matchMedia: undefined }, () => {
    let stop: (() => void) | undefined;
    assert.doesNotThrow(() => { stop = themeNoMedia.followAppearance(); });
    assert.equal(doc.documentElement.dataset.theme, "dark");
    assert.equal(announces, 1);
    assert.equal(motionCalls, 0);
    stop?.();
  });

  // Repeated calls are idempotent and teardown unsubscribes all watchers.
  listeners.clear();
  motionCalls = 0;
  currentPrefs = { appearance: "light" };
  const themeWithMedia = loadTheme({
    prefsMod: {
      prefs: () => currentPrefs,
      onPrefs: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    },
    followMotion: () => {
      motionCalls += 1;
      return () => {};
    },
  });
  withGlobals({ document: doc, matchMedia: () => ({ matches: false }) }, () => {
    const stop1 = themeWithMedia.followAppearance();
    const stop2 = themeWithMedia.followAppearance();
    assert.equal(motionCalls, 1, "second followAppearance call must not re-register followMotion");
    assert.equal(listeners.size, 2, "second followAppearance call must not duplicate onPrefs listeners");
    assert.equal(stop1, stop2);
    assert.equal(doc.documentElement.dataset.theme, "light");

    stop1();
    assert.equal(listeners.size, 0, "teardown must unsubscribe all onPrefs watchers");

    currentPrefs = { appearance: "dark" };
    for (const fn of listeners) fn();
    assert.equal(doc.documentElement.dataset.theme, "light");
  });
});

test("useDark survives missing matchMedia and reacts to explicit appearance events", () => {
  const fakeWindow = makeFakeWindow();
  const doc = new FakeDocument();
  const { useDark } = loadTheme({
    prefsMod: { prefs: () => ({ appearance: "system" }), onPrefs: () => () => {} },
    eventName: "stillfail:appearance",
  });

  function Probe() {
    return preact.h("span", null, useDark() ? "dark" : "light");
  }

  withPreactQueue((flush) => {
    const root = doc.createElement();
    withGlobals({ document: doc, window: fakeWindow, matchMedia: undefined }, () => {
      assert.doesNotThrow(() => {
        preact.render(preact.h(Probe, null), root as never);
        flush();
      });
      assert.equal(root.textContent, "light");
      assert.equal(fakeWindow.listenerCount("stillfail:appearance"), 1);

      doc.documentElement.dataset.theme = "dark";
      fakeWindow.emit("stillfail:appearance");
      flush();
      assert.equal(root.textContent, "dark");

      preact.render(null, root as never);
      flush();
      assert.equal(fakeWindow.listenerCount("stillfail:appearance"), 0);
    });
  });
});

test("useDark supports legacy MediaQueryList addListener/removeListener and cleans up on unmount", () => {
  const fakeWindow = makeFakeWindow();
  const doc = new FakeDocument();
  const { useDark } = loadTheme({
    prefsMod: { prefs: () => ({ appearance: "system" }), onPrefs: () => () => {} },
    eventName: "stillfail:appearance",
  });

  function Probe() {
    return preact.h("span", null, useDark() ? "dark" : "light");
  }

  const legacyListeners = new Set<() => void>();
  const legacyMedia = {
    matches: false,
    addListener(fn: () => void) { legacyListeners.add(fn); },
    removeListener(fn: () => void) { legacyListeners.delete(fn); },
  };

  withPreactQueue((flush) => {
    const root = doc.createElement();
    withGlobals({ document: doc, window: fakeWindow, matchMedia: () => legacyMedia }, () => {
      preact.render(preact.h(Probe, null), root as never);
      flush();
      assert.equal(root.textContent, "light");
      assert.equal(legacyListeners.size, 1);

      legacyMedia.matches = true;
      for (const fn of legacyListeners) fn();
      flush();
      assert.equal(root.textContent, "dark");

      preact.render(null, root as never);
      flush();
      assert.equal(legacyListeners.size, 0, "unmount must call legacy removeListener");
    });
  });
});

test("useDark re-syncs appearance and media changes made between render and effect mount", () => {
  const fakeWindow = makeFakeWindow();
  const doc = new FakeDocument();
  const { useDark } = loadTheme({
    prefsMod: { prefs: () => ({ appearance: "system" }), onPrefs: () => () => {} },
    eventName: "stillfail:appearance",
  });

  function Probe() {
    return preact.h("span", null, useDark() ? "dark" : "light");
  }

  withPreactQueue((flush) => {
    // 1. Explicit theme mutated between render and effect flush.
    const root1 = doc.createElement();
    withGlobals({
      document: doc,
      window: fakeWindow,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    }, () => {
      preact.render(preact.h(Probe, null), root1 as never);
      doc.documentElement.dataset.theme = "dark";
      flush();
      assert.equal(root1.textContent, "dark");
      preact.render(null, root1 as never);
      flush();
    });

    // 2. System media preference changed between render and effect flush.
    delete doc.documentElement.dataset.theme;
    const media = { matches: false, addEventListener() {}, removeEventListener() {} };
    const root2 = doc.createElement();
    withGlobals({ document: doc, window: fakeWindow, matchMedia: () => media }, () => {
      preact.render(preact.h(Probe, null), root2 as never);
      media.matches = true;
      flush();
      assert.equal(root2.textContent, "dark");
      preact.render(null, root2 as never);
      flush();
    });
  });
});
