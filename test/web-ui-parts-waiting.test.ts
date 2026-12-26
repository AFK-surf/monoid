// Deterministic DOM lifecycle tests for web/ui/src/parts.tsx and web/ui/src/waiting.tsx.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import * as preact from "preact";
import * as preactCompat from "preact/compat";
import * as jsxRuntime from "preact/jsx-runtime";
import * as backCloseMod from "../web/ui/src/backClose.ts";
import * as bonesMod from "../web/ui/src/bones.ts";
import * as inBonesMod from "../web/ui/src/inBones.ts";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

class FakeStyle {
  private props = new Map<string, string>();
  transform = "";
  left = "";
  top = "";
  width = "";
  height = "";
  borderRadius = "";
  setProperty(name: string, value: string): void { this.props.set(name, value); }
  getPropertyValue(name: string): string { return this.props.get(name) ?? ""; }
  removeProperty(name: string): void { this.props.delete(name); }
}

class FakeNode {
  nodeType = 1;
  localName = "div";
  tagName = "DIV";
  data = "";
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  style = new FakeStyle();
  dataset: Record<string, string | undefined> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
  rect = { left: 0, top: 0, width: 240, height: 400, right: 240, bottom: 400 };
  ownerDocument: FakeDocument | null = null;
  pointerCaptureError: Error | null = null;
  capturedPointers: number[] = [];

  constructor(tag = "div", ownerDocument: FakeDocument | null = null) {
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): FakeNode | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get children(): FakeNode[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) {
      const t = new FakeNode("#text", this.ownerDocument);
      t.nodeType = 3;
      t.data = String(v);
      this.appendChild(t);
    }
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
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[key] = String(value);
    }
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      delete this.dataset[key];
    }
  }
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
      defaultPrevented: false,
      preventDefault() { ev.defaultPrevented = true; },
      stopPropagation() {},
      ...init,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn.call(this, ev);
    return ev;
  }
  getContext() {
    return {
      fillStyle: "",
      clearRect() {},
      fillRect() {},
      getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255]) }),
    };
  }
  getBoundingClientRect() { return this.rect; }
  setPointerCapture(id: number): void {
    if (this.pointerCaptureError) throw this.pointerCaptureError;
    this.capturedPointers.push(id);
  }
  releasePointerCapture(): void {}
  hasPointerCapture(): boolean { return false; }
  querySelectorAll(): FakeNode[] { return []; }
  matches(): boolean { return false; }
  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  focus(): void {}
  blur(): void {}
}

class FakeDocument {
  documentElement: FakeNode;
  body: FakeNode;
  fonts?: { ready: Promise<unknown> };
  activeElement: FakeNode | null = null;
  listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor() {
    this.documentElement = new FakeNode("html", this);
    this.body = new FakeNode("body", this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): FakeNode { return new FakeNode(tag, this); }
  createElementNS(_ns: string, tag: string): FakeNode { return new FakeNode(tag, this); }
  createTextNode(data: string): FakeNode {
    const n = new FakeNode("#text", this);
    n.nodeType = 3;
    n.data = String(data);
    return n;
  }
  createComment(data = ""): FakeNode {
    const n = new FakeNode("#comment", this);
    n.nodeType = 8;
    n.data = data;
    return n;
  }
  createTreeWalker() { return { nextNode: () => null }; }
  createRange() {
    return {
      selectNodeContents() {},
      setStart() {},
      setEnd() {},
      getClientRects: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }),
    };
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
}

function findNode(root: FakeNode, pred: (n: FakeNode) => boolean): FakeNode | null {
  if (pred(root)) return root;
  for (const child of root.childNodes) {
    const hit = findNode(child, pred);
    if (hit) return hit;
  }
  return null;
}

class MemStorage {
  map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
}

const cssProxy = new Proxy({}, { get: (_, k) => String(k) });
const noopComponent = ({ children }: { children?: unknown }) => children ?? null;
const nullComponent = () => null;
const radixPassThrough = new Proxy({}, {
  get: () => new Proxy({}, {
    get: (_, sub) => (sub === "Portal" || sub === "Content" ? nullComponent : noopComponent),
  }),
});

const toastSink: string[] = [];

function loadTsx(relPath: string, extraRequire: Record<string, unknown> = {}): Record<string, any> {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: relPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      jsxImportSource: "preact",
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const req = (spec: string): unknown => {
    if (spec in extraRequire) return extraRequire[spec];
    if (spec === "preact") return preact;
    if (spec === "preact/compat") return preactCompat;
    if (spec === "preact/jsx-runtime") return jsxRuntime;
    if (spec === "radix-ui") return radixPassThrough;
    if (spec.endsWith(".css.ts")) return cssProxy;
    if (spec === "./bones.ts") return bonesMod;
    if (spec === "./inBones.ts") return inBonesMod;
    if (spec === "./backClose.ts") return backCloseMod;
    if (spec === "./words.tsx") {
      const Plain = ({ text }: { text: string }) => text;
      return { Words: preactCompat.createContext(Plain) };
    }
    if (spec === "./i18n.ts") {
      return {
        t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      };
    }
    if (spec === "./toast.tsx") {
      return {
        failure: (e: unknown) => (e instanceof Error ? e.message : String(e)),
        useToast: () => (msg: string) => { toastSink.push(msg); },
      };
    }
    if (spec === "./icons.tsx") {
      return new Proxy({}, { get: () => nullComponent });
    }
    if (spec === "./button.tsx" || spec === "./fields.tsx" || spec === "./standPage.tsx" || spec === "./Avatar.tsx") {
      return new Proxy({ ICON: { size: 16, strokeWidth: 1.7 } }, {
        get: (target, k) => (k in target ? (target as Record<PropertyKey, unknown>)[k] : noopComponent),
      });
    }
    throw new Error(`Unexpected require(${spec}) from ${relPath}`);
  };
  const fn = new Function("exports", "require", "module", outputText) as (
    exports: Record<string, unknown>,
    require: (spec: string) => unknown,
    module: { exports: Record<string, unknown> },
  ) => void;
  fn(mod.exports, req, mod);
  return mod.exports;
}

const waitingMod = loadTsx("../web/ui/src/waiting.tsx");
const partsMod = loadTsx("../web/ui/src/parts.tsx", { "./waiting.tsx": waitingMod });

function mountEnv(opts: {
  storage?: unknown;
  clipboard?: unknown;
  fontsReady?: Promise<unknown>;
  omitObservers?: boolean;
} = {}) {
  toastSink.length = 0;
  const doc = new FakeDocument();
  if (opts.fontsReady) doc.fonts = { ready: opts.fontsReady };
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };

  let rafSeq = 0;
  const rafQueue = new Map<number, () => void>();
  const rafCalls: number[] = [];
  const cancelledRafs: number[] = [];

  class FakeResizeObserver {
    observe() {}
    disconnect() {}
  }
  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  setGlobal("document", doc);
  setGlobal("window", globalThis);
  setGlobal("Node", { ELEMENT_NODE: 1, TEXT_NODE: 3 });
  setGlobal("localStorage", opts.storage ?? new MemStorage());
  setGlobal("navigator", { clipboard: opts.clipboard });
  setGlobal("requestAnimationFrame", (cb: () => void) => {
    const id = ++rafSeq;
    rafCalls.push(id);
    rafQueue.set(id, cb);
    return id;
  });
  setGlobal("cancelAnimationFrame", (id: number) => {
    cancelledRafs.push(id);
    rafQueue.delete(id);
  });
  setGlobal("ResizeObserver", opts.omitObservers ? undefined : FakeResizeObserver);
  setGlobal("MutationObserver", opts.omitObservers ? undefined : FakeMutationObserver);
  setGlobal("getComputedStyle", () => ({
    overflowX: "visible",
    display: "block",
    visibility: "visible",
    backgroundColor: "rgba(0, 0, 0, 0)",
    borderRadius: "0px",
  }));

  const options = preact.options as Record<string, unknown>;
  const prevRaf = options.requestAnimationFrame;
  const prevDebounce = options.debounceRendering;
  const queued: (() => void)[] = [];
  options.requestAnimationFrame = (fn: () => void) => { queued.push(fn); };
  options.debounceRendering = (fn: () => void) => { queued.push(fn); };

  const root = doc.createElement("div");
  doc.body.appendChild(root);

  const flush = () => {
    while (queued.length > 0) queued.shift()!();
  };
  const draw = (vnode: unknown) => {
    preact.render(vnode as never, root as never);
    flush();
  };
  const restore = () => {
    preact.render(null, root as never);
    flush();
    options.requestAnimationFrame = prevRaf;
    options.debounceRendering = prevDebounce;
    for (const [key, desc] of prevDescriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };

  return { doc, root, draw, flush, rafCalls, cancelledRafs, rafQueue, restore };
}

test("ResizeHandle survives throwing localStorage and ignores non-finite or non-positive stored widths", () => {
  const { ResizeHandle } = partsMod;
  const h = preact.h;

  const throwing = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("QuotaExceededError"); },
    removeItem() { throw new Error("SecurityError"); },
  };
  const env1 = mountEnv({ storage: throwing });
  try {
    assert.doesNotThrow(() => {
      env1.draw(h(ResizeHandle, { variable: "--sidebar-w", edge: "right", min: 180, max: 480, label: "Resize" }));
    });
    const handle = findNode(env1.root, (n) => n.getAttribute("role") === "separator");
    assert.ok(handle);
    handle.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 200 });
    handle.dispatch("pointermove", { pointerId: 1, clientX: 300 });
    handle.dispatch("pointerup", { pointerId: 1, clientX: 300 });
    assert.equal(env1.doc.documentElement.style.getPropertyValue("--sidebar-w"), "300px");

    handle.dispatch("dblclick", {});
    assert.equal(env1.doc.documentElement.style.getPropertyValue("--sidebar-w"), "");
  } finally {
    env1.restore();
  }

  for (const bad of ["Infinity", "-Infinity", "-50", "0", "NaN"]) {
    const store = new MemStorage();
    store.setItem("stillfail.width.--sidebar-w", bad);
    const env2 = mountEnv({ storage: store });
    try {
      env2.draw(h(ResizeHandle, { variable: "--sidebar-w", edge: "right", min: 180, max: 480, label: "Resize" }));
      assert.equal(env2.doc.documentElement.style.getPropertyValue("--sidebar-w"), "", `stored ${bad} must be ignored`);
    } finally {
      env2.restore();
    }
  }
});

test("ResizeHandle cleans up resizing state and listeners on pointercancel, lostpointercapture, and unmount", () => {
  const { ResizeHandle } = partsMod;
  const h = preact.h;
  const env = mountEnv();
  try {
    let pressed = 0;
    const press = { label: "Close", run() { pressed += 1; } };
    env.draw(h(ResizeHandle, { variable: "--sidebar-w", edge: "right", min: 180, max: 480, label: "Resize", press }));
    const handle = findNode(env.root, (n) => n.getAttribute("role") === "separator");
    assert.ok(handle);

    handle.pointerCaptureError = new Error("NotFoundError");
    handle.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 200 });
    handle.dispatch("pointermove", { pointerId: 99, clientX: 400 });
    assert.equal(env.doc.body.dataset.resizing, undefined);

    handle.dispatch("pointermove", { pointerId: 1, clientX: 260 });
    assert.equal(env.doc.body.dataset.resizing, "true");
    assert.equal(env.doc.documentElement.style.getPropertyValue("--sidebar-w"), "260px");

    handle.dispatch("pointercancel", { pointerId: 1 });
    env.flush();
    assert.equal(env.doc.body.dataset.resizing, undefined);
    assert.equal(handle.listeners.get("pointermove")?.size ?? 0, 1); // only Preact's onPointerMove remains
    assert.equal(handle.listeners.get("pointerup")?.size ?? 0, 0);
    assert.equal(pressed, 0);

    handle.dispatch("pointerdown", { button: 0, pointerId: 2, clientX: 200 });
    handle.dispatch("pointercancel", { pointerId: 2 });
    env.flush();
    assert.equal(pressed, 0);

    handle.dispatch("pointerdown", { button: 0, pointerId: 3, clientX: 200 });
    handle.dispatch("pointermove", { pointerId: 3, clientX: 280 });
    assert.equal(env.doc.body.dataset.resizing, "true");
    handle.dispatch("lostpointercapture", { pointerId: 3 });
    env.flush();
    assert.equal(env.doc.body.dataset.resizing, undefined);
    assert.equal(handle.listeners.get("pointerup")?.size ?? 0, 0);
    assert.equal(pressed, 0);

    handle.dispatch("pointerdown", { button: 0, pointerId: 4, clientX: 200 });
    handle.dispatch("pointerup", { pointerId: 4, clientX: 201 });
    env.flush();
    assert.equal(pressed, 1);

    handle.dispatch("pointerdown", { button: 0, pointerId: 5, clientX: 200 });
    handle.dispatch("pointermove", { pointerId: 5, clientX: 310 });
    assert.equal(env.doc.body.dataset.resizing, "true");
    env.draw(null);
    assert.equal(env.doc.body.dataset.resizing, undefined);
    assert.equal(handle.listeners.get("pointerup")?.size ?? 0, 0);
  } finally {
    env.restore();
  }
});

test("ResizeHandle pointer tip opens at the latest pointer coordinates moved during the hover delay", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ResizeHandle } = partsMod;
  const h = preact.h;
  const env = mountEnv();
  try {
    env.draw(h(ResizeHandle, { variable: "--sidebar-w", edge: "right", min: 180, max: 480, label: "Resize" }));
    const handle = findNode(env.root, (n) => n.getAttribute("role") === "separator");
    assert.ok(handle);

    handle.dispatch("pointerenter", { pointerType: "mouse", buttons: 0, clientX: 100, clientY: 50 });
    handle.dispatch("pointermove", { pointerType: "mouse", buttons: 0, clientX: 100, clientY: 180 });
    t.mock.timers.tick(300);
    env.flush();

    const tip = findNode(env.doc.body, (n) => n.getAttribute("data-edge") === "right" && n.getAttribute("aria-hidden") === "true");
    assert.ok(tip, "edge tip should render in document.body after 300ms hover");
    assert.equal(tip.style.transform, "translate3d(114px, 180px, 0)");
  } finally {
    env.restore();
  }
});

test("CopyCommand handles missing clipboard, resets overlapping copied timers, and cancels timer on unmount", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { CopyCommand } = partsMod;
  const h = preact.h;

  const envMissing = mountEnv({ clipboard: undefined });
  try {
    envMissing.draw(h(CopyCommand, { text: "echo hi" }));
    const btn = findNode(envMissing.root, (n) => n.localName === "button");
    assert.ok(btn);
    assert.doesNotThrow(() => btn.dispatch("click", {}));
    await Promise.resolve();
    envMissing.flush();
    assert.equal(toastSink.length, 1);
    assert.match(toastSink[0]!, /^web-main\.copyFailed:/);
  } finally {
    envMissing.restore();
  }

  const written: string[] = [];
  const envOk = mountEnv({
    clipboard: {
      writeText(text: string) {
        written.push(text);
        return Promise.resolve();
      },
    },
  });
  try {
    envOk.draw(h(CopyCommand, { text: "echo hi" }));
    const btn = findNode(envOk.root, (n) => n.localName === "button");
    assert.ok(btn);

    btn.dispatch("click", {});
    await Promise.resolve();
    envOk.flush();
    assert.equal(btn.getAttribute("aria-label"), "common.copied");

    t.mock.timers.tick(1000);
    btn.dispatch("click", {});
    await Promise.resolve();
    envOk.flush();
    assert.equal(written.length, 2);

    t.mock.timers.tick(700);
    envOk.flush();
    assert.equal(btn.getAttribute("aria-label"), "common.copied");

    t.mock.timers.tick(900);
    envOk.flush();
    assert.equal(btn.getAttribute("aria-label"), "common.copy");

    btn.dispatch("click", {});
    await Promise.resolve();
    envOk.flush();
    envOk.draw(null);
    assert.doesNotThrow(() => {
      t.mock.timers.tick(2000);
      envOk.flush();
    });
  } finally {
    envOk.restore();
  }
});

test("Waiting Bones ignores late document.fonts.ready after unmount, catches font rejections, and survives missing observers", async () => {
  const { Waiting } = waitingMod;
  const h = preact.h;

  let resolveFonts!: () => void;
  const fontsReady = new Promise<void>((resolve) => { resolveFonts = resolve; });
  const env1 = mountEnv({ fontsReady });
  try {
    env1.draw(h(Waiting, { sample: h("div", null, "sample") }));
    const callsBeforeUnmount = env1.rafCalls.length;
    env1.draw(null);
    resolveFonts();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(env1.rafCalls.length, callsBeforeUnmount, "late document.fonts.ready must not schedule rAF after unmount");
  } finally {
    env1.restore();
  }

  let rejectFonts!: (err: Error) => void;
  const failingFonts = new Promise<void>((_, reject) => { rejectFonts = reject; });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const env2 = mountEnv({ fontsReady: failingFonts });
  try {
    env2.draw(h(Waiting, { sample: h("div", null, "sample") }));
    rejectFonts(new Error("font load failed"));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    env2.restore();
  }

  const env3 = mountEnv({ omitObservers: true });
  try {
    assert.doesNotThrow(() => {
      env3.draw(h(Waiting, { sample: h("div", null, "sample") }));
    });
  } finally {
    env3.restore();
  }
});
