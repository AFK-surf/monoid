// Deterministic unit tests for web/ui/src/Avatar.tsx, web/src/cloud/gate.tsx, and web/src/ui.tsx.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import * as preact from "preact";
import * as preactCompat from "preact/compat";
import * as jsxRuntime from "preact/jsx-runtime";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

const cssProxy = new Proxy({}, { get: (_, k) => String(k) });

class FakeNode {
  nodeType = 1;
  localName = "div";
  tagName = "DIV";
  data = "";
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();

  constructor(tag = "div") {
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
  }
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
  setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, init: Record<string, unknown> = {}): void {
    const ev = { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...init };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn.call(this, ev);
  }
}

class FakeDocument {
  documentElement = new FakeNode("html");
  body = new FakeNode("body");
  constructor() {
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): FakeNode { return new FakeNode(tag); }
  createElementNS(_ns: string, tag: string): FakeNode { return new FakeNode(tag); }
  createTextNode(data: string): FakeNode {
    const n = new FakeNode("#text");
    n.nodeType = 3;
    n.data = String(data);
    return n;
  }
  createComment(): FakeNode {
    const n = new FakeNode("#comment");
    n.nodeType = 8;
    return n;
  }
}

function findNode(root: FakeNode, pred: (n: FakeNode) => boolean): FakeNode | null {
  if (pred(root)) return root;
  for (const c of root.childNodes) {
    const hit = findNode(c, pred);
    if (hit) return hit;
  }
  return null;
}

function loadTsx(relPath: string, extraReq: Record<string, unknown> = {}): Record<string, any> {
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
    if (spec in extraReq) return extraReq[spec];
    if (spec === "preact") return preact;
    if (spec === "preact/compat") return preactCompat;
    if (spec === "preact/jsx-runtime") return jsxRuntime;
    if (spec.endsWith("tokens.css.ts")) {
      return { vars: new Proxy({}, { get: (_, k) => `var(--${String(k)})` }) };
    }
    if (spec.endsWith(".css.ts")) return cssProxy;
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

function withDom(run: (ctx: { doc: FakeDocument; root: FakeNode; draw(vnode: unknown): void; flush(): void }) => void): void {
  const doc = new FakeDocument();
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  const options = preact.options as Record<string, unknown>;
  const prevRaf = options.requestAnimationFrame;
  const prevDebounce = options.debounceRendering;
  const queued: (() => void)[] = [];
  options.requestAnimationFrame = (fn: () => void) => { queued.push(fn); };
  options.debounceRendering = (fn: () => void) => { queued.push(fn); };
  const root = doc.createElement("div");
  const flush = () => { while (queued.length > 0) queued.shift()!(); };
  const draw = (vnode: unknown) => {
    preact.render(vnode as never, root as never);
    flush();
  };
  try {
    run({ doc, root, draw, flush });
  } finally {
    preact.render(null, root as never);
    flush();
    options.requestAnimationFrame = prevRaf;
    options.debounceRendering = prevDebounce;
    if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
    else delete (globalThis as Record<string, unknown>).document;
  }
}

test("web/ui/src/Avatar.tsx falls back to ? for whitespace/separator-only names and hashes full non-BMP code points", () => {
  const { Avatar } = loadTsx("../web/ui/src/Avatar.tsx");

  withDom(({ root, draw }) => {
    // Whitespace-only and separator-only names must render "?" rather than a blank space or delimiter.
    for (const blank of ["", "   ", "---", " . / _ - "]) {
      draw(preact.h(Avatar, { id: "u1", name: blank }));
      assert.equal(root.textContent, "?", `name=${JSON.stringify(blank)} should render "?"`);
    }

    // Standard multi-word names still pick the distinguishing last word.
    draw(preact.h(Avatar, { id: "u1", name: "ds-gpt" }));
    assert.equal(root.textContent, "G");

    // Distinct non-BMP emoji IDs sharing the same UTF-16 high surrogate must not collapse to one hash.
    draw(preact.h(Avatar, { id: "😀", name: "A" }));
    const toneA = findNode(root, (n) => n.localName === "span")?.style.background;
    draw(preact.h(Avatar, { id: "😃", name: "A" }));
    const toneB = findNode(root, (n) => n.localName === "span")?.style.background;
    assert.ok(toneA && toneB);
    assert.notEqual(toneA, toneB, "non-BMP IDs with distinct code points should hash distinctly");
  });
});

test("web/src/cloud/gate.tsx Avatar resets broken image state when picture changes and trims initials", () => {
  const { Avatar } = loadTsx("../web/src/cloud/gate.tsx");

  withDom(({ root, draw, flush }) => {
    // Broken picture falls back to trimmed initial (never a blank space from whitespace name).
    draw(preact.h(Avatar, {
      account: { name: "   ", email: "  alice@example.test", picture: "https://cdn.example/broken.png" },
    }));
    const img1 = findNode(root, (n) => n.localName === "img");
    assert.ok(img1, "should render img for initial non-empty picture URL");
    img1.dispatch("error");
    flush();
    assert.equal(findNode(root, (n) => n.localName === "img"), null, "broken image should fall back to letter tile");
    assert.equal(root.textContent, "A", "whitespace-only name should fall back to trimmed email initial");

    // Switching to a new picture URL must render the new image instead of staying stuck broken.
    draw(preact.h(Avatar, {
      account: { name: "  Bob", email: "bob@example.test", picture: "https://cdn.example/fresh.png" },
    }));
    const img2 = findNode(root, (n) => n.localName === "img");
    assert.ok(img2, "new picture URL must reset broken state and render img");
    assert.equal(img2.getAttribute("src"), "https://cdn.example/fresh.png");

    // Whitespace-only picture URL must render the trimmed letter fallback directly.
    draw(preact.h(Avatar, {
      account: { name: "  Bob", email: "bob@example.test", picture: "   " },
    }));
    assert.equal(findNode(root, (n) => n.localName === "img"), null);
    assert.equal(root.textContent, "B");
  });
});

test("web/src/ui.tsx Time handles non-finite or out-of-range stamp.at without throwing RangeError", () => {
  let absoluteTime = false;
  const patches: Record<string, unknown>[] = [];
  const { Time } = loadTsx("../web/src/ui.tsx", {
    "./prefs.ts": {
      usePrefs: (pick: (p: { absoluteTime: boolean }) => boolean) => pick({ absoluteTime }),
      setPrefs: (patch: Record<string, unknown>) => {
        patches.push(patch);
        if (typeof patch.absoluteTime === "boolean") absoluteTime = patch.absoluteTime;
      },
    },
    "@stillfail/ui/icons.tsx": { ChevronLeft: () => null },
    "@stillfail/ui/parts.tsx": {
      ICON: { size: 16, strokeWidth: 1.7 },
      Tip: ({ children }: { children?: unknown }) => children,
    },
    "@stillfail/ui/waiting.tsx": {},
    "wouter-preact": { Link: ({ children }: { children?: unknown }) => children },
  });

  withDom(({ root, draw }) => {
    for (const badAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 9e15, -9e15]) {
      assert.doesNotThrow(() => {
        draw(preact.h(Time, { stamp: { at: badAt, ago: "just now", full: "unknown" } }));
      }, `stamp.at=${String(badAt)} must not throw RangeError`);
      const timeEl = findNode(root, (n) => n.localName === "time");
      assert.ok(timeEl);
      assert.equal(timeEl.getAttribute("dateTime") ?? timeEl.getAttribute("datetime"), null);
      assert.equal(timeEl.textContent, "just now");
    }

    // Valid timestamps still emit the exact ISO-8601 dateTime attribute and toggle on click.
    const validAt = Date.UTC(2026, 0, 15, 12, 30, 0);
    draw(preact.h(Time, { stamp: { at: validAt, ago: "3m ago", full: "2026-01-15 12:30" } }));
    const validEl = findNode(root, (n) => n.localName === "time");
    assert.ok(validEl);
    assert.equal(validEl.getAttribute("dateTime") ?? validEl.getAttribute("datetime"), "2026-01-15T12:30:00.000Z");
    validEl.dispatch("click");
    assert.deepEqual(patches, [{ absoluteTime: true }]);
  });
});
