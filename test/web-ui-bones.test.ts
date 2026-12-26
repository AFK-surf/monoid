// Unit tests for skeleton geometry and style guards in web/ui/src/bones.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bonesOf } from "../web/ui/src/bones.ts";

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

function rect(left: number, top: number, width: number, height: number): Rect {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

interface FakeStyle {
  display: string;
  visibility: string;
  opacity: string;
  backgroundColor: string;
  fontSize: string;
  overflowX: string;
  overflowY: string;
  borderTopLeftRadius: string;
  borderTopRightRadius: string;
  borderBottomRightRadius: string;
  borderBottomLeftRadius: string;
}

function makeStyle(patch: Partial<FakeStyle> = {}): FakeStyle {
  return {
    display: "block",
    visibility: "visible",
    opacity: "1",
    backgroundColor: "rgba(0, 0, 0, 0)",
    fontSize: "14px",
    overflowX: "visible",
    overflowY: "visible",
    borderTopLeftRadius: "0px",
    borderTopRightRadius: "0px",
    borderBottomRightRadius: "0px",
    borderBottomLeftRadius: "0px",
    ...patch,
  };
}

interface FakeEl {
  nodeType: 1;
  tagName: string;
  parentElement: FakeEl | null;
  childNodes: (FakeEl | FakeText)[];
  ownerDocument: FakeDoc;
  attrs: Map<string, string>;
  style: FakeStyle;
  box: Rect;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  matches(selector: string): boolean;
  getBoundingClientRect(): Rect;
}

interface FakeText {
  nodeType: 3;
  data: string;
  rects: Rect[];
}

interface FakeDoc {
  defaultView: { getComputedStyle(el: FakeEl): FakeStyle };
  createElement(tag: string): unknown;
  createRange(): {
    _node: FakeText | null;
    setStart(n: FakeText): void;
    setEnd(): void;
    getClientRects(): Rect[];
  };
}

function makeDoc(opts: { throwCanvas?: boolean; throwImageData?: boolean; canvasColor?: (css: string) => [number, number, number, number] } = {}): FakeDoc {
  const colorFn = opts.canvasColor ?? ((css: string) => {
    if (css === "rgb(255, 255, 255)") return [255, 255, 255, 255];
    if (css === "rgb(20, 100, 220)") return [20, 100, 220, 255];
    return [0, 0, 0, 0];
  });
  return {
    defaultView: { getComputedStyle: (el: FakeEl) => el.style },
    createElement(tag: string) {
      assert.equal(tag, "canvas");
      let fill = "rgb(0 0 0 / 0)";
      return {
        width: 0,
        height: 0,
        getContext() {
          if (opts.throwCanvas) throw new Error("SecurityError: canvas blocked");
          return {
            clearRect() {},
            set fillStyle(v: string) { fill = v; },
            get fillStyle() { return fill; },
            fillRect() {},
            getImageData() {
              if (opts.throwImageData) throw new Error("SecurityError: readback blocked");
              return { data: new Uint8ClampedArray(colorFn(fill)) };
            },
          };
        },
      };
    },
    createRange() {
      return {
        _node: null as FakeText | null,
        setStart(n: FakeText) { this._node = n; },
        setEnd() {},
        getClientRects() { return this._node ? this._node.rects : []; },
      };
    },
  };
}

function makeEl(
  doc: FakeDoc,
  tagName: string,
  box: Rect,
  style: Partial<FakeStyle> = {},
  children: (FakeEl | FakeText)[] = [],
  attrs: Record<string, string> = {},
): FakeEl {
  const map = new Map(Object.entries(attrs));
  const el: FakeEl = {
    nodeType: 1,
    tagName,
    parentElement: null,
    childNodes: children,
    ownerDocument: doc,
    attrs: map,
    style: makeStyle(style),
    box,
    hasAttribute: (name) => map.has(name),
    getAttribute: (name) => map.get(name) ?? null,
    setAttribute: (name, value) => { map.set(name, value); },
    matches: (sel) => sel.includes("button") && (tagName === "BUTTON" || map.get("role") === "button"),
    getBoundingClientRect: () => box,
  };
  for (const child of children) {
    if (child.nodeType === 1) child.parentElement = el;
  }
  return el;
}

function makeText(data: string, rects: Rect[]): FakeText {
  return { nodeType: 3, data, rects };
}

function withDomGlobals(doc: FakeDoc, includeNodeGlobal: boolean, run: () => void): void {
  const keys = ["document", "getComputedStyle", "Node"] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "getComputedStyle", { value: (el: FakeEl) => el.style, configurable: true, writable: true });
  if (includeNodeGlobal) Object.defineProperty(globalThis, "Node", { value: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, configurable: true, writable: true });
  else delete (globalThis as Record<string, unknown>).Node;
  try {
    run();
  } finally {
    for (const [k, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
}

test("bonesOf does not crash when canvas 2D context or getImageData throws", () => {
  for (const opts of [{ throwCanvas: true }, { throwImageData: true }]) {
    const doc = makeDoc(opts);
    const text = makeEl(
      doc,
      "P",
      rect(10, 10, 120, 20),
      { backgroundColor: "rgb(30, 110, 230)", fontSize: "15px" },
      [makeText("Hello", [rect(10, 10, 60, 18)])],
    );
    const root = makeEl(doc, "DIV", rect(0, 0, 300, 200), { backgroundColor: "rgb(254, 254, 254)" }, [text]);

    withDomGlobals(doc, true, () => {
      const bones = bonesOf(root as unknown as HTMLElement, root as unknown as HTMLElement);
      assert.equal(bones.length, 1);
      assert.equal(bones[0]!.w, 60);
      assert.equal(bones[0]!.h, 12);
    });
  }

  // A subsequent document with working canvas still resolves colored backgrounds.
  const okDoc = makeDoc();
  const badge = makeEl(okDoc, "DIV", rect(10, 10, 80, 24), { backgroundColor: "rgb(20, 100, 220)" });
  const okRoot = makeEl(okDoc, "DIV", rect(0, 0, 300, 200), { backgroundColor: "rgb(255, 255, 255)" }, [badge]);
  withDomGlobals(okDoc, true, () => {
    const bones = bonesOf(okRoot as unknown as HTMLElement, okRoot as unknown as HTMLElement);
    assert.equal(bones.length, 1);
    assert.equal(badge.hasAttribute("data-bone-ground"), true);
  });
});

test("bonesOf preserves bottom-only border radii instead of falling back to pill radius", () => {
  const doc = makeDoc();
  const sheetFooter = makeEl(
    doc,
    "DIV",
    rect(10, 20, 200, 40),
    {
      borderTopLeftRadius: "0px",
      borderTopRightRadius: "0px",
      borderBottomRightRadius: "12px",
      borderBottomLeftRadius: "12px",
    },
    [],
    { "data-bone-whole": "" },
  );
  const root = makeEl(doc, "DIV", rect(0, 0, 300, 200), { backgroundColor: "rgb(255, 255, 255)" }, [sheetFooter]);

  withDomGlobals(doc, true, () => {
    const bones = bonesOf(root as unknown as HTMLElement, root as unknown as HTMLElement);
    assert.equal(bones.length, 1);
    assert.equal(bones[0]!.r, "0px 0px 12px 12px");
  });
});

test("bonesOf skips text with non-numeric fontSize and rejects NaN geometry", () => {
  const doc = makeDoc();
  const badFont = makeEl(
    doc,
    "SPAN",
    rect(0, 0, 120, 20),
    { fontSize: "inherit" },
    [makeText("Hello world", [rect(0, 0, 80, 16)])],
  );
  const badBox = makeEl(
    doc,
    "DIV",
    rect(Number.NaN, 0, 80, 20),
    {},
    [],
    { "data-bone-whole": "" },
  );
  const root = makeEl(doc, "DIV", rect(0, 0, 300, 200), { backgroundColor: "rgb(255, 255, 255)" }, [badFont, badBox]);

  withDomGlobals(doc, true, () => {
    const bones = bonesOf(root as unknown as HTMLElement, root as unknown as HTMLElement);
    assert.equal(bones.length, 0, `expected no NaN bones, got ${JSON.stringify(bones)}`);
  });
});

test("bonesOf skips opacity 0.0 and visibility collapse elements", () => {
  const doc = makeDoc();
  const zeroOpacity = makeEl(doc, "DIV", rect(0, 0, 80, 20), { opacity: "0.0" }, [], { "data-bone-whole": "" });
  const collapsed = makeEl(doc, "DIV", rect(0, 30, 80, 20), { visibility: "collapse" }, [], { "data-bone-whole": "" });
  const visible = makeEl(doc, "DIV", rect(0, 60, 80, 20), { opacity: "1" }, [], { "data-bone-whole": "" });
  const root = makeEl(doc, "DIV", rect(0, 0, 300, 200), { backgroundColor: "rgb(255, 255, 255)" }, [zeroOpacity, collapsed, visible]);

  withDomGlobals(doc, true, () => {
    const bones = bonesOf(root as unknown as HTMLElement, root as unknown as HTMLElement);
    assert.equal(bones.length, 1);
    assert.equal(bones[0]!.y, 60);
  });
});

test("bonesOf works without global Node and does not clip on empty overflow strings", () => {
  const doc = makeDoc();
  const child = makeEl(doc, "DIV", rect(10, 10, 120, 20), {}, [], { "data-bone-whole": "" });
  // Parent has smaller box (width 50) with unset overflow strings: must not clip child to 50px.
  const wrapper = makeEl(doc, "DIV", rect(10, 10, 50, 20), { overflowX: "", overflowY: "" }, [child]);
  const root = makeEl(doc, "DIV", rect(0, 0, 300, 200), { backgroundColor: "rgb(255, 255, 255)" }, [wrapper]);

  withDomGlobals(doc, false, () => {
    const bones = bonesOf(root as unknown as HTMLElement, root as unknown as HTMLElement);
    assert.equal(bones.length, 1);
    assert.equal(bones[0]!.w, 120);
  });
});

test("bonesOf does not clip children when overflow styles are empty strings", () => {
  const doc = makeDoc();
  const child = makeEl(doc, "DIV", rect(10, 10, 120, 20), {}, [], { "data-bone-whole": "" });
  const wrapper = makeEl(doc, "DIV", rect(10, 10, 50, 20), { overflowX: "", overflowY: "" }, [child]);
  const root = makeEl(doc, "DIV", rect(0, 0, 300, 200), { backgroundColor: "rgb(255, 255, 255)" }, [wrapper]);

  withDomGlobals(doc, true, () => {
    const bones = bonesOf(root as unknown as HTMLElement, root as unknown as HTMLElement);
    assert.equal(bones.length, 1);
    assert.equal(bones[0]!.w, 120);
  });
});
