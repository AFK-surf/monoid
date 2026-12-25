import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

async function preview() {
  const script = await readFile(new URL("../pion/app/assets/preview/page.js", import.meta.url), "utf8");
  class Button {
    localName = "button";
    parentElement: object | null = null;
    classList = [];
    isConnected = true;
    rect = { x: 20, y: 40, width: 100, height: 30 };
    closest() { return null; }
    getAttribute() { return null; }
    hasAttribute() { return false; }
    getBoundingClientRect() {
      const { x, y, width } = this.rect;
      return { ...this.rect, left: x, right: x + width, top: y };
    }
  }
  let click!: (event: object) => void;
  const page = {
    EventTarget, addEventListener() {}, __stillfailBodies: true, location: new URL("https://service.example/"),
    StillFailPreviewNative: { marked() {} }, requestAnimationFrame: () => 1,
    Element: Button, HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLImageElement: class {},
    DOMRect: class {}, innerWidth: 390, innerHeight: 600, scrollX: 0, scrollY: 0,
    getComputedStyle: (el: object) => ({ position: "static", overflowX: "visible", ...el }),
    document: { addEventListener(type: string, fn: typeof click) { if (type === "click") click = fn; } },
  };
  const context = Object.assign(page, { window: page, self: page, top: page });
  const marks = runInNewContext(script + "\nwindow.__stillfailMarks", context);
  marks.on(true);
  function pick() {
    const button = new Button();
    click({ type: "click", target: button, preventDefault() {}, stopImmediatePropagation() {} });
    return button;
  }
  return { pick, marks };
}

// The panel's content runs from 60 to 200, inside its two-pixel border.
const panel = {
  overflowX: "auto", clientLeft: 2, clientWidth: 140, offsetWidth: 144, scrollWidth: 1200,
  getBoundingClientRect: () => ({ left: 58, right: 202, width: 144 }),
};

test("a preview screenshot keeps the current button width separate from the viewport", async () => {
  const { pick, marks } = await preview();
  const { rect } = pick();
  rect.width = 120;
  const shot = JSON.parse(marks.place(1, false));
  assert.equal(shot.width, 390);
  assert.deepEqual(shot.rect, rect);
  rect.x = 360;
  assert.equal(JSON.parse(marks.place(1, false)).rect.width, 30);
});

test("a preview screenshot boxes only the part still inside the scroller", async () => {
  const { pick, marks } = await preview();
  const button = pick();
  button.parentElement = { parentElement: panel };
  for (const [x, left, width] of [
    [-39.625, 60, 0.375], [-39, 60, 1], [20, 60, 60], [160, 160, 40], [199.625, 199.625, 0.375],
  ] as const) {
    button.rect.x = x;
    assert.deepEqual(JSON.parse(marks.place(1, false)).rect, { x: left, y: 40, width, height: 30 });
  }
});

test("fully clipped and touching marks keep their old placement alongside a visible mark", async () => {
  const { pick, marks } = await preview();
  const first = pick();
  const second = pick();
  first.parentElement = { parentElement: panel };
  first.rect.width = 430;
  for (const x of [-400, -370, 200, 210]) {
    first.rect.x = x;
    assert.deepEqual(JSON.parse(marks.place(1, false)), { x, y: 40, width: 390, height: 30, scrollY: 0 });
    assert.deepEqual(JSON.parse(marks.place(2, false)).rect, second.rect);
  }
  assert.equal(marks.place(3, false), null);
});
