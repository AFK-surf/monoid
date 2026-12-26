// Deterministic lifecycle and guard tests for web/ui/src/toast.tsx and web/src/scrollbars.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import vm from "node:vm";
import * as preact from "preact";
import * as preactCompat from "preact/compat";
import * as jsxRuntime from "preact/jsx-runtime";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

const cssProxy = new Proxy({}, { get: (_, k) => String(k) });

interface CapturedToastRoot {
  key: unknown;
  onOpenChange: ((open: boolean) => void) | undefined;
  title: string;
}

function loadToastModule() {
  const roots: CapturedToastRoot[] = [];
  const source = readFileSync(new URL("../web/ui/src/toast.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: "../web/ui/src/toast.tsx",
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      jsxImportSource: "preact",
      esModuleInterop: true,
    },
  });

  const ToastRoot = (props: { children?: unknown; onOpenChange?: (open: boolean) => void }) => {
    return preact.h("div", { "data-toast-root": "1" }, props.children as never);
  };
  const ToastTitle = (props: { children?: unknown }) => preact.h("span", { "data-toast-title": "1" }, props.children as never);
  const ToastProviderStub = (props: { children?: unknown }) => preact.h(preact.Fragment, null, props.children as never);
  const ToastViewport = () => null;

  // Intercept jsx/jsxs calls for Toast.Root to capture exact React/Preact `key` + `onOpenChange`.
  const wrapJsx = (fn: (type: never, props: never, key?: never) => unknown) => (type: unknown, props: Record<string, unknown>, key?: unknown) => {
    if (type === ToastRoot) {
      const titleChild = props.children as { props?: { children?: unknown } } | undefined;
      const rawTitle = titleChild?.props?.children;
      roots.push({
        key,
        onOpenChange: props.onOpenChange as ((open: boolean) => void) | undefined,
        title: typeof rawTitle === "string" ? rawTitle : "",
      });
    }
    return fn(type as never, props as never, key as never);
  };

  const mod = { exports: {} as Record<string, any> };
  const req = (spec: string): unknown => {
    if (spec === "preact") return preact;
    if (spec === "preact/compat") return preactCompat;
    if (spec === "preact/jsx-runtime") {
      return {
        Fragment: jsxRuntime.Fragment,
        jsx: wrapJsx(jsxRuntime.jsx),
        jsxs: wrapJsx(jsxRuntime.jsxs),
      };
    }
    if (spec === "radix-ui") {
      return {
        Toast: {
          Provider: ToastProviderStub,
          Root: ToastRoot,
          Title: ToastTitle,
          Viewport: ToastViewport,
        },
      };
    }
    if (spec.endsWith(".css.ts")) return cssProxy;
    if (spec === "./words.tsx") {
      const Plain = ({ text }: { text: string }) => text;
      return { Words: preactCompat.createContext(Plain) };
    }
    throw new Error(`Unexpected require(${spec}) from toast.tsx`);
  };
  const fn = new Function("exports", "require", "module", outputText) as (
    exports: Record<string, unknown>,
    require: (spec: string) => unknown,
    module: { exports: Record<string, unknown> },
  ) => void;
  fn(mod.exports, req, mod);
  return { mod: mod.exports, roots };
}

function loadScrollbarsModule() {
  const source = readFileSync(new URL("../web/src/scrollbars.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: "../web/src/scrollbars.ts",
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, any> };
  const req = (spec: string): unknown => {
    if (spec.endsWith(".css.ts")) return cssProxy;
    throw new Error(`Unexpected require(${spec}) from scrollbars.ts`);
  };
  const fn = new Function("exports", "require", "module", outputText) as (
    exports: Record<string, unknown>,
    require: (spec: string) => unknown,
    module: { exports: Record<string, unknown> },
  ) => void;
  fn(mod.exports, req, mod);
  return mod.exports;
}

class FakeElement {
  nodeType = 1;
  localName = "div";
  tagName = "DIV";
  data = "";
  className = "";
  childNodes: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  dataset: Record<string, string | undefined> = {};
  style: Record<string, string> = {};
  listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
  isConnected = true;
  clientWidth = 200;
  clientHeight = 200;
  clientLeft = 0;
  clientTop = 0;
  scrollWidth = 200;
  scrollHeight = 200;
  scrollTop = 0;
  scrollLeft = 0;
  rect = { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 };
  overflowY = "auto";
  overflowX = "auto";
  pointerCaptureError: Error | null = null;
  classList = {
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  };

  constructor(tag = "div") {
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
  }

  get parentElement(): FakeElement | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get firstChild(): FakeElement | null { return this.childNodes[0] ?? null; }
  get nextSibling(): FakeElement | null {
    const s = this.parentNode?.childNodes ?? [];
    return s[s.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) {
      const t = new FakeElement("#text");
      t.nodeType = 3;
      t.data = String(v);
      this.appendChild(t);
    }
  }
  appendChild(n: FakeElement): FakeElement { return this.insertBefore(n, null); }
  append(...nodes: FakeElement[]): void { for (const n of nodes) this.appendChild(n); }
  insertBefore(n: FakeElement, ref: FakeElement | null): FakeElement {
    n.parentNode?.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(n);
    else this.childNodes.splice(i, 0, n);
    n.parentNode = this;
    return n;
  }
  removeChild(n: FakeElement): FakeElement {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  remove(): void { this.parentNode?.removeChild(this); }
  setAttribute() {}
  removeAttribute() {}
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, init: Record<string, unknown> = {}): Record<string, unknown> {
    const ev: Record<string, unknown> = {
      type,
      target: this,
      currentTarget: this,
      preventDefault() {},
      stopPropagation() {},
      ...init,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn.call(this, ev);
    return ev;
  }
  getBoundingClientRect() { return this.rect; }
  setPointerCapture(): void {
    if (this.pointerCaptureError) throw this.pointerCaptureError;
  }
  releasePointerCapture(): void {}
  hasPointerCapture(): boolean { return false; }
}

class FakeDoc {
  documentElement = new FakeElement("html");
  body = new FakeElement("body");
  scrollingElement: FakeElement | null = null;
  listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
  pointTarget: FakeElement | null = null;

  constructor() {
    this.documentElement.appendChild(this.body);
    this.scrollingElement = this.documentElement;
  }
  createElement(tag: string): FakeElement { return new FakeElement(tag); }
  createElementNS(_ns: string, tag: string): FakeElement { return new FakeElement(tag); }
  createTextNode(data: string): FakeElement {
    const n = new FakeElement("#text");
    n.nodeType = 3;
    n.data = String(data);
    return n;
  }
  createComment(data = ""): FakeElement {
    const n = new FakeElement("#comment");
    n.nodeType = 8;
    n.data = data;
    return n;
  }
  elementFromPoint(): FakeElement | null { return this.pointTarget; }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, init: Record<string, unknown> = {}): void {
    const ev = { type, target: this.body, preventDefault() {}, ...init };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
}

function setupScrollbarEnv(opts: { matchFine?: boolean; omitMatchMedia?: boolean; omitResizeObserver?: boolean } = {}) {
  const doc = new FakeDoc();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const win: Record<string, unknown> = {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn({ type });
    },
  };
  if (!opts.omitMatchMedia) {
    win.matchMedia = () => ({ matches: opts.matchFine ?? true });
  }

  const observers: { observed: Set<FakeElement>; disconnected: boolean; trigger(): void }[] = [];
  class FakeResizeObserver {
    cb: () => void;
    observed = new Set<FakeElement>();
    disconnected = false;
    constructor(cb: () => void) {
      this.cb = cb;
      observers.push(this);
    }
    observe(el: FakeElement) { this.observed.add(el); }
    unobserve(el: FakeElement) { this.observed.delete(el); }
    disconnect() { this.observed.clear(); this.disconnected = true; }
    trigger() { this.cb(); }
  }

  let rafId = 0;
  const rafs = new Map<number, () => void>();
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };

  setGlobal("document", doc);
  setGlobal("window", win);
  setGlobal("Element", FakeElement);
  setGlobal("HTMLElement", FakeElement);
  setGlobal("ResizeObserver", opts.omitResizeObserver ? undefined : FakeResizeObserver);
  setGlobal("requestAnimationFrame", (cb: () => void) => {
    const id = ++rafId;
    rafs.set(id, cb);
    return id;
  });
  setGlobal("cancelAnimationFrame", (id: number) => { rafs.delete(id); });
  setGlobal("getComputedStyle", (el: FakeElement) => ({
    overflowY: el.overflowY,
    overflowX: el.overflowX,
    scrollPaddingTop: "0px",
    scrollPaddingBottom: "0px",
    scrollPaddingRight: "0px",
    borderTopRightRadius: "0px",
    borderBottomRightRadius: "0px",
    borderBottomLeftRadius: "0px",
  }));

  const flushRafs = () => {
    const batch = [...rafs.entries()];
    rafs.clear();
    for (const [, cb] of batch) cb();
  };

  const restore = () => {
    for (const [key, desc] of prevDescriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };

  return { doc, win, winListeners, observers, flushRafs, restore };
}

test("ToastProvider assigns distinct keys within the same millisecond and ignores stale onOpenChange(false)", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const { mod, roots } = loadToastModule();
  const { ToastProvider, useToast } = mod;

  const doc = new FakeDoc();
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  const options = preact.options as Record<string, unknown>;
  const prevRaf = options.requestAnimationFrame;
  const prevDebounce = options.debounceRendering;
  const queued: (() => void)[] = [];
  options.requestAnimationFrame = (fn: () => void) => { queued.push(fn); };
  options.debounceRendering = (fn: () => void) => { queued.push(fn); };

  const container = doc.createElement("div");
  const flush = () => { while (queued.length > 0) queued.shift()!(); };
  let triggerToast!: (msg: string) => void;

  function Trigger() {
    triggerToast = useToast();
    return null;
  }

  try {
    preact.render(preact.h(ToastProvider, null, preact.h(Trigger, null)), container as never);
    flush();

    triggerToast("First");
    flush();
    const first = roots.at(-1);
    assert.ok(first);
    assert.equal(container.textContent, "First");

    // Second toast inside the exact same millisecond must get a distinct key.
    triggerToast("Second");
    flush();
    const second = roots.at(-1);
    assert.ok(second);
    assert.equal(container.textContent, "Second");
    assert.notEqual(second.key, first.key, "same-millisecond toasts must have distinct keys");

    // Stale close callback from the first toast must NOT dismiss the newer toast.
    first.onOpenChange?.(false);
    flush();
    assert.equal(container.textContent, "Second");

    // Current toast closing still clears it.
    second.onOpenChange?.(false);
    flush();
    assert.equal(container.textContent, "");
  } finally {
    preact.render(null, container as never);
    flush();
    options.requestAnimationFrame = prevRaf;
    options.debounceRendering = prevDebounce;
    if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test("failure formats empty-message Error, cross-realm Error, and structured message objects", () => {
  const { mod } = loadToastModule();
  const { failure } = mod;

  assert.equal(failure(new Error("disk full")), "disk full");
  assert.equal(failure(new Error("")), "Error");
  assert.equal(failure(Object.assign(new Error(""), { name: "AbortError" })), "AbortError");
  const crossRealmErr = vm.runInNewContext("new Error('cross-realm boom')");
  assert.equal(failure(crossRealmErr), "cross-realm boom");
  assert.equal(failure({ message: "Network offline" }), "Network offline");
  assert.equal(failure("plain string"), "plain string");
  assert.equal(failure(404), "404");
});

test("startScrollbars is idempotent and guards missing matchMedia or ResizeObserver", () => {
  const scrollbarsMod1 = loadScrollbarsModule();
  const envMissingMedia = setupScrollbarEnv({ omitMatchMedia: true });
  try {
    assert.doesNotThrow(() => scrollbarsMod1.startScrollbars());
    assert.equal(envMissingMedia.doc.documentElement.dataset.floatingScrollbars, undefined);
  } finally {
    envMissingMedia.restore();
  }

  const scrollbarsMod2 = loadScrollbarsModule();
  const envMissingObserver = setupScrollbarEnv({ omitResizeObserver: true });
  try {
    assert.doesNotThrow(() => scrollbarsMod2.startScrollbars());
    assert.equal(envMissingObserver.doc.documentElement.dataset.floatingScrollbars, undefined);
  } finally {
    envMissingObserver.restore();
  }

  const scrollbarsMod3 = loadScrollbarsModule();
  const env = setupScrollbarEnv();
  try {
    const stop1 = scrollbarsMod3.startScrollbars();
    const stop2 = scrollbarsMod3.startScrollbars();
    assert.equal(env.doc.listeners.get("scroll")?.size, 1, "second startScrollbars call must not duplicate listeners");
    assert.equal(env.observers.length, 2, "second startScrollbars call must not duplicate ResizeObservers");
    assert.equal(typeof stop1, "function");
    assert.equal(stop1, stop2);
    stop1();
    assert.equal(env.doc.listeners.get("scroll")?.size ?? 0, 0);
    assert.equal(env.winListeners.get("resize")?.size ?? 0, 0);
    assert.equal(env.doc.documentElement.dataset.floatingScrollbars, undefined);
  } finally {
    env.restore();
  }
});

test("scrollbars drag survives setPointerCapture throw, filters pointerId, and recovers on lostpointercapture", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scrollbarsMod = loadScrollbarsModule();
  const env = setupScrollbarEnv();
  let stop: (() => void) | undefined;
  try {
    stop = scrollbarsMod.startScrollbars();
    const host = new FakeElement("div");
    const pane1 = new FakeElement("div");
    pane1.clientHeight = 200;
    pane1.scrollHeight = 800;
    pane1.rect = { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 };
    const pane2 = new FakeElement("div");
    pane2.clientHeight = 200;
    pane2.scrollHeight = 800;
    pane2.rect = { left: 220, top: 0, width: 200, height: 200, right: 420, bottom: 200 };
    host.append(pane1, pane2);
    env.doc.body.appendChild(host);

    env.doc.dispatch("scroll", { target: pane1 });
    env.flushRafs();
    const thumb = host.childNodes.find((n) => n.dataset.axis === "y");
    assert.ok(thumb, "vertical floating thumb should be placed beside scrolled pane");

    thumb.pointerCaptureError = new Error("NotFoundError");
    assert.doesNotThrow(() => {
      thumb.dispatch("pointerdown", { button: 0, pointerId: 1, clientY: 50 });
    });
    assert.equal(thumb.dataset.drag, "");

    // Move from another pointerId must be ignored.
    thumb.dispatch("pointermove", { pointerId: 99, clientY: 150 });
    assert.equal(pane1.scrollTop, 0);

    // Move from active pointerId scrolls pane1.
    thumb.dispatch("pointermove", { pointerId: 1, clientY: 100 });
    assert.ok(pane1.scrollTop > 0);

    // lostpointercapture must release dragging so scrolling another pane works again.
    thumb.dispatch("lostpointercapture", { pointerId: 1 });
    assert.equal(thumb.dataset.drag, undefined);
    assert.equal(thumb.listeners.get("pointermove")?.size ?? 0, 0);

    env.doc.dispatch("scroll", { target: pane2 });
    env.flushRafs();
    assert.ok(env.observers[1]!.observed.has(pane2), "after lostpointercapture, scrolling pane2 must attach moving bar to pane2");
  } finally {
    if (typeof stop === "function") stop();
    env.restore();
  }
});

test("scrollbars unobserves disconnected or handed-off moving panes and clamps tiny/corrupt thumb geometry", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scrollbarsMod = loadScrollbarsModule();
  const env = setupScrollbarEnv();
  let stop: (() => void) | undefined;
  try {
    stop = scrollbarsMod.startScrollbars();
    const host = new FakeElement("div");
    const paneA = new FakeElement("div");
    paneA.clientHeight = 200;
    paneA.scrollHeight = 600;
    paneA.rect = { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 };
    const paneB = new FakeElement("div");
    paneB.clientHeight = 200;
    paneB.scrollHeight = 600;
    paneB.rect = { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 };
    const paneC = new FakeElement("div");
    paneC.clientHeight = 200;
    paneC.scrollHeight = 600;
    paneC.rect = { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 };
    host.append(paneA, paneB, paneC);
    env.doc.body.appendChild(host);

    // Disconnected moving pane must be unobserved on redraw.
    env.doc.dispatch("scroll", { target: paneA });
    env.flushRafs();
    assert.ok(env.observers[1]!.observed.has(paneA));
    paneA.isConnected = false;
    (env.win.dispatch as (type: string) => void)("resize");
    env.flushRafs();
    assert.equal(env.observers[1]!.observed.has(paneA), false, "disconnected moving pane must be unobserved");

    // Handing off moving.el to under when previous hover disconnects must unobserve moving.resize.
    env.doc.dispatch("scroll", { target: paneB });
    env.flushRafs();
    assert.ok(env.observers[1]!.observed.has(paneB));

    env.doc.dispatch("pointerover", { pointerType: "mouse", target: paneC, clientX: 196, clientY: 50 });
    env.flushRafs();
    t.mock.timers.tick(1);
    env.flushRafs();
    assert.ok(env.observers[0]!.observed.has(paneC), "under should observe paneC");

    paneC.isConnected = false;
    env.doc.pointTarget = paneB;
    (env.win.dispatch as (type: string) => void)("resize");
    env.flushRafs();
    assert.equal(env.observers[1]!.observed.has(paneB), false, "handed-off moving pane must be unobserved from moving.resize");

    // Tiny collapsing pane (clientHeight=2) must never produce negative height, and NaN dataset.at must recover.
    const tiny = new FakeElement("div");
    tiny.clientHeight = 2;
    tiny.scrollHeight = 100;
    tiny.rect = { left: 10, top: 20, width: 100, height: 2, right: 110, bottom: 22 };
    host.append(tiny);
    env.doc.dispatch("scroll", { target: tiny });
    env.flushRafs();
    const thumb = host.childNodes.find((n) => n.dataset.axis === "y" && n.dataset.on === "");
    assert.ok(thumb);
    assert.equal(thumb.style.height, "0px");

    thumb.dataset.at = "NaN NaN";
    env.doc.dispatch("scroll", { target: tiny });
    env.flushRafs();
    assert.doesNotMatch(thumb.style.transform ?? "", /NaN/);
    assert.doesNotMatch(thumb.dataset.at ?? "", /NaN/);
  } finally {
    if (typeof stop === "function") stop();
    env.restore();
  }
});
