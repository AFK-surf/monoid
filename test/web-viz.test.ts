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
});

test("real Chromium: sandboxed single-chart embeds clamp multi-row tooltips inside viewport and dismiss on parent pointer leave", { skip: !process.env.CHROMIUM_PATH }, async (t) => {
  const watchSandboxedFrames = await loadWatchSandboxedFrames();
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());

  const makeDoc = (chartHtml: string) => `<!doctype html><html><head><meta charset="utf-8"><style>${vizCss}
body { margin: 0; padding: 0; }
</style><script>${bridge}</script><script>${components}</script></head><body>
${chartHtml}
<button id="tipbtn" data-tooltip="Help text">Btn</button>
<button id="otherbtn">Other</button>
</body></html>`;

  const cases = [
    {
      name: "600px single line chart",
      width: 600,
      chartHtml: `<viz-chart id="line" type="line" unit=" ms" data='{"labels":["Mon","Tue","Wed"],"series":[{"name":"iOS","values":[10,40,20]},{"name":"Android","values":[80,15,60]}]}'></viz-chart>`,
      expectedTip: `Mon\niOS: ${(10).toLocaleString()} ms\nAndroid: ${(80).toLocaleString()} ms`,
    },
    {
      name: "320px single area chart",
      width: 320,
      chartHtml: `<viz-chart id="area" type="area" unit=" ms" data='{"labels":["Mon","Tue"],"series":[{"name":"Read","values":[12,30]},{"name":"Write","values":[45,18]}]}'></viz-chart>`,
      expectedTip: `Mon\nRead: ${(12).toLocaleString()} ms\nWrite: ${(45).toLocaleString()} ms`,
    },
  ];

  for (const c of cases) {
    const page = await browser.newPage({ viewport: { width: c.width + 80, height: 400 } });
    await page.setContent(`<!doctype html><html><body style="margin:40px">
      <div id="outside" tabindex="0" style="height:40px;background:#eee;margin-bottom:12px">Outside iframe</div>
      <iframe id="f" sandbox="allow-scripts" style="width:${c.width}px;height:230px;border:0;display:block"></iframe>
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
    }), makeDoc(c.chartHtml));

    const frame = page.frameLocator("#f");
    const frameBox = await page.locator("#f").boundingBox();
    assert.ok(frameBox, `${c.name}: frame bounding box exists`);

    // Hover directly over Series 0 circle — must include ALL series and stay fully inside the iframe viewport.
    const dotBox = await frame.locator("svg circle").nth(0).boundingBox();
    assert.ok(dotBox, `${c.name}: first circle bounding box exists`);
    await page.mouse.move(dotBox.x + dotBox.width / 2, dotBox.y + dotBox.height / 2);
    const tip = frame.locator(".viz-tooltip");
    assert.equal(await tip.textContent(), c.expectedTip, `${c.name}: combined multi-series tooltip text`);
    const tipBox = await tip.boundingBox();
    assert.ok(tipBox, `${c.name}: tooltip bounding box exists`);
    assert.ok(tipBox.y >= frameBox.y, `${c.name}: tooltip top ${tipBox.y} must stay >= frame top ${frameBox.y}`);
    assert.ok(
      tipBox.y + tipBox.height <= frameBox.y + frameBox.height,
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

    // Keyboard focusin -> focusout to non-tooltip button inside iframe -> tooltip hides.
    await frame.locator("#tipbtn").focus();
    assert.equal(await tip.textContent(), "Help text");
    await frame.locator("#otherbtn").focus();
    assert.equal(await tip.count(), 0, `${c.name}: tooltip must hide on focusout to non-tooltip element`);

    // Keyboard focusin -> focus leaves iframe to parent page -> tooltip hides.
    await frame.locator("#tipbtn").focus();
    assert.equal(await tip.count(), 1);
    await page.locator("#outside").focus();
    assert.equal(await tip.count(), 0, `${c.name}: tooltip must hide when focus leaves iframe`);
    await page.close();
  }
});
