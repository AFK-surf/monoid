import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

const vizCss = readFileSync(new URL("../web/src/viz/viz.css", import.meta.url), "utf8");
const bridge = readFileSync(new URL("../web/src/viz/bridge.js", import.meta.url), "utf8");
const components = readFileSync(new URL("../web/src/viz/components.js", import.meta.url), "utf8");
const stillfailWebSrc = readFileSync(new URL("../pion/app/web/stillfail_web.mjs", import.meta.url), "utf8");

async function loadWatchSandboxedFrames() {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-viz-watch-"));
  try {
    const stubs: [string, string][] = [
      ["pion_wasm_rt_web.mjs", "export function createPionRuntime() {}"],
      ["pion_host_bridge.mjs", "export function attachHostBridge() {}"],
      ["pion_mbcore_bridge.mjs", "export function attachMbcoreBridge() {} export function carryAssets() {}"],
      ["pion_gpu_webgl2.mjs", "export function attachGpuBridge() {}"],
      ["pdf_provider.mjs", "export function createPdfProvider() {}"],
      ["words.mjs", "export function createWords() {}"],
      ["stillfail_web.mjs", stillfailWebSrc],
    ];
    for (const [name, src] of stubs) writeFileSync(join(dir, name), src);
    const mod = await import(pathToFileURL(join(dir, "stillfail_web.mjs")).href) as {
      watchSandboxedFrames: (doc?: Document) => () => void;
    };
    return mod.watchSandboxedFrames;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Run the registered chart with just the nodes it writes, without a browser or layout.
function chart(type: string, data: object, width = 600) {
  class Node {
    tag = "";
    clientWidth = 0;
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
  el.clientWidth = width;
  el.attrs = { type, unit: " ms", data: JSON.stringify(data) };
  el.draw();
  return el;
}

test("a stacked bar keeps gains above zero and losses below it even when they cancel", () => {
  const stack = (values: number[]) => {
    const bar = chart("bar", {
      labels: ["Mon"], series: values.map(value => ({ values: [value] })),
    });
    bar.setAttribute("stacked", "");
    bar.draw();
    return bar;
  };
  const bar = stack([6, -4, 4, -6]);
  const ticks = bar.all("text").map(t => t.children[0]);
  for (const v of [-10, 0, 10]) assert.ok(ticks.includes(`${v.toLocaleString()} ms`));

  // Swap the first gain and loss. Neither should move the other.
  const paths = bar.all("path").map(p => p.attrs.d);
  assert.equal(paths.length, 4);
  const swapped = stack([-4, 6, 4, -6]).all("path").map(p => p.attrs.d);
  assert.deepEqual(swapped, [paths[1], paths[0], paths[2], paths[3]]);
});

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

test("dense line charts partition hit rects at column midpoints so adjacent columns never overlap D7", () => {
  const labels = Array.from({ length: 60 }, (_, i) => `D${i + 1}`);
  const a = Array.from({ length: 60 }, (_, i) => 10 + i);
  const b = Array.from({ length: 60 }, (_, i) => (i % 6 === 0 ? 75 : null));
  const el = chart("line", { labels, series: [{ name: "A", values: a }, { name: "B", values: b }] }, 320);
  const rects = el.all("rect");
  assert.equal(rects.length, 60);
  for (let i = 1; i < rects.length; i++) {
    const prevRight = Number(rects[i - 1]!.attrs.x) + Number(rects[i - 1]!.attrs.width);
    const nextLeft = Number(rects[i]!.attrs.x);
    assert.ok(prevRight <= nextLeft + 1e-6, `column ${i - 1} right (${prevRight}) must not overlap column ${i} left (${nextLeft})`);
  }
  const d7Dot = el.all("circle").filter(c => Number(c.attrs.r) > 0)[1]!;
  const d7X = Number(d7Dot.attrs.cx);
  const hitAtD7 = rects.filter(r => {
    const x = Number(r.attrs.x);
    return d7X >= x && d7X <= x + Number(r.attrs.width);
  });
  assert.equal(hitAtD7.length, 1, "D7 dot center must lie inside exactly one hit rect");
  assert.equal(hitAtD7[0]!.attrs["data-tooltip"], `D7\nA: ${(16).toLocaleString()} ms\nB: ${(75).toLocaleString()} ms`);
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
  const posted: unknown[] = [];
  const parentWin = { postMessage(m: unknown) { posted.push(m); } };
  let tipHeight = 24;
  const ctx = {
    window: {},
    parent: parentWin,
    top: parentWin,
    innerWidth: 600,
    innerHeight: 230,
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
        getBoundingClientRect: () => ({ width: 80, height: tipHeight }),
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
  assert.deepEqual({ ...(posted.at(-1) as object) }, { vizMessage: true, type: "tooltip", open: true });
  assert.equal(winListeners.has("pointerleave"), false, "pointerleave must attach to documentElement, not window");
  emit(rootListeners, "pointerleave");
  assert.equal(mounted, null, "tooltip hidden on documentElement pointerleave");
  assert.deepEqual({ ...(posted.at(-1) as object) }, { vizMessage: true, type: "tooltip", open: false });

  // Multi-row tooltip on a tall column in a 230px viewport clamps inside innerHeight instead of clipping below.
  tipHeight = 60;
  const tallCol = {
    getAttribute: (k: string) => (k === "data-tooltip" ? "Mon\niOS: 10 ms\nAndroid: 80 ms" : null),
    getBoundingClientRect: () => ({ left: 40, top: 14, width: 80, height: 170, bottom: 184 }),
    closest: (sel: string) => (sel === "[data-tooltip]" ? tallCol : null),
  };
  emit(winListeners, "pointerover", { target: tallCol });
  assert.ok(mounted, "tall column tooltip shown");
  const topPx = parseFloat((mounted as { style: { top: string } }).style.top);
  assert.ok(topPx >= 4 && topPx + tipHeight <= ctx.innerHeight - 4, `tooltip top=${topPx} + h=${tipHeight} must stay within ${ctx.innerHeight}`);
  // Parent host leave message dismisses the tooltip (used for sandboxed OOPIF frames).
  emit(winListeners, "message", { source: parentWin, data: { vizMessage: true, type: "leave" } });
  assert.equal(mounted, null, "tooltip hidden on parent leave message");

  tipHeight = 24;
  emit(winListeners, "focusin", { target: tipTarget });
  assert.ok(mounted, "tooltip shown on focusin");
  emit(winListeners, "focusout", { relatedTarget: null });
  assert.equal(mounted, null, "tooltip hidden on focusout away from tooltip target");

  emit(winListeners, "focusin", { target: tipTarget });
  assert.ok(mounted, "tooltip shown again on focusin");
  emit(winListeners, "blur");
  assert.equal(mounted, null, "tooltip hidden on window blur");

  // Touch pointerleave keeps tooltip open; pointerdown on blank area and scroll hide it.
  emit(winListeners, "pointerover", { target: tipTarget, pointerType: "touch" });
  assert.ok(mounted, "tooltip shown on touch pointerover");
  emit(rootListeners, "pointerleave", { pointerType: "touch" });
  assert.ok(mounted, "touch pointerleave must not dismiss tooltip");
  emit(winListeners, "pointerdown", { target: { closest: () => null } });
  assert.equal(mounted, null, "pointerdown outside tooltip target hides touch tooltip");
  emit(winListeners, "pointerover", { target: tipTarget });
  assert.ok(mounted, "tooltip re-shown on pointerover");
  emit(winListeners, "scroll");
  assert.equal(mounted, null, "scroll hides tooltip");
});

test("watchSandboxedFrames skips leave on blur into focused iframe and touch lift, but dismisses other targets", async () => {
  const watchSandboxedFrames = await loadWatchSandboxedFrames();
  const winListeners = new Map<string, ((e?: unknown) => void)[]>();
  const docListeners = new Map<string, ((e?: unknown) => void)[]>();
  const rootListeners = new Map<string, ((e?: unknown) => void)[]>();
  const add = (map: Map<string, ((e?: unknown) => void)[]>) => (type: string, fn: (e?: unknown) => void) => {
    const list = map.get(type) ?? [];
    list.push(fn);
    map.set(type, list);
  };
  const emit = (map: Map<string, ((e?: unknown) => void)[]>, type: string, e?: unknown) => {
    for (const fn of map.get(type) ?? []) fn(e);
  };
  const sent1: unknown[] = [];
  const sent2: unknown[] = [];
  const win1 = { postMessage(m: unknown) { sent1.push(m); } };
  const win2 = { postMessage(m: unknown) { sent2.push(m); } };
  const iframe1 = { tagName: "IFRAME", hasAttribute: (a: string) => a === "sandbox", contentWindow: win1 };
  const iframe2 = { tagName: "IFRAME", hasAttribute: (a: string) => a === "sandbox", contentWindow: win2 };
  const outside = { tagName: "DIV", hasAttribute: () => false };
  const doc = {
    activeElement: outside as unknown,
    defaultView: { addEventListener: add(winListeners), removeEventListener() {} },
    documentElement: { addEventListener: add(rootListeners), removeEventListener() {} },
    addEventListener: add(docListeners),
    removeEventListener() {},
  };
  const unwatch = watchSandboxedFrames(doc as unknown as Document);
  try {
    emit(winListeners, "message", { source: win1, data: { vizMessage: true, type: "tooltip", open: true } });
    emit(winListeners, "message", { source: win2, data: { vizMessage: true, type: "tooltip", open: true } });

    // Parent blur moving focus into iframe1 must keep iframe1 open while dismissing iframe2.
    doc.activeElement = iframe1;
    emit(winListeners, "blur");
    assert.equal(sent1.length, 0, "blur into focused iframe1 must not dismiss iframe1 tooltip");
    assert.equal(sent2.length, 1, "blur into iframe1 must dismiss iframe2 tooltip");

    // Touch pointerout / documentElement pointerleave must not dismiss iframe1.
    emit(docListeners, "pointerout", { target: iframe1, pointerType: "touch" });
    emit(rootListeners, "pointerleave", { pointerType: "touch" });
    assert.equal(sent1.length, 0, "touch lift must not dismiss iframe1 tooltip");

    // Blur to non-iframe target dismisses iframe1.
    doc.activeElement = outside;
    emit(winListeners, "blur");
    assert.equal(sent1.length, 1, "blur to non-iframe target must dismiss iframe1 tooltip");
  } finally {
    unwatch();
  }
});

test("real Chromium: sandboxed pure chart-only embeds fit normal, dense, and tall tooltips and dismiss on parent pointer leave", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const watchSandboxedFrames = await loadWatchSandboxedFrames();
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());

  const makeChartDoc = (chartHtml: string) => `<!doctype html><html><head><meta charset="utf-8"><style>${vizCss}
body { margin: 0; padding: 0; }
</style><script>${bridge}</script><script>${components}</script></head><body>${chartHtml}</body></html>`;

  const denseLabels = Array.from({ length: 60 }, (_, i) => `D${i + 1}`);
  const denseA = Array.from({ length: 60 }, (_, i) => 10 + i);
  const denseB = Array.from({ length: 60 }, (_, i) => (i % 6 === 0 ? 75 : null));
  const short6 = {
    labels: ["Mon", "Tue", "Wed"],
    series: Array.from({ length: 6 }, (_, i) => ({ name: `S${i + 1}`, values: [12 + i * 7, 20 + i * 5, 16 + i * 6] })),
  };
  const tall14 = {
    labels: ["Q1", "Q2", "Q3", "Q4"],
    series: Array.from({ length: 14 }, (_, i) => ({ name: `S${i + 1}`, values: [10 + i * 5, 18 + i * 4, 14 + i * 6, 22 + i * 3] })),
  };

  const cases = [
    {
      name: "600px single line chart",
      width: 600,
      maxFrameHeight: 236,
      expectCompact: false,
      chartHtml: `<viz-chart id="line" type="line" unit=" ms" data='{"labels":["Mon","Tue","Wed"],"series":[{"name":"iOS","values":[10,40,20]},{"name":"Android","values":[80,15,60]}]}'></viz-chart>`,
      dotSelector: "svg circle",
      dotIndex: 0,
      expectedTip: `Mon\niOS: ${(10).toLocaleString()} ms\nAndroid: ${(80).toLocaleString()} ms`,
    },
    {
      name: "320px single area chart",
      width: 320,
      maxFrameHeight: 236,
      expectCompact: false,
      chartHtml: `<viz-chart id="area" type="area" unit=" ms" data='{"labels":["Mon","Tue"],"series":[{"name":"Read","values":[12,30]},{"name":"Write","values":[45,18]}]}'></viz-chart>`,
      dotSelector: "svg circle",
      dotIndex: 0,
      expectedTip: `Mon\nRead: ${(12).toLocaleString()} ms\nWrite: ${(45).toLocaleString()} ms`,
    },
    {
      name: "320px 60-point dense line chart (hover D7 dot)",
      width: 320,
      maxFrameHeight: 236,
      expectCompact: false,
      chartHtml: `<viz-chart id="dense" type="line" unit=" ms" data='${JSON.stringify({ labels: denseLabels, series: [{ name: "A", values: denseA }, { name: "B", values: denseB }] })}'></viz-chart>`,
      dotSelector: 'svg circle[r="3"]',
      dotIndex: 1,
      expectedTip: `D7\nA: ${(16).toLocaleString()} ms\nB: ${(75).toLocaleString()} ms`,
    },
    {
      name: "320px height=80 6-series area chart",
      width: 320,
      maxFrameHeight: 120,
      expectCompact: true,
      chartHtml: `<viz-chart id="short6" type="area" height="80" unit=" ms" data='${JSON.stringify(short6)}'></viz-chart>`,
      dotSelector: "svg circle",
      dotIndex: 0,
      expectedTip: ["Mon", ...short6.series.map(sr => `${sr.name}: ${sr.values[0]!.toLocaleString()} ms`)].join("\n"),
    },
    {
      name: "600px default-height 14-series line chart",
      width: 600,
      maxFrameHeight: 260,
      expectCompact: true,
      chartHtml: `<viz-chart id="tall14" type="line" unit=" ms" data='${JSON.stringify(tall14)}'></viz-chart>`,
      dotSelector: "svg circle",
      dotIndex: 0,
      expectedTip: ["Q1", ...tall14.series.map(sr => `${sr.name}: ${sr.values[0]!.toLocaleString()} ms`)].join("\n"),
    },
  ];

  for (const c of cases) {
    const page = await browser.newPage({ viewport: { width: c.width + 80, height: 420 } });
    await page.setContent(`<!doctype html><html><body style="margin:40px">
      <div id="outside" tabindex="0" style="height:40px;background:#eee;margin-bottom:12px">Outside iframe</div>
      <iframe id="f" sandbox="allow-scripts" style="width:${c.width}px;height:200px;border:0;display:block"></iframe>
    </body></html>`);
    await page.addScriptTag({ content: `(${watchSandboxedFrames.toString()})(document);` });
    await page.evaluate((html) => new Promise<void>((resolve) => {
      const iframe = document.getElementById("f") as HTMLIFrameElement;
      let gotHeight = false;
      let gotReady = false;
      const checkDone = () => {
        if (gotHeight && gotReady) {
          window.removeEventListener("message", onMsg);
          resolve();
        }
      };
      const onMsg = (e: MessageEvent) => {
        if (!e.data?.vizMessage) return;
        if (e.data.type === "height" && e.data.height > 0) {
          iframe.style.height = `${e.data.height}px`;
          gotHeight = true;
          checkDone();
        } else if (e.data.type === "ready") {
          gotReady = true;
          checkDone();
        }
      };
      window.addEventListener("message", onMsg);
      iframe.srcdoc = html;
    }), makeChartDoc(c.chartHtml));

    const frame = page.frameLocator("#f");
    const frameBox = await page.locator("#f").boundingBox();
    assert.ok(frameBox, `${c.name}: frame bounding box exists`);
    assert.ok(frameBox.height <= c.maxFrameHeight, `${c.name}: pure chart iframe height ${frameBox.height} must stay <= ${c.maxFrameHeight}`);

    const dotBox = await frame.locator(c.dotSelector).nth(c.dotIndex).boundingBox();
    assert.ok(dotBox, `${c.name}: target dot bounding box exists`);
    await page.mouse.move(dotBox.x + dotBox.width / 2, dotBox.y + dotBox.height / 2);
    const tip = frame.locator(".viz-tooltip");
    assert.equal(await tip.textContent(), c.expectedTip, `${c.name}: tooltip text`);
    const isCompact = await tip.evaluate(el => el.classList.contains("is-compact"));
    assert.equal(isCompact, c.expectCompact, `${c.name}: compact multi-column mode`);
    const tipBox = await tip.boundingBox();
    assert.ok(tipBox, `${c.name}: tooltip bounding box exists`);
    assert.ok(tipBox.x >= frameBox.x, `${c.name}: tooltip left ${tipBox.x} must stay >= frame left ${frameBox.x}`);
    assert.ok(tipBox.x + tipBox.width <= frameBox.x + frameBox.width + 0.5, `${c.name}: tooltip right must stay within frame`);
    assert.ok(tipBox.y >= frameBox.y, `${c.name}: tooltip top ${tipBox.y} must stay >= frame top ${frameBox.y}`);
    assert.ok(
      tipBox.y + tipBox.height <= frameBox.y + frameBox.height + 0.5,
      `${c.name}: tooltip bottom ${tipBox.y + tipBox.height} must not clip past frame bottom ${frameBox.y + frameBox.height}`,
    );

    // Move mouse straight out of the sandbox="allow-scripts" iframe onto #outside — tooltip must disappear.
    const outBox = await page.locator("#outside").boundingBox();
    assert.ok(outBox);
    const closed = page.evaluate(() => new Promise<void>((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (e.data?.vizMessage && e.data.type === "tooltip" && e.data.open === false) {
          window.removeEventListener("message", onMsg);
          resolve();
        }
      };
      window.addEventListener("message", onMsg);
    }));
    await page.mouse.move(outBox.x + 20, outBox.y + 20);
    await closed;
    assert.equal(await tip.count(), 0, `${c.name}: tooltip must hide when pointer leaves sandboxed iframe`);
    await page.close();
  }
});

test("real Chromium: sandboxed iframe hides tooltips on focusout and iframe blur", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  await page.setContent(`<!doctype html><html><body style="margin:24px">
    <div id="outside" tabindex="0" style="height:36px;background:#eee;margin-bottom:12px">Outside iframe</div>
    <iframe id="f" sandbox="allow-scripts" style="width:320px;height:120px;border:0;display:block"></iframe>
  </body></html>`);
  const doc = `<!doctype html><html><head><meta charset="utf-8"><style>${vizCss}</style><script>${bridge}</script></head><body>
    <button id="tipbtn" data-tooltip="Help text">Btn</button>
    <button id="otherbtn">Other</button>
  </body></html>`;
  await page.evaluate((html) => new Promise<void>((resolve) => {
    const iframe = document.getElementById("f") as HTMLIFrameElement;
    const onMsg = (e: MessageEvent) => {
      if (e.data?.vizMessage && e.data.type === "ready") {
        window.removeEventListener("message", onMsg);
        resolve();
      }
    };
    window.addEventListener("message", onMsg);
    iframe.srcdoc = html;
  }), doc);

  const frame = page.frameLocator("#f");
  const tip = frame.locator(".viz-tooltip");

  // Keyboard focusin -> focusout to non-tooltip button inside iframe -> tooltip hides.
  await frame.locator("#tipbtn").focus();
  assert.equal(await tip.textContent(), "Help text");
  await frame.locator("#otherbtn").focus();
  assert.equal(await tip.count(), 0, "tooltip must hide on focusout to non-tooltip element");

  // Keyboard focusin -> focus leaves iframe to parent page -> tooltip hides.
  await frame.locator("#tipbtn").focus();
  assert.equal(await tip.count(), 1);
  await page.locator("#outside").focus();
  assert.equal(await tip.count(), 0, "tooltip must hide when focus leaves iframe");
  await page.close();
});

test("real Chromium: touch tap and first mouse click inside sandboxed iframe preserve tooltips, while 20-series switches Mon to Tue and stays closed on direct leave", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const watchSandboxedFrames = await loadWatchSandboxedFrames();
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());

  const makeChartDoc = (chartHtml: string) => `<!doctype html><html><head><meta charset="utf-8"><style>${vizCss}
body { margin: 0; padding: 0; }
</style><script>${bridge}</script><script>${components}</script></head><body>${chartHtml}</body></html>`;

  const mountChart = async (page: Awaited<ReturnType<typeof browser.newPage>>, width: number, chartHtml: string) => {
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:24px">
      <div id="outside" tabindex="0" style="height:36px;background:#eee;margin-bottom:12px">Outside iframe</div>
      <iframe id="f" sandbox="allow-scripts" style="width:${width}px;height:200px;border:0;display:block"></iframe>
    </body></html>`);
    await page.addScriptTag({ content: `(${watchSandboxedFrames.toString()})(document);` });
    await page.evaluate((html) => new Promise<void>((resolve) => {
      const iframe = document.getElementById("f") as HTMLIFrameElement;
      let gotHeight = false;
      let gotReady = false;
      const checkDone = () => {
        if (gotHeight && gotReady) {
          window.removeEventListener("message", onMsg);
          resolve();
        }
      };
      const onMsg = (e: MessageEvent) => {
        if (!e.data?.vizMessage) return;
        if (e.data.type === "height" && e.data.height > 0) {
          iframe.style.height = `${e.data.height}px`;
          gotHeight = true;
          checkDone();
        } else if (e.data.type === "ready") {
          gotReady = true;
          checkDone();
        }
      };
      window.addEventListener("message", onMsg);
      iframe.srcdoc = html;
    }), makeChartDoc(chartHtml));
  };

  const dualLineHtml = `<viz-chart id="line" type="line" unit=" ms" data='{"labels":["Mon","Tue","Wed"],"series":[{"name":"iOS","values":[10,40,20]},{"name":"Android","values":[80,15,60]}]}'></viz-chart>`;
  const expectedDualTip = `Mon\niOS: ${(10).toLocaleString()} ms\nAndroid: ${(80).toLocaleString()} ms`;
  const flushFrames = (page: Awaited<ReturnType<typeof browser.newPage>>) =>
    page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

  // (a) Touch tap on 320px dual-series line chart keeps tooltip visible after tap/pointerup/pointerleave,
  // and tapping outside the iframe dismisses it cleanly.
  {
    const ctx = await browser.newContext({ viewport: { width: 400, height: 360 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await mountChart(page, 320, dualLineHtml);
    const frame = page.frameLocator("#f");
    const tip = frame.locator(".viz-tooltip");
    const dotBox = await frame.locator("svg circle").nth(0).boundingBox();
    assert.ok(dotBox);
    await page.touchscreen.tap(dotBox.x + dotBox.width / 2, dotBox.y + dotBox.height / 2);
    await flushFrames(page);
    assert.equal(await tip.count(), 1, "touch tap must keep tooltip visible after pointerleave");
    assert.equal(await tip.textContent(), expectedDualTip);

    const outBox = await page.locator("#outside").boundingBox();
    assert.ok(outBox);
    const closed = page.evaluate(() => new Promise<void>((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (e.data?.vizMessage && e.data.type === "tooltip" && e.data.open === false) {
          window.removeEventListener("message", onMsg);
          resolve();
        }
      };
      window.addEventListener("message", onMsg);
    }));
    await page.touchscreen.tap(outBox.x + 20, outBox.y + 18);
    await closed;
    assert.equal(await tip.count(), 0, "tapping outside iframe must dismiss touch tooltip");

    // Tapping the same point a second time must re-open the tooltip cleanly.
    await page.touchscreen.tap(dotBox.x + dotBox.width / 2, dotBox.y + dotBox.height / 2);
    await flushFrames(page);
    assert.equal(await tip.count(), 1, "re-tapping the same point must re-open touch tooltip");
    assert.equal(await tip.textContent(), expectedDualTip);
    await ctx.close();
  }

  // (b) First mouse click inside sandboxed iframe keeps tooltip visible while cursor remains on point,
  // and moving outside or blurring to another target hides it cleanly.
  {
    const page = await browser.newPage({ viewport: { width: 400, height: 360 } });
    await mountChart(page, 320, dualLineHtml);
    await page.locator("#outside").focus();
    const frame = page.frameLocator("#f");
    const tip = frame.locator(".viz-tooltip");
    const dotBox = await frame.locator("svg circle").nth(0).boundingBox();
    assert.ok(dotBox);
    const cx = dotBox.x + dotBox.width / 2;
    const cy = dotBox.y + dotBox.height / 2;
    await page.mouse.move(cx, cy);
    assert.equal(await tip.textContent(), expectedDualTip);
    await page.mouse.click(cx, cy);
    await flushFrames(page);
    assert.equal(await tip.count(), 1, "first mouse click inside iframe must not dismiss tooltip on parent blur");
    assert.equal(await tip.textContent(), expectedDualTip);

    const outBox = await page.locator("#outside").boundingBox();
    assert.ok(outBox);
    const closed = page.evaluate(() => new Promise<void>((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (e.data?.vizMessage && e.data.type === "tooltip" && e.data.open === false) {
          window.removeEventListener("message", onMsg);
          resolve();
        }
      };
      window.addEventListener("message", onMsg);
    }));
    await page.mouse.move(outBox.x + 20, outBox.y + 18);
    await closed;
    assert.equal(await tip.count(), 0, "moving pointer out of iframe after click must hide tooltip");

    // Hover again without clicking (parent keeps focus) and dispatch parent blur -> tooltip hides.
    await page.locator("#outside").focus();
    const opened = page.evaluate(() => new Promise<void>((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (e.data?.vizMessage && e.data.type === "tooltip" && e.data.open === true) {
          window.removeEventListener("message", onMsg);
          resolve();
        }
      };
      window.addEventListener("message", onMsg);
    }));
    await page.mouse.move(cx, cy);
    await opened;
    assert.equal(await tip.count(), 1);
    const closedOnBlur = page.evaluate(() => new Promise<void>((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (e.data?.vizMessage && e.data.type === "tooltip" && e.data.open === false) {
          window.removeEventListener("message", onMsg);
          resolve();
        }
      };
      window.addEventListener("message", onMsg);
    }));
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await closedOnBlur;
    assert.equal(await tip.count(), 0, "parent blur to non-iframe target must hide hovered tooltip");
    await page.close();
  }

  // (c) 320px height="80" 20-series area chart keeps .viz-tooltip pointer-events: none so Mon -> Tue switches immediately
  // and moving directly from Mon out to the parent page stays closed without re-triggering pointerover.
  const tall20 = {
    labels: ["Mon", "Tue", "Wed"],
    series: Array.from({ length: 20 }, (_, i) => ({
      name: `S${i + 1}`,
      values: [Number((12345.67 + 7 * i).toFixed(2)), Number((12400.12 + 5 * i).toFixed(2)), Number((12380.45 + 6 * i).toFixed(2))],
    })),
  };
  const tall20Html = `<viz-chart id="tall20" type="area" height="80" unit=" ms" data='${JSON.stringify(tall20)}'></viz-chart>`;

  await t.test("20-series direct leave from Mon to parent stays closed", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 320 } });
    try {
      await mountChart(page, 320, tall20Html);
      const frame = page.frameLocator("#f");
      const tip = frame.locator(".viz-tooltip");
      const monDot = await frame.locator("svg circle").nth(0).boundingBox();
      const outBox = await page.locator("#outside").boundingBox();
      assert.ok(monDot && outBox);

      await page.mouse.move(monDot.x + monDot.width / 2, monDot.y + monDot.height / 2);
      assert.equal(await tip.count(), 1, "Mon tooltip opens on hover");
      assert.ok((await tip.textContent())?.startsWith("Mon\n"), "Mon tooltip shows Mon data");

      // Move directly from Mon's data point out to parent #outside without stepping onto another element first.
      await page.mouse.move(outBox.x + 20, outBox.y + 18);
      await flushFrames(page);
      assert.equal(await tip.count(), 0, "moving pointer directly from Mon out of iframe must keep tooltip closed");
    } finally {
      await page.close();
    }
  });

  await t.test("20-series Mon -> Tue hover switches immediately and keeps pointer-events: none", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 320 } });
    try {
      await mountChart(page, 320, tall20Html);
      const frame = page.frameLocator("#f");
      const tip = frame.locator(".viz-tooltip");
      const monDot = await frame.locator("svg circle").nth(0).boundingBox();
      const tueDot = await frame.locator("svg circle").nth(1).boundingBox();
      assert.ok(monDot && tueDot);

      await page.mouse.move(monDot.x + monDot.width / 2, monDot.y + monDot.height / 2);
      assert.equal(await tip.count(), 1, "Mon tooltip opens on hover");
      assert.ok((await tip.textContent())?.startsWith("Mon\n"), "Mon tooltip shows Mon data");

      // Move directly from Mon to Tue -> tooltip must switch to Tue immediately (not stuck on Mon).
      await page.mouse.move(tueDot.x + tueDot.width / 2, tueDot.y + tueDot.height / 2);
      await flushFrames(page);
      assert.equal(await tip.count(), 1, "Tue tooltip stays visible after moving directly from Mon");
      assert.ok((await tip.textContent())?.startsWith("Tue\n"), `expected Tue tooltip after moving directly from Mon, got: ${(await tip.textContent())?.slice(0, 32)}`);
      assert.equal(
        await tip.evaluate((el) => getComputedStyle(el).pointerEvents),
        "none",
        ".viz-tooltip must stay pointer-events: none so it never intercepts adjacent columns",
      );
    } finally {
      await page.close();
    }
  });
});
