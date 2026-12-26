import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

const FRAME_TS = readFileSync(new URL("../web/src/annotate/frame.ts", import.meta.url), "utf8");

interface Posted {
  type: string;
  nonce: string;
  event?: string;
  kind?: string;
  down?: boolean;
  points?: { x: number; y: number }[];
  id?: number;
  error?: string;
  mark?: { n: number; component: string | null; label: string };
}

function makeEnv(opts: {
  domToCanvas?: (root: unknown, options: unknown) => Promise<unknown>;
  innerWidth?: number;
  innerHeight?: number;
  scrollWidth?: number;
  scrollHeight?: number;
} = {}) {
  const outerListeners = new Map<string, ((event: unknown) => void)[]>();
  const posted: Posted[] = [];
  let rafQueue: (() => void)[] = [];

  const ctx = vm.createContext({
    console,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = outerListeners.get(type) ?? [];
      list.push(fn);
      outerListeners.set(type, list);
    },
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle() {
      return { backgroundColor: "rgb(255, 255, 255)", position: "static" };
    },
    __domToCanvas: opts.domToCanvas ?? (async () => ({
      width: 100,
      height: 100,
      getContext() {
        return {
          save() {},
          restore() {},
          scale() {},
          drawImage() {},
          beginPath() {},
          roundRect() {},
          stroke() {},
          fill() {},
          fillText() {},
        };
      },
      toBlob(done: (blob: unknown) => void) {
        done({ async arrayBuffer() { return new ArrayBuffer(8); } });
      },
    })),
  });

  vm.runInContext(
    `
    class Node {
      static ELEMENT_NODE = 1;
      static TEXT_NODE = 3;
      nodeType = 1;
      textContent = "";
      childNodes = [];
      parentElement = null;
    }
    class Element extends Node {
      constructor(localName, attrs = {}, opts = {}) {
        super();
        this.localName = localName;
        this.tagName = localName.toUpperCase();
        this.id = attrs.id ?? "";
        this.classList = (attrs.class ?? "").split(/\\s+/).filter(Boolean);
        this._attrs = { ...attrs };
        this.isConnected = opts.isConnected ?? true;
        this.children = [];
        this.ownerDocument = null;
        this.scrollWidth = opts.scrollWidth ?? 0;
        this.scrollHeight = opts.scrollHeight ?? 0;
        this._rect = opts.rect ?? { x: 10, y: 20, left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 };
        this.textContent = opts.textContent ?? "";
        this.childNodes = opts.childNodes ?? (this.textContent ? [{ nodeType: 3, textContent: this.textContent }] : []);
        this.style = { cssText: "", display: "" };
      }
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; }
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name); }
      setAttribute(name, value) { this._attrs[name] = String(value); }
      removeAttribute(name) { delete this._attrs[name]; }
      closest(sel) { return sel === this.localName ? this : (this.parentElement ? this.parentElement.closest(sel) : null); }
      contains(other) { return other === this; }
      getBoundingClientRect() { return this._rect; }
      append(...kids) {
        for (const k of kids) {
          k.parentElement = this;
          k.isConnected = true;
          this.children.push(k);
        }
      }
      remove() {
        this.isConnected = false;
        if (this.ownerDocument && this.id) this.ownerDocument._styles?.delete(this.id);
      }
    }
    class HTMLElement extends Element {}
    class DOMRect {
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x; this.y = y; this.width = width; this.height = height;
        this.left = x; this.top = y; this.right = x + width; this.bottom = y + height;
      }
    }
    globalThis.Node = Node;
    globalThis.Element = Element;
    globalThis.HTMLElement = HTMLElement;
    globalThis.DOMRect = DOMRect;
    globalThis.CSS = { escape: (s) => String(s) };
    `,
    ctx,
  );

  function makeDoc(pathname: string, dims: { w?: number; h?: number; sw?: number; sh?: number; nullView?: boolean } = {}) {
    const docListeners = new Map<string, ((event: unknown) => void)[]>();
    const winListeners = new Map<string, ((event: unknown) => void)[]>();
    const styles = new Map<string, unknown>();
    const body = vm.runInContext(`new HTMLElement("body")`, ctx) as Record<string, unknown>;
    const head = vm.runInContext(`new HTMLElement("head")`, ctx) as Record<string, unknown>;
    const documentElement = vm.runInContext(
      `new HTMLElement("html", {}, { scrollWidth: ${dims.sw ?? opts.scrollWidth ?? 1280}, scrollHeight: ${dims.sh ?? opts.scrollHeight ?? 800} })`,
      ctx,
    ) as Record<string, unknown>;
    const defaultView = dims.nullView ? null : {
      location: { pathname, search: "", hash: "" },
      innerWidth: dims.w ?? opts.innerWidth ?? 1280,
      innerHeight: dims.h ?? opts.innerHeight ?? 800,
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      getComputedStyle() {
        return { backgroundColor: "rgb(255, 255, 255)", position: "static" };
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
    };
    const doc = {
      _styles: styles,
      body,
      head,
      documentElement,
      defaultView,
      createElement(tag: string) {
        const el = vm.runInContext(`new HTMLElement(${JSON.stringify(tag)})`, ctx) as Record<string, unknown>;
        el.ownerDocument = doc;
        return el;
      },
      getElementById(id: string) {
        return styles.get(id) ?? null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
      dispatch(type: string, event: unknown) {
        for (const fn of docListeners.get(type) ?? []) fn(event);
      },
      dispatchWin(type: string, event: unknown) {
        for (const fn of winListeners.get(type) ?? []) fn(event);
      },
    };
    const origAppend = (head.append as (...kids: unknown[]) => void).bind(head);
    head.append = (...kids: unknown[]) => {
      for (const k of kids as Record<string, unknown>[]) {
        if (k.id) styles.set(String(k.id), k);
      }
      origAppend(...kids);
    };
    body.ownerDocument = doc;
    head.ownerDocument = doc;
    documentElement.ownerDocument = doc;
    return doc;
  }

  const outerDoc = makeDoc("/_stillfail/frame");
  let currentDoc = makeDoc("/page-1");
  const parentWin = {
    postMessage(data: Posted) {
      posted.push(structuredClone(data));
    },
  };
  const iframeListeners = new Map<string, ((event: unknown) => void)[]>();
  const iframe = {
    get contentDocument() { return currentDoc; },
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = iframeListeners.get(type) ?? [];
      list.push(fn);
      iframeListeners.set(type, list);
    },
  };

  Object.assign(ctx, { window: ctx, parent: parentWin, document: outerDoc });
  const js = stripTypeScriptTypes(FRAME_TS, { mode: "strip" }).replace(
    /^\s*import\s+\{\s*domToCanvas\s*\}\s+from\s+["']modern-screenshot["'];?/m,
    "const domToCanvas = (...args) => globalThis.__domToCanvas(...args);",
  );
  vm.runInContext(js, ctx);
  (ctx as Record<string, { attach(el: unknown, nonce: string): void }>).stillfailAnnotate!.attach(iframe, "n1");

  const sendParent = (data: Record<string, unknown>) => {
    for (const fn of outerListeners.get("message") ?? []) {
      fn({ source: parentWin, data: { type: "stillfail-preview-annotate", ...data } });
    }
  };
  const flushRaf = () => {
    const q = rafQueue;
    rafQueue = [];
    for (const fn of q) fn();
  };
  const navigateTo = (pathname: string, dims?: { w?: number; h?: number; sw?: number; sh?: number; nullView?: boolean }) => {
    currentDoc = makeDoc(pathname, dims);
    for (const fn of iframeListeners.get("load") ?? []) fn({});
    return currentDoc;
  };
  const makeEl = (tag = "button", text = "Go") => {
    const el = currentDoc.createElement(tag);
    el.textContent = text;
    el.childNodes = [{ nodeType: 3, textContent: text }];
    (currentDoc.body.append as (k: unknown) => void)(el);
    return el;
  };
  const doc = () => currentDoc;

  return { ctx, posted, sendParent, flushRaf, navigateTo, makeEl, doc };
}

test("annotate resets stuck canvas Space and touch gestures on canvas:false and iframe navigation", () => {
  const env = makeEnv();
  env.sendParent({ canvas: true });

  const noop = () => {};
  env.doc().dispatch("keydown", { type: "keydown", code: "Space", target: null, preventDefault: noop });
  env.doc().dispatch("touchstart", {
    type: "touchstart",
    touches: [{ clientX: 10, clientY: 20 }, { clientX: 50, clientY: 60 }],
    cancelable: true,
    preventDefault: noop,
  });

  // Turning canvas off while Space & two fingers are held must emit release gestures.
  env.sendParent({ canvas: false });
  assert.deepEqual(
    env.posted.filter((m) => m.type === "stillfail-preview-gesture").slice(-2),
    [
      { type: "stillfail-preview-gesture", nonce: "n1", kind: "space", down: false },
      { type: "stillfail-preview-gesture", nonce: "n1", kind: "fingers", points: [] },
    ],
  );

  // Re-entering canvas mode must accept a fresh Space keydown (not think Space is still down).
  env.posted.length = 0;
  env.sendParent({ canvas: true });
  env.doc().dispatch("keydown", { type: "keydown", code: "Space", target: null, preventDefault: noop });
  assert.deepEqual(env.posted, [
    { type: "stillfail-preview-gesture", nonce: "n1", kind: "space", down: true },
  ]);

  // Navigating the iframe while Space is held must also emit space up and reset state.
  env.posted.length = 0;
  env.navigateTo("/page-2");
  assert.deepEqual(env.posted, [
    { type: "stillfail-preview-gesture", nonce: "n1", kind: "space", down: false },
  ]);
});

test("annotate unseen() respects user turning picking off during capture and handles overlapping captures", async () => {
  const pending: (() => void)[] = [];
  const cursorDuringCapture: boolean[] = [];
  let envRef: ReturnType<typeof makeEnv>;
  const env = makeEnv({
    domToCanvas: async () => {
      cursorDuringCapture.push(envRef.doc().getElementById("stillfail-annotate-cursor") !== null);
      await new Promise<void>((resolve) => pending.push(resolve));
      return {
        width: 100,
        height: 100,
        getContext() {
          return { save() {}, restore() {}, scale() {}, drawImage() {}, beginPath() {}, roundRect() {}, stroke() {}, fill() {}, fillText() {} };
        },
        toBlob(done: (blob: unknown) => void) {
          done({ async arrayBuffer() { return new ArrayBuffer(8); } });
        },
      };
    },
  });
  envRef = env;

  env.sendParent({ on: true });
  assert.ok(env.doc().getElementById("stillfail-annotate-cursor"), "cursor should be active");

  // Start two overlapping captures while picking is on.
  env.sendParent({ capture: 1 });
  env.sendParent({ capture: 2 });
  assert.equal(pending.length, 2);
  assert.deepEqual(cursorDuringCapture, [false, false]);

  // Finish capture #1 while capture #2 is still running: cursor must STAY hidden!
  pending[0]!();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.doc().getElementById("stillfail-annotate-cursor"), null, "cursor must stay hidden while capture #2 runs");

  // User turns picking OFF before capture #2 finishes.
  env.sendParent({ on: false });
  pending[1]!();
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Cursor must stay OFF after capture #2 finishes (must NOT be re-enabled by unseen's finally).
  assert.equal(env.doc().getElementById("stillfail-annotate-cursor"), null, "picking must stay off when disabled during capture");
});

test("annotate hook resets mark numbering to 1 on page navigation", () => {
  const env = makeEnv();
  env.sendParent({ on: true });
  const btn1 = env.makeEl("button", "First");
  const noop = () => {};
  env.doc().dispatch("click", { type: "click", button: 0, target: btn1, preventDefault: noop, stopImmediatePropagation: noop });
  assert.equal(env.posted.find((m) => m.event === "picked")?.mark?.n, 1);

  env.posted.length = 0;
  env.navigateTo("/page-2");
  assert.ok(env.posted.some((m) => m.event === "reset"));

  env.posted.length = 0;
  const btn2 = env.makeEl("button", "Second");
  env.doc().dispatch("click", { type: "click", button: 0, target: btn2, preventDefault: noop, stopImmediatePropagation: noop });
  assert.equal(env.posted.find((m) => m.event === "picked")?.mark?.n, 1);
});

test("annotate handles Text node targets without closest() and malformed/cyclic Vue or React component trees", () => {
  const env = makeEnv();
  env.sendParent({ on: true });
  const btn = env.makeEl("button", "Click me");

  // Vue component chain with null type followed by a cycle must not throw or hang.
  const vueLoop: Record<string, unknown> = { type: { name: "Card" }, parent: null };
  const vueNull: Record<string, unknown> = { type: null, parent: vueLoop };
  vueLoop.parent = vueNull;
  btn.__vueParentComponent = vueNull;

  const textNode = { nodeType: 3, parentElement: btn };
  const noop = () => {};
  assert.doesNotThrow(() => {
    env.doc().dispatch("pointermove", { type: "pointermove", target: textNode });
    env.doc().dispatch("click", { type: "click", button: 0, target: textNode, preventDefault: noop, stopImmediatePropagation: noop });
  });
  const picked = env.posted.find((m) => m.event === "picked")?.mark;
  assert.ok(picked, "expected picked mark when clicking a Text node");
  assert.equal(picked.component, "Card");

  // Cyclic React fiber chain must also terminate cleanly without hanging.
  const btn2 = env.makeEl("button", "React");
  const f1: Record<string, unknown> = { type: { name: "Toolbar" }, return: null };
  const f2: Record<string, unknown> = { type: "div", return: f1 };
  f1.return = f2;
  btn2.__reactFiber$1 = f2;
  env.posted.length = 0;
  env.doc().dispatch("pointermove", { type: "pointermove", target: btn2 });
  env.doc().dispatch("click", { type: "click", button: 0, target: btn2, preventDefault: noop, stopImmediatePropagation: noop });
  assert.equal(env.posted.find((m) => m.event === "picked")?.mark?.component, "Toolbar");
});

test("annotate shoot rejects zero-size or detached documents cleanly instead of dividing by zero", async () => {
  const env = makeEnv({ innerWidth: 0, innerHeight: 0, scrollWidth: 0, scrollHeight: 0 });
  env.sendParent({ capture: 10 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(env.posted, [
    { type: "stillfail-preview-annotated", nonce: "n1", event: "shot", id: 10, error: "no-size" },
  ]);

  env.posted.length = 0;
  env.navigateTo("/detached", { nullView: true });
  env.sendParent({ capture: 11 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(env.posted, [
    { type: "stillfail-preview-annotated", nonce: "n1", event: "shot", id: 11, error: "no-page" },
  ]);
});
