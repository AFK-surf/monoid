import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

// Preview annotation (`web/src/annotate/frame.ts`) runs in the outer `/_stillfail/frame` window while every hovered
// and picked element lives in the inner preview iframe's document (another Window/JS realm). Check that `kindOf` and
// `words` work across realms, where `el instanceof outer.HTMLInputElement` / `HTMLTextAreaElement` / `HTMLImageElement`
// is always false.

const FRAME_TS = readFileSync(new URL("../web/src/annotate/frame.ts", import.meta.url), "utf8");
const FRAME_JS = stripTypeScriptTypes(FRAME_TS, { mode: "strip" }).replace(
  /^\s*import\s+\{\s*domToCanvas\s*\}\s+from\s+["']modern-screenshot["'];?/m,
  "const domToCanvas = async () => { throw new Error('unused'); };",
);

interface PickedMark {
  n: number;
  kind: string;
  text: string;
  label: string;
}

interface PostedMessage {
  type: string;
  nonce: string;
  event: string;
  mark?: PickedMark;
}

interface RealmElement {
  localName: string;
  type?: string;
  value?: string;
  placeholder?: string;
  alt?: string;
  innerText?: string;
  textContent: string;
  childNodes: { nodeType: number; textContent: string }[];
  getAttribute(name: string): string | null;
}

function makeRealm(pathname = "/demo") {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const addEventListener = (type: string, fn: (event: unknown) => void) => {
    const list = listeners.get(type) ?? [];
    list.push(fn);
    listeners.set(type, list);
  };
  const dispatch = (type: string, event: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };

  // Construct classes inside a dedicated V8 realm so `instanceof` fails across outer/inner realms just like an iframe.
  const ctx = vm.createContext({
    addEventListener,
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
  });

  vm.runInContext(
    `
    class Node {
      static ELEMENT_NODE = 1;
      static TEXT_NODE = 3;
      nodeType = 1;
      textContent = "";
      childNodes = [];
    }
    class Element extends Node {
      constructor(localName, attrs = {}, opts = {}) {
        super();
        this.localName = localName;
        this.tagName = localName.toUpperCase();
        this.id = attrs.id ?? "";
        this.classList = (attrs.class ?? "").split(/\\s+/).filter(Boolean);
        this._attrs = { ...attrs };
        this.isConnected = opts.isConnected ?? false;
        this.parentElement = null;
        this.children = [];
        this.ownerDocument = null;
        this._rect = opts.rect ?? { x: 10, y: 40, left: 10, top: 40, right: 90, bottom: 72, width: 80, height: 32 };
        this.textContent = opts.textContent ?? "";
        if ("innerText" in opts) this.innerText = opts.innerText;
        this.childNodes = opts.childNodes ?? (this.textContent ? [{ nodeType: 3, textContent: this.textContent }] : []);
        this.style = { cssText: "", display: "" };
      }
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; }
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name); }
      setAttribute(name, value) { this._attrs[name] = String(value); }
      removeAttribute(name) { delete this._attrs[name]; }
      closest(sel) { return sel === this.localName ? this : null; }
      contains(other) { return other === this; }
      getBoundingClientRect() { return this._rect; }
      append(...kids) {
        for (const k of kids) {
          k.parentElement = this;
          k.isConnected = true;
          this.children.push(k);
        }
      }
      remove() { this.isConnected = false; }
    }
    class HTMLElement extends Element {}
    class HTMLInputElement extends HTMLElement {
      constructor(attrs = {}, opts = {}) {
        super("input", attrs, opts);
        this.type = (attrs.type ?? "text").toLowerCase();
        this.value = "value" in opts ? opts.value : (attrs.value ?? (this.type === "checkbox" || this.type === "radio" ? "on" : ""));
        this.placeholder = "placeholder" in opts ? opts.placeholder : (attrs.placeholder ?? "");
      }
    }
    class HTMLTextAreaElement extends HTMLElement {
      constructor(attrs = {}, opts = {}) {
        super("textarea", attrs, opts);
        this.value = "value" in opts ? opts.value : this.textContent;
        this.placeholder = "placeholder" in opts ? opts.placeholder : (attrs.placeholder ?? "");
      }
    }
    class HTMLImageElement extends HTMLElement {
      constructor(attrs = {}, opts = {}) {
        super("img", attrs, opts);
        this.alt = "alt" in opts ? opts.alt : (attrs.alt ?? "");
      }
    }
    class DOMRect {
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x; this.y = y; this.width = width; this.height = height;
        this.left = x; this.top = y; this.right = x + width; this.bottom = y + height;
      }
    }
    const CSS = { escape: (s) => String(s) };
    globalThis.Node = Node;
    globalThis.Element = Element;
    globalThis.HTMLElement = HTMLElement;
    globalThis.HTMLInputElement = HTMLInputElement;
    globalThis.HTMLTextAreaElement = HTMLTextAreaElement;
    globalThis.HTMLImageElement = HTMLImageElement;
    globalThis.DOMRect = DOMRect;
    globalThis.CSS = CSS;
    `,
    ctx,
  );

  const docListeners = new Map<string, ((event: unknown) => void)[]>();
  const body = vm.runInContext(`new HTMLElement("body")`, ctx) as Record<string, unknown>;
  const head = vm.runInContext(`new HTMLElement("head")`, ctx) as Record<string, unknown>;
  const documentElement = vm.runInContext(`new HTMLElement("html")`, ctx) as Record<string, unknown>;
  const styles = new Map<string, unknown>();

  const doc = {
    body,
    head,
    documentElement,
    defaultView: {
      location: { pathname, search: "", hash: "" },
      innerWidth: 1280,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
    },
    createElement(tag: string) {
      return vm.runInContext(`new HTMLElement(${JSON.stringify(tag)})`, ctx);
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
  };
  body.ownerDocument = doc;
  head.ownerDocument = doc;
  documentElement.ownerDocument = doc;

  const dispatchDoc = (type: string, event: unknown) => {
    for (const fn of docListeners.get(type) ?? []) fn(event);
  };

  return { ctx, doc, dispatch, dispatchDoc, body };
}

function setupAnnotator() {
  const outer = makeRealm("/_stillfail/frame");
  const inner = makeRealm("/app");
  const posted: PostedMessage[] = [];
  const rafQueue: (() => void)[] = [];
  const parent = {
    postMessage(data: PostedMessage) {
      posted.push(data);
    },
  };

  const outerCtx = outer.ctx as Record<string, unknown>;
  outerCtx.window = outerCtx;
  outerCtx.document = outer.doc;
  outerCtx.parent = parent;
  outerCtx.innerWidth = 1280;
  outerCtx.innerHeight = 800;
  outerCtx.requestAnimationFrame = (fn: () => void) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };

  vm.runInContext(FRAME_JS, outer.ctx);

  const iframeListeners = new Map<string, (() => void)[]>();
  const iframe = {
    contentDocument: inner.doc,
    addEventListener(type: string, fn: () => void) {
      const list = iframeListeners.get(type) ?? [];
      list.push(fn);
      iframeListeners.set(type, list);
    },
  };

  const api = outerCtx.stillfailAnnotate as { attach(frame: unknown, nonce: string): void };
  api.attach(iframe, "test-nonce");

  outer.dispatch("message", {
    source: parent,
    data: { type: "stillfail-preview-annotate", on: true },
  });

  const flushRaf = () => {
    const fn = rafQueue.shift();
    if (fn) fn();
  };

  const makeInner = (expr: string): RealmElement => {
    const el = vm.runInContext(expr, inner.ctx) as RealmElement & { ownerDocument: unknown; parentElement: unknown; isConnected: boolean };
    el.ownerDocument = inner.doc;
    el.parentElement = inner.body;
    el.isConnected = true;
    return el;
  };

  const hoverAndPick = (el: RealmElement) => {
    const before = posted.length;
    inner.dispatchDoc("pointermove", { target: el });
    flushRaf();
    const layer = (outer.body.children as { children: { textContent: string }[] }[])[0]!;
    const hoverText = layer.children[1]!.textContent;
    inner.dispatchDoc("click", {
      type: "click",
      button: 0,
      target: el,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
    const picked = posted.slice(before).find((m) => m.event === "picked")?.mark;
    assert.ok(picked, `expected picked message for <${el.localName}>`);
    return { hoverText, picked };
  };

  return { outer, inner, makeInner, hoverAndPick };
}

test("preview annotate classifies and reads text from cross-realm iframe inputs, textareas, and images", () => {
  const { outer, inner, makeInner, hoverAndPick } = setupAnnotator();
  const outerCtx = outer.ctx as Record<string, new (...args: unknown[]) => unknown>;
  const innerCtx = inner.ctx as Record<string, new (...args: unknown[]) => unknown>;

  const checkbox = makeInner(`new HTMLInputElement({ type: "checkbox" }, { rect: { x: 0, y: 40, left: 0, top: 40, right: 16, bottom: 56, width: 16, height: 16 } })`);
  // Prove the fixture mirrors an iframe's separate JS realm.
  assert.equal(checkbox instanceof innerCtx.HTMLInputElement!, true);
  assert.equal(checkbox instanceof outerCtx.HTMLInputElement!, false);

  const radio = makeInner(`new HTMLInputElement({ type: "radio" })`);
  const submit = makeInner(`new HTMLInputElement({ type: "submit", value: "Save changes" })`);
  const btnInput = makeInner(`new HTMLInputElement({ type: "button", value: "Cancel" })`);
  const reset = makeInner(`new HTMLInputElement({ type: "reset", value: "Reset" })`);
  const textWithPlaceholder = makeInner(`new HTMLInputElement({ type: "text", placeholder: "Search chats" })`);
  const textWithValue = makeInner(`new HTMLInputElement({ type: "text", placeholder: "Search chats" }, { value: "Billing" })`);
  const textareaEdited = makeInner(`new HTMLTextAreaElement({ placeholder: "Write a note" }, { textContent: "Initial text", value: "Live edited value" })`);
  const textareaEmpty = makeInner(`new HTMLTextAreaElement({ placeholder: "Write a note" }, { textContent: "", value: "" })`);
  const img = makeInner(`new HTMLImageElement({ alt: "Architecture diagram" })`);
  const emptyImg = makeInner(`new HTMLImageElement({ alt: "", "aria-label": "Should not override img alt branch" })`);
  const upperInput = makeInner(`new HTMLElement("input", { type: "SUBMIT", placeholder: "Fallback" })`);

  const cbRes = hoverAndPick(checkbox);
  assert.equal(cbRes.hoverText, "checkbox · 16×16");
  assert.equal(cbRes.picked.kind, "checkbox");

  const radioRes = hoverAndPick(radio);
  assert.equal(radioRes.picked.kind, "checkbox");

  const submitRes = hoverAndPick(submit);
  assert.equal(submitRes.hoverText, "button · 80×32");
  assert.equal(submitRes.picked.kind, "button");
  assert.equal(submitRes.picked.text, "Save changes");

  const btnRes = hoverAndPick(btnInput);
  assert.equal(btnRes.picked.kind, "button");
  assert.equal(btnRes.picked.text, "Cancel");

  const resetRes = hoverAndPick(reset);
  assert.equal(resetRes.picked.kind, "button");
  assert.equal(resetRes.picked.text, "Reset");

  const phRes = hoverAndPick(textWithPlaceholder);
  assert.equal(phRes.picked.kind, "input");
  assert.equal(phRes.picked.text, "Search chats");

  const valRes = hoverAndPick(textWithValue);
  assert.equal(valRes.picked.kind, "input");
  assert.equal(valRes.picked.text, "Billing");

  const taEditedRes = hoverAndPick(textareaEdited);
  assert.equal(taEditedRes.picked.kind, "input");
  assert.equal(taEditedRes.picked.text, "Live edited value");

  const taEmptyRes = hoverAndPick(textareaEmpty);
  assert.equal(taEmptyRes.picked.kind, "input");
  assert.equal(taEmptyRes.picked.text, "Write a note");

  const imgRes = hoverAndPick(img);
  assert.equal(imgRes.picked.kind, "image");
  assert.equal(imgRes.picked.text, "Architecture diagram");

  const emptyImgRes = hoverAndPick(emptyImg);
  assert.equal(emptyImgRes.picked.kind, "image");
  assert.equal(emptyImgRes.picked.text, "");

  const upperRes = hoverAndPick(upperInput);
  assert.equal(upperRes.picked.kind, "button");
  assert.equal(upperRes.picked.text, "Fallback");
});

test("preview annotate keeps role, aria-label, text block, and container block classification across realms", () => {
  const { makeInner, hoverAndPick } = setupAnnotator();

  const roleButton = makeInner(`new HTMLElement("div", { role: "button", "aria-label": "Dismiss banner" })`);
  const textDiv = makeInner(`new HTMLElement("div", {}, { textContent: "Hello world" })`);
  const emptyDiv = makeInner(`new HTMLElement("div", {}, { textContent: "" })`);

  const rb = hoverAndPick(roleButton);
  assert.equal(rb.picked.kind, "button");
  assert.equal(rb.picked.text, "Dismiss banner");

  const td = hoverAndPick(textDiv);
  assert.equal(td.picked.kind, "text");
  assert.equal(td.picked.text, "Hello world");

  const ed = hoverAndPick(emptyDiv);
  assert.equal(ed.picked.kind, "block");
  assert.equal(ed.picked.text, "");
});
