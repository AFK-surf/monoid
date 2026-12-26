import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const vizCss = readFileSync(new URL("../web/src/viz/viz.css", import.meta.url), "utf8");
const bridge = readFileSync(new URL("../web/src/viz/bridge.js", import.meta.url), "utf8");
const components = readFileSync(new URL("../web/src/viz/components.js", import.meta.url), "utf8");

// Run the registered chart with just the nodes it writes, without a browser or layout.
function chart(type: string, data: object) {
  class Node {
    tag = "";
    attrs: Record<string, string> = {};
    style = { cssText: "" };
    children: (Node | string)[] = [];
    setAttribute(k: string, v: string) { this.attrs[k] = v; }
    getAttribute(k: string) { return this.attrs[k] ?? null; }
    hasAttribute(k: string) { return Object.hasOwn(this.attrs, k); }
    append(child: Node | string) { this.children.push(child); }
    replaceChildren(...children: Node[]) { this.children = children; }
    all(tag: string): Node[] {
      return this.children.flatMap(child => typeof child === "string" ? [] : child.tag === tag ? [child] : child.all(tag));
    }
  }
  const createElement = (tag: string) => Object.assign(new Node(), { tag });
  const elements = new Map<string, new () => Node & { draw(): void }>();
  runInNewContext(components, {
    Node, HTMLElement: Node, window: {}, addEventListener() {}, ResizeObserver: class { observe() {} },
    customElements: { get: elements.get.bind(elements), define: elements.set.bind(elements) },
    document: { createElement, createElementNS: (_: string, tag: string) => createElement(tag), createTextNode: String, getElementById: () => null },
  });
  const Chart = elements.get("viz-chart")!;
  const el = new Chart();
  el.attrs = { type, unit: " ms", data: JSON.stringify(data) };
  el.draw();
  return el;
}

test("an all-zero donut shows the real total and no slices", () => {
  const el = chart("donut", { labels: ["Read", "Write"], values: [0, 0] });
  const zero = (0).toLocaleString() + " ms";
  assert.deepEqual(el.all("text")[0]?.children, [zero]);
  assert.equal(el.all("path").length, 0);
  assert.deepEqual(el.all("b").map(n => n.children[0]), [zero, zero]);
});

test("zero pie slices keep their legend colors without taking pointer hits", () => {
  const el = chart("pie", { items: [{ label: "Idle", value: 0 }, { label: "Read", value: 7 }, { label: "Write", value: 0 }] });
  const paths = el.all("path");
  assert.deepEqual(paths.map(n => n.attrs["data-tooltip"]), [`Read: ${(7).toLocaleString()} ms (${(100).toLocaleString()}%)`]);
  assert.equal(paths[0]?.attrs.fill, "var(--viz-series-2)");
  assert.deepEqual(el.all("i").map(n => n.style.cssText), [1, 2, 3].map(i => `background:var(--viz-series-${i})`));
});

test("multi-series line and area charts emit one combined tooltip per column without shadowing earlier series", () => {
  const data = {
    labels: ["Mon", "Tue", "Wed"],
    series: [
      { name: "iOS", values: [10, 40, null] },
      { name: "Android", values: [80, null, null] },
    ],
  };
  for (const type of ["line", "area"] as const) {
    const el = chart(type, data);
    const rects = el.all("rect");
    assert.deepEqual(
      rects.map(r => r.attrs["data-tooltip"]),
      [
        `Mon\niOS: ${(10).toLocaleString()} ms\nAndroid: ${(80).toLocaleString()} ms`,
        `Tue\niOS: ${(40).toLocaleString()} ms`,
      ],
    );
  }
  const single = chart("line", { labels: ["Mon"], name: "iOS", values: [10] });
  assert.deepEqual(single.all("rect").map(r => r.attrs["data-tooltip"]), [`Mon · iOS: ${(10).toLocaleString()} ms`]);
});

test("viz bridge hides tooltips on root pointerleave, focusout, and blur", () => {
  const winListeners = new Map<string, ((e?: unknown) => void)[]>();
  const rootListeners = new Map<string, ((e?: unknown) => void)[]>();
  const on = (map: Map<string, ((e?: unknown) => void)[]>) => (type: string, fn: (e?: unknown) => void) => {
    const list = map.get(type) ?? [];
    list.push(fn);
    map.set(type, list);
  };
  const emit = (map: Map<string, ((e?: unknown) => void)[]>, type: string, e?: unknown) => {
    for (const fn of map.get(type) ?? []) fn(e);
  };
  let mounted: Record<string, unknown> | null = null;
  const root = { style: { setProperty() {} }, dataset: {}, addEventListener: on(rootListeners) };
  const body = {
    append(el: Record<string, unknown>) { mounted = el; },
    scrollHeight: 100,
    getBoundingClientRect: () => ({ height: 100 }),
  };
  const parentWin = { postMessage() {} };
  const ctx = {
    window: {},
    parent: parentWin,
    top: parentWin,
    innerWidth: 600,
    navigator: {},
    ResizeObserver: class { observe() {} },
    CustomEvent: class {},
    addEventListener: on(winListeners),
    dispatchEvent() {},
    document: {
      documentElement: root,
      body,
      fonts: { ready: Promise.resolve() },
      getElementById: () => null,
      createElement: () => ({
        className: "",
        role: "",
        textContent: "",
        style: { left: "", top: "" },
        getBoundingClientRect: () => ({ width: 80, height: 24 }),
        remove() { mounted = null; },
      }),
    },
  };
  runInNewContext(bridge, ctx);

  const tipTarget = {
    getAttribute: (k: string) => (k === "data-tooltip" ? "Series A: 10 ms" : null),
    getBoundingClientRect: () => ({ left: 40, top: 60, width: 20, height: 20, bottom: 80 }),
    closest: (sel: string) => (sel === "[data-tooltip]" ? tipTarget : null),
  };

  emit(winListeners, "pointerover", { target: tipTarget });
  assert.ok(mounted, "tooltip shown on pointerover");
  assert.equal(winListeners.has("pointerleave"), false, "pointerleave must attach to documentElement, not window");
  emit(rootListeners, "pointerleave");
  assert.equal(mounted, null, "tooltip hidden on documentElement pointerleave");

  emit(winListeners, "focusin", { target: tipTarget });
  assert.ok(mounted, "tooltip shown on focusin");
  emit(winListeners, "focusout", { relatedTarget: null });
  assert.equal(mounted, null, "tooltip hidden on focusout away from tooltip target");

  emit(winListeners, "focusin", { target: tipTarget });
  assert.ok(mounted, "tooltip shown again on focusin");
  emit(winListeners, "blur");
  assert.equal(mounted, null, "tooltip hidden on window blur");
});

test("real Chromium: multi-series line/area hover shows all series and tooltip hides on leave and focusout", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 700 } });
  const iframeHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${vizCss}
body { margin: 0; padding: 0; }
</style><script>${bridge}</script><script>${components}</script></head><body>
<viz-chart id="line" type="line" unit=" ms" data='{"labels":["Mon","Tue","Wed"],"series":[{"name":"iOS","values":[10,40,20]},{"name":"Android","values":[80,15,60]}]}'></viz-chart>
<viz-chart id="area" type="area" unit=" ms" data='{"labels":["Mon","Tue"],"series":[{"name":"Read","values":[12,30]},{"name":"Write","values":[45,18]}]}'></viz-chart>
<button id="tipbtn" data-tooltip="Help text">Btn</button>
<button id="otherbtn">Other</button>
</body></html>`;

  await page.setContent(`<!doctype html><html><body style="margin:40px">
    <div id="outside" tabindex="0" style="height:60px;background:#eee">Outside iframe</div>
    <iframe id="f" style="width:600px;height:520px;border:0"></iframe>
  </body></html>`);
  await page.evaluate((html) => new Promise<void>((resolve) => {
    const iframe = document.getElementById("f") as HTMLIFrameElement;
    iframe.addEventListener("load", () => resolve(), { once: true });
    iframe.srcdoc = html;
  }), iframeHtml);

  const frame = page.frameLocator("#f");

  // Hover directly over Series 0 ("iOS", value 10) circle — must include BOTH iOS and Android, not only Android.
  const iosBox = await frame.locator("#line svg circle").nth(0).boundingBox();
  assert.ok(iosBox, "iOS circle bounding box exists");
  await page.mouse.move(iosBox.x + iosBox.width / 2, iosBox.y + iosBox.height / 2);
  const lineTip = await frame.locator(".viz-tooltip").textContent();
  assert.equal(lineTip, `Mon\niOS: ${(10).toLocaleString()} ms\nAndroid: ${(80).toLocaleString()} ms`);

  // Hover directly over Series 0 ("Read") circle in the area chart.
  const readBox = await frame.locator("#area svg circle").nth(0).boundingBox();
  assert.ok(readBox, "Read circle bounding box exists");
  await page.mouse.move(readBox.x + readBox.width / 2, readBox.y + readBox.height / 2);
  const areaTip = await frame.locator(".viz-tooltip").textContent();
  assert.equal(areaTip, `Mon\nRead: ${(12).toLocaleString()} ms\nWrite: ${(45).toLocaleString()} ms`);

  // Move mouse straight out of the iframe onto #outside — tooltip must disappear.
  await page.mouse.move(100, 20);
  assert.equal(await frame.locator(".viz-tooltip").count(), 0, "tooltip must hide when pointer leaves iframe");

  // Keyboard focusin -> focusout to non-tooltip button inside iframe -> tooltip hides.
  await frame.locator("#tipbtn").focus();
  assert.equal(await frame.locator(".viz-tooltip").textContent(), "Help text");
  await frame.locator("#otherbtn").focus();
  assert.equal(await frame.locator(".viz-tooltip").count(), 0, "tooltip must hide on focusout to non-tooltip element");

  // Keyboard focusin -> focus leaves iframe to parent page -> tooltip hides.
  await frame.locator("#tipbtn").focus();
  assert.equal(await frame.locator(".viz-tooltip").count(), 1);
  await page.locator("#outside").focus();
  assert.equal(await frame.locator(".viz-tooltip").count(), 0, "tooltip must hide when focus leaves iframe");
});
