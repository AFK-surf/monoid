// Web boot handoff (`pion/app/web/app.js`, `pion/app/web/stillfail_web.mjs`, `web/src/app/core.ts`):
// async Wasm module load/boot errors must reject to the host page's `bootFailed()` reload UI and must never
// let `core.ts` continue to register the Service Worker `stillfailShowing` handler on a dead page.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { isNoise, thrownText, WEB_FATAL } from "../web/src/app/client-error.ts";
import { interLatin } from "../web/src/app/boot.ts";
import { CoreWorker } from "../web/src/app/core-worker.ts";
import { HANDOVER } from "../web/src/app/handover.ts";
import { keepHistory } from "../web/src/app/page-history.ts";

const APP_JS = readFileSync(new URL("../pion/app/web/app.js", import.meta.url), "utf8");
const CORE_TS = readFileSync(new URL("../web/src/app/core.ts", import.meta.url), "utf8");

test("web boot skips an optional asset whose download fails after successful headers", async (t) => {
  const { fetchOptionalAsset } = await import("../web/src/app/boot.ts");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2));
      controller.error(new TypeError("download interrupted"));
    },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(body, { status: 200 }));
  assert.equal(await fetchOptionalAsset("/font.woff2"), null);
});

test("web boot gives complete assets their bytes and skips missing assets", async (t) => {
  const { fetchOptionalAsset } = await import("../web/src/app/boot.ts");
  const bytes = Uint8Array.of(1, 2, 3);
  t.mock.method(globalThis, "fetch", async (url: string) => url === "/font.woff2"
    ? new Response(bytes)
    : new Response("Not found", { status: 404 }));
  assert.deepEqual(await fetchOptionalAsset("/font.woff2"), bytes);
  assert.equal(await fetchOptionalAsset("/missing.woff2"), null);
});

test("pion/app/web/app.js hands async bootStillfail promise and beforeRun hook to __mbappBoot and propagates rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-"));
  try {
    writeFileSync(
      join(dir, "stillfail_web.mjs"),
      `export async function bootStillfail(opts) {
        globalThis.__capturedBootOpts = opts;
        if (typeof opts.beforeRun === "function") await opts.beforeRun();
        throw new Error("wasm fetch 503");
      }\n`,
    );
    const scriptUrl = pathToFileURL(join(dir, "app.js")).href + "?b=test123";
    let received: Promise<unknown> | null = null;
    let beforeRan = false;
    const prevBoot = (globalThis as Record<string, unknown>).__mbappBoot;
    const prevBefore = (globalThis as Record<string, unknown>).__mbBeforeRun;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevCaptured = (globalThis as Record<string, unknown>).__capturedBootOpts;
    try {
      (globalThis as Record<string, unknown>).__mbappBoot = (p: Promise<unknown>) => { received = p; };
      (globalThis as Record<string, unknown>).__mbBeforeRun = async () => { beforeRan = true; };
      (globalThis as Record<string, unknown>).document = { currentScript: { src: scriptUrl } };
      vm.runInThisContext(APP_JS, {
        filename: "pion/app/web/app.js",
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      assert.ok(received !== null, "__mbappBoot must receive the async boot promise synchronously");
      await assert.rejects(received!, /wasm fetch 503/);
      assert.equal(beforeRan, true, "beforeRun hook must be forwarded into bootStillfail");
      const opts = (globalThis as Record<string, unknown>).__capturedBootOpts as { wasmUrl: URL };
      assert.ok(opts.wasmUrl.href.endsWith("/stillfail_web.wasm?b=test123"), `unexpected wasmUrl: ${opts.wasmUrl.href}`);
    } finally {
      if (prevBoot === undefined) delete (globalThis as Record<string, unknown>).__mbappBoot;
      else (globalThis as Record<string, unknown>).__mbappBoot = prevBoot;
      if (prevBefore === undefined) delete (globalThis as Record<string, unknown>).__mbBeforeRun;
      else (globalThis as Record<string, unknown>).__mbBeforeRun = prevBefore;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevCaptured === undefined) delete (globalThis as Record<string, unknown>).__capturedBootOpts;
      else (globalThis as Record<string, unknown>).__capturedBootOpts = prevCaptured;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pion/app/web/app.js standalone mode catches boot failure without unhandled rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-standalone-"));
  try {
    writeFileSync(
      join(dir, "stillfail_web.mjs"),
      `export async function bootStillfail() { throw new Error("standalone fail"); }\n`,
    );
    const scriptUrl = pathToFileURL(join(dir, "app.js")).href;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevErr = console.error;
    let resolveLogged: ((s: string) => void) | null = null;
    const sawLogged = new Promise<string>((r) => { resolveLogged = r; });
    try {
      (globalThis as Record<string, unknown>).document = { currentScript: { src: scriptUrl } };
      console.error = (...args: unknown[]) => {
        const line = args.map(String).join(" ");
        if (line.includes("still.fail (Pion):")) resolveLogged?.(line);
      };
      vm.runInThisContext(APP_JS, {
        filename: "pion/app/web/app.js",
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      const logged = await sawLogged;
      assert.match(logged, /still\.fail \(Pion\):.*standalone fail/);
    } finally {
      console.error = prevErr;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web/src/app/core.ts gates Service Worker stillfailShowing on firstFrameDrawn after appBoot", () => {
  const bootAwaitIdx = CORE_TS.indexOf("await appBoot;");
  const swListenIdx = CORE_TS.indexOf("if (data?.stillfailShowing)");
  const frameGuardIdx = CORE_TS.indexOf("if (!firstFrameDrawn) {", bootAwaitIdx);
  assert.ok(bootAwaitIdx > 0, "core.ts must await appBoot");
  assert.ok(frameGuardIdx > bootAwaitIdx && frameGuardIdx < swListenIdx, "SW listener must stay silent until firstFrameDrawn");
  // Before the first frame the listener keeps a navigation for later, answers nothing and returns.
  const beforeFrame = CORE_TS.slice(frameGuardIdx, swListenIdx);
  assert.match(beforeFrame, /pendingNavigate = data\.stillfailNavigate;\s*\}\s*return;\s*\}\s*$/);
  assert.doesNotMatch(beforeFrame, /postMessage/);
});

test("web/src/app/navigate.ts accepts only same-window same-origin stillfailNavigate and core.ts wires it + page origin", async () => {
  const { stillfailWindowNavigateTarget } = await import("../web/src/app/navigate.ts");
  const selfWin = {};
  const otherWin = {};
  assert.equal(
    stillfailWindowNavigateTarget({ source: selfWin, origin: "https://app.still.fail", data: { stillfailNavigate: "/o/w1/s1/c2" } }, selfWin, "https://app.still.fail"),
    "/o/w1/s1/c2",
  );
  assert.equal(
    stillfailWindowNavigateTarget({ source: otherWin, origin: "https://app.still.fail", data: { stillfailNavigate: "/o/w1/s1/c2" } }, selfWin, "https://app.still.fail"),
    null,
    "messages from another window must be rejected",
  );
  assert.equal(
    stillfailWindowNavigateTarget({ source: selfWin, origin: "https://evil.example", data: { stillfailNavigate: "/o/w1/s1/c2" } }, selfWin, "https://app.still.fail"),
    null,
    "cross-origin messages must be rejected",
  );
  assert.equal(
    stillfailWindowNavigateTarget({ source: selfWin, origin: "https://app.still.fail", data: { stillfailNavigate: "" } }, selfWin, "https://app.still.fail"),
    null,
  );
  assert.ok(CORE_TS.includes('window.addEventListener("message"'), "core.ts must listen on window message for extension share-in");
  assert.ok(CORE_TS.includes("stillfailWindowNavigateTarget(event, window, location.origin)"), "core.ts must validate via stillfailWindowNavigateTarget");
  assert.ok(CORE_TS.includes('if (name === "stillfail.page.origin") return location.origin;'), "core.ts must expose stillfail.page.origin");
  assert.ok(CORE_TS.includes('if (name === "stillfail.page.beta") return BETA ? "1" : "";'), "core.ts must expose stillfail.page.beta");
});

test("web boot keeps the ground until the host presents its first frame", async (t) => {
  const { bootGoesWithFirstFrame } = await import("../web/src/app/boot.ts");
  const calls: string[] = [];
  const frames: (() => void)[] = [];
  const notify: (() => void)[] = [];
  const globals = globalThis as Record<string, unknown>;
  for (const name of ["document", "requestAnimationFrame"]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globals[name];
    });
  }
  globals.document = {
    getElementById: () => ({ remove: () => calls.push("removed") }),
    documentElement: { hasAttribute: () => true },
  };
  globals.requestAnimationFrame = (fn: () => void) => { calls.push("scheduled"); return frames.push(fn); };
  const host = {
    present() { return false; },
    setOnFirstPresented(fn: () => void) { notify.push(fn); },
  };
  const presented = () => calls.push("presented");
  bootGoesWithFirstFrame(host, presented);
  assert.equal(host.present(), false);
  assert.equal(host.present(), false);
  assert.deepEqual(calls, []);
  assert.equal(notify.length, 1);
  notify[0]!();
  notify[0]!();
  assert.deepEqual(calls, ["presented", "scheduled"]);
  frames[0]!();
  assert.deepEqual(calls, ["presented", "scheduled", "removed"]);

  calls.length = 0;
  bootGoesWithFirstFrame(undefined, presented);
  assert.deepEqual(calls, ["removed"]);

  // Prefer addOnFirstPresented over setOnFirstPresented when available (Invar WebGPU host).
  calls.length = 0;
  const added: (() => void)[] = [];
  let legacySetCalled = 0;
  const modernHost = {
    present() { return false; },
    addOnFirstPresented(fn: () => void) { added.push(fn); return () => {}; },
    setOnFirstPresented() { legacySetCalled++; },
  };
  bootGoesWithFirstFrame(modernHost, presented);
  assert.equal(added.length, 1);
  assert.equal(legacySetCalled, 0);
  added[0]!();
  added[0]!();
  assert.deepEqual(calls, ["presented", "scheduled"]);
});

test("host-backend tracker seeds default WebGL 2 from H.ready, lets invar:backend override it, and fails boot on invar:fatal", async () => {
  const { createHostBackendTracker } = await import("../web/src/app/host-backend.ts");
  const updates: { backend: string; fallbackReason: string | null; gen: number | null; fromEvent: boolean }[] = [];
  const tracker = createHostBackendTracker((state, fromEvent) => {
    updates.push({ ...state, fromEvent });
  });

  // Default WebGL 2 startup: H.ready resolves without any invar:backend event
  let resolveReady!: (v: unknown) => void;
  const ready = new Promise((r) => { resolveReady = r; });
  tracker.seedFromHost({ ready, backendInfo: () => ({ kind: "pending", fallbackReason: null }) });
  assert.equal(tracker.serialized(), "");

  resolveReady({ backend: "webgl2", fallbackReason: null });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(JSON.parse(tracker.serialized()), { backend: "webgl2", fallbackReason: null, gen: null });
  assert.equal(updates.at(-1)?.fromEvent, false);

  // Subsequent invar:backend fallback event must override seeded state
  tracker.onBackendEvent(new CustomEvent("invar:backend", { detail: { backend: "webgl2", fallbackReason: "device-lost", gen: 2 } }));
  assert.deepEqual(JSON.parse(tracker.serialized()), { backend: "webgl2", fallbackReason: "device-lost", gen: 2 });
  assert.equal(updates.at(-1)?.fromEvent, true);

  // Earlier invar:backend event must never be overwritten by a late H.ready resolution
  const tracker2 = createHostBackendTracker();
  let resolveLate!: (v: unknown) => void;
  tracker2.seedFromHost({ ready: new Promise((r) => { resolveLate = r; }) });
  tracker2.onBackendEvent(new CustomEvent("invar:backend", { detail: { backend: "webgpu", fallbackReason: null, gen: 1 } }));
  resolveLate({ backend: "webgl2", fallbackReason: null });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(JSON.parse(tracker2.serialized()), { backend: "webgpu", fallbackReason: null, gen: 1 });

  // invar:fatal with backend="none" triggers bootFailed immediately (both during boot and at runtime)
  const reported: string[] = [];
  let bootFailedCount = 0;
  const doubleFail = new CustomEvent("invar:fatal", {
    detail: { backend: "none", reason: "wgpu-unsupported+webgl2-failed", error: new Error("WebGL2 is required") },
  });
  assert.equal(
    tracker.onFatalEvent(doubleFail, {
      firstFrameDrawn: false,
      reportFatal: (t) => reported.push(t),
      onBootFailed: () => { bootFailedCount++; },
    }),
    true,
  );
  assert.equal(bootFailedCount, 1);
  assert.equal(reported.length, 1);

  assert.equal(
    tracker.onFatalEvent(doubleFail, {
      firstFrameDrawn: true,
      reportFatal: (t) => reported.push(t),
      onBootFailed: () => { bootFailedCount++; },
    }),
    true,
  );
  assert.equal(bootFailedCount, 2);

  // Non-graphics invar:fatal after first frame reports error without forcing boot overlay
  const runtimeTrap = new CustomEvent("invar:fatal", { detail: { error: new Error("wasm trap") } });
  assert.equal(
    tracker.onFatalEvent(runtimeTrap, {
      firstFrameDrawn: true,
      reportFatal: (t) => reported.push(t),
      onBootFailed: () => { bootFailedCount++; },
    }),
    false,
  );
  assert.equal(bootFailedCount, 2);
});

test("a failed core catalog offers a localized reload on startup and restores #boot after the first frame", async (t) => {
  const { bootIsTerminal } = await import("../web/src/app/boot.ts");
  const { bootText } = await import("../web/src/app/gpu.ts");
  const globals = globalThis as Record<string, unknown>;
  for (const name of ["document", "window", "location", "navigator"]) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else delete globals[name];
    });
  }
  interface FakeNode {
    id?: string;
    className?: string;
    textContent?: string;
    hidden?: boolean;
    onclick?: () => void;
    children: FakeNode[];
    classes: Set<string>;
    attrs: Record<string, string>;
    setAttribute(k: string, v: string): void;
    querySelector(sel: string): FakeNode | null;
    classList: { add(k: string): void; remove(k: string): void; contains(k: string): boolean };
    append(...nodes: FakeNode[]): void;
    appendChild(node: FakeNode): FakeNode;
  }
  const makeNode = (): FakeNode => {
    const n: FakeNode = {
      children: [],
      classes: new Set(),
      attrs: {},
      setAttribute(k, v) { n.attrs[k] = v; },
      querySelector(sel) { return n.children.find((c) => "." + c.className === sel) ?? null; },
      classList: {
        add: (k) => { n.classes.add(k); },
        remove: (k) => { n.classes.delete(k); },
        contains: (k) => n.classes.has(k),
      },
      append: (...nodes) => { n.children.push(...nodes); },
      appendChild: (node) => { n.children.push(node); return node; },
    };
    return n;
  };
  globals.window = { setTimeout };
  let bootEl: FakeNode | null;
  globals.document = {
    body: { appendChild(node: FakeNode) { if (node.id === "boot") bootEl = node; } },
    getElementById: (id: string) => id === "boot" ? bootEl : null,
    createElement: makeNode,
  };

  for (const language of ["en", "ja", "ko", "zh-TW", "zh"] as const) {
    Object.defineProperty(globalThis, "navigator", { value: { language }, configurable: true });
    for (const ready of [false, true]) {
      let reloads = 0;
      globals.location = { hostname: "app.still.fail", reload() { reloads++; } };
      bootEl = ready ? null : makeNode();
      const worker = { postMessage() {}, terminate() {} };
      const cores = new CoreWorker<typeof worker>();
      cores.start(() => worker);
      if (ready) cores.markReady(worker);
      assert.equal(cores.heard({ fatal: "core-words" }, worker), true, "the app must not restart the core");
      await cores.ready;
      assert.equal(cores.current, null);
      assert.equal(cores.start(() => worker), null, "a late app start cannot restart the worker");
      assert.equal(bootIsTerminal(), true);
      const overlay = bootEl as FakeNode | null;
      assert.ok(overlay, "bootFailed must recreate #boot after the first frame");
      assert.equal(overlay.hidden, false);
      assert.equal(overlay.querySelector(".said")?.textContent, bootText(language, "web-boot.boot.failed", { product: "still.fail" }));
      const button = overlay.querySelector(".again");
      assert.equal(button?.textContent, bootText(language, "web-boot.boot.reload"));
      assert.equal(reloads, 0);
      button?.onclick?.();
      assert.equal(reloads, 1);
    }
  }
});

test("bootFailed() survives stale first-frame groundOff rAF and 160ms fade removal timer", async (t) => {
  const { createHostBackendTracker } = await import("../web/src/app/host-backend.ts");
  const globals = globalThis as Record<string, unknown>;
  for (const name of ["document", "window", "location", "navigator", "requestAnimationFrame", "setTimeout", "clearTimeout"]) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else delete globals[name];
    });
  }
  interface RaceEl {
    id?: string;
    className?: string;
    textContent?: string;
    hidden: boolean;
    onclick?: () => void;
    children: RaceEl[];
    classes: Set<string>;
    setAttribute(): void;
    querySelector(sel: string): RaceEl | null;
    classList: { add(k: string): void; remove(k: string): void; contains(k: string): boolean };
    append(...nodes: RaceEl[]): void;
    remove(): void;
  }

  for (const phase of ["before-raf", "during-fade"] as const) {
    const { bootFailed, bootGoesWithFirstFrame } = await import(`../web/src/app/boot.ts?race=${phase}`) as typeof import("../web/src/app/boot.ts");
    let bootEl: RaceEl | null = null;
    let firstPresented: (() => void) | null = null;
    let queuedRaf: (() => void) | null = null;
    let queuedFadeTimer: (() => void) | null = null;
    let reloads = 0;
    let drawn = false;

    const makeEl = (): RaceEl => {
      const classes = new Set<string>();
      const node: RaceEl = {
        hidden: false,
        children: [],
        classes,
        setAttribute() {},
        querySelector(sel) { return node.children.find((c) => "." + c.className === sel) ?? null; },
        classList: {
          add: (k) => { classes.add(k); },
          remove: (k) => { classes.delete(k); },
          contains: (k) => classes.has(k),
        },
        append: (...nodes) => { node.children.push(...nodes); },
        remove: () => { if (bootEl === node) bootEl = null; },
      };
      return node;
    };

    bootEl = makeEl();
    globals.document = {
      body: { appendChild(n: RaceEl) { bootEl = n; return n; } },
      getElementById: (id: string) => (id === "boot" ? bootEl : null),
      createElement: makeEl,
      visibilityState: "visible",
      documentElement: { hasAttribute: () => false },
    };
    globals.window = { setTimeout: () => 0 };
    globals.location = { hostname: "app.still.fail", reload: () => { reloads++; } };
    Object.defineProperty(globalThis, "navigator", { value: { language: "en-US" }, configurable: true });
    globals.requestAnimationFrame = (fn: () => void) => { queuedRaf = fn; return 1; };
    globals.setTimeout = (fn: () => void, ms?: number) => {
      if (ms === 160) queuedFadeTimer = fn;
      return 1;
    };
    globals.clearTimeout = () => undefined;

    const tracker = createHostBackendTracker();
    bootGoesWithFirstFrame({ addOnFirstPresented: (fn) => { firstPresented = fn; }, present() {} }, () => { drawn = true; });
    const triggerFatal = () =>
      tracker.onFatalEvent(
        new CustomEvent("invar:fatal", { detail: { backend: "none", error: new Error("device-lost+webgl2-failed") } }),
        { firstFrameDrawn: drawn, reportFatal() {}, onBootFailed: bootFailed },
      );

    assert.ok(firstPresented !== null);
    (firstPresented as () => void)();
    assert.equal(drawn, true);

    if (phase === "before-raf") {
      triggerFatal();
      // Stale rAF scheduled before fatal fires afterward: must NOT remove #boot or clear terminalFailed
      (queuedRaf as (() => void) | null)?.();
      (queuedFadeTimer as (() => void) | null)?.();
    } else {
      // groundOff runs and starts 160ms fade timer; fatal fires during fade, then stale 160ms timer fires
      (queuedRaf as (() => void) | null)?.();
      assert.ok(queuedFadeTimer !== null);
      triggerFatal();
      (queuedFadeTimer as (() => void) | null)?.();
    }

    const active = bootEl as RaceEl | null;
    assert.ok(active !== null, `${phase}: #boot overlay must remain mounted`);
    assert.equal(active.hidden, false, `${phase}: #boot overlay must remain visible`);
    assert.equal(active.classList.contains("gone"), false, `${phase}: #boot must not remain faded out`);
    const reloadBtn = active.querySelector(".again");
    assert.ok(reloadBtn !== null, `${phase}: reload button must remain present`);
    reloadBtn.onclick?.();
    assert.equal(reloads, 1, `${phase}: clicking reload must trigger exactly one reload`);
  }
});

test("web/src/app/boot.ts upgrades slow-load notice and restores mark opacity on terminal bootFailed()", async () => {
  const { bootWaits, bootFailed, bootMarkOut, bootGoesWithFirstFrame } = await import("../web/src/app/boot.ts");
  const classes = new Set<string>();
  const mark = { style: {} as Record<string, string>, classList: { contains: (k: string) => classes.has(k), add: (k: string) => { classes.add(k); } } };
  let deadline: (() => void) | null = null;
  const kids: { className?: string; textContent?: string; type?: string; onclick?: () => void }[] = [];
  const bootEl = {
    querySelector: (k: string) => (k === ".mark" ? mark : kids.find((e) => "." + e.className === k) ?? null),
    classList: { add() {} },
    append: (...x: typeof kids) => { kids.push(...x); },
  };
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevCS = (globalThis as Record<string, unknown>).getComputedStyle;
  const prevLoc = (globalThis as Record<string, unknown>).location;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
  try {
    (globalThis as Record<string, unknown>).document = {
      getElementById: () => bootEl,
      createElement: () => ({}),
      documentElement: { hasAttribute: () => true },
    };
    (globalThis as Record<string, unknown>).window = { setTimeout: (f: () => void, ms: number) => {
      assert.equal(ms, 15_000);
      deadline = f;
      return 1;
    } };
    (globalThis as Record<string, unknown>).getComputedStyle = () => ({ opacity: "1" });
    (globalThis as Record<string, unknown>).location = { hostname: "app.still.fail" };
    Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });
    (globalThis as Record<string, unknown>).requestAnimationFrame = () => 1;

    bootWaits({ showProgress: false });
    const runDeadline = deadline as (() => void) | null;
    assert.ok(runDeadline !== null);
    runDeadline();
    assert.match(kids[0]!.textContent ?? "", /longer than usual/i);
    await bootMarkOut();
    assert.equal(mark.style.opacity, "0");
    bootFailed();
    assert.equal(mark.style.opacity, "1", "terminal bootFailed must restore faded mark");
    assert.match(kids[0]!.textContent ?? "", /did not finish loading/i, "terminal bootFailed must upgrade slow-load copy");
    assert.equal(kids.filter((x) => x.className === "again").length, 1, "existing reload button must be reused");

    // bootGoesWithFirstFrame invokes onPresented only on first successful present().
    let presented = 0;
    let shouldThrow = true;
    const fakeHost = { present() { if (shouldThrow) throw new Error("gpu lost"); return 7; } };
    bootGoesWithFirstFrame(fakeHost, () => { presented++; });
    assert.throws(() => fakeHost.present(), /gpu lost/);
    assert.equal(presented, 0, "throwing present() must not trigger onPresented");
    shouldThrow = false;
    assert.equal(fakeHost.present(), 7);
    assert.equal(presented, 1, "first successful present() must invoke onPresented synchronously");
    assert.equal(fakeHost.present(), 7);
    assert.equal(presented, 1, "subsequent present() must not re-invoke onPresented");
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevCS === undefined) delete (globalThis as Record<string, unknown>).getComputedStyle;
    else (globalThis as Record<string, unknown>).getComputedStyle = prevCS;
    if (prevLoc === undefined) delete (globalThis as Record<string, unknown>).location;
    else (globalThis as Record<string, unknown>).location = prevLoc;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    if (prevRaf === undefined) delete (globalThis as Record<string, unknown>).requestAnimationFrame;
    else (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
  }
});

test("only the app path hints all critical boot files and never waits for a link event", async (t) => {
  Object.assign(globalThis, { __APP_VERSION__: "abc" });
  t.after(() => { Reflect.deleteProperty(globalThis, "__APP_VERSION__"); });
  const { preloadApp, appFile } = await import("../web/src/app/boot.ts");
  assert.equal(appFile("app.js"), "/mbui/app.js?b=abc");
  const links: unknown[] = [];
  const doc = {
    createElement(tag: string) { return { tag }; },
    head: { appendChild(link: unknown) { links.push(link); } },
  };
  assert.equal(preloadApp(doc as unknown as Document), undefined);
  assert.deepEqual(links, [
    { tag: "link", rel: "preload", as: "fetch", crossOrigin: "anonymous", href: appFile("stillfail_web.wasm") },
    { tag: "link", rel: "preload", as: "fetch", crossOrigin: "anonymous", href: interLatin },
    { tag: "link", rel: "preload", as: "script", href: appFile("host.js") },
    { tag: "link", rel: "preload", as: "script", href: appFile("app.js") },
    { tag: "link", rel: "modulepreload", href: appFile("stillfail_web.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pion_wasm_rt_web.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pion_host_bridge.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pion_mbcore_bridge.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pion_gpu_webgl2.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pdf_provider.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("words.mjs") },
  ]);
  assert.match(interLatin, /inter-latin-wght-normal\.woff2$/);
  const page = startPage();
  await page.boot;
  assert.deepEqual(page.fonts, [interLatin], "one consumer, with exactly the anonymous fetch hint's URL");
  assert.equal(page.calls.includes("redraw"), false);
  doc.head.appendChild = () => { throw new Error("no resource hints"); };
  assert.doesNotThrow(() => preloadApp(doc as unknown as Document));
});

// Run the page from its first font request through the app script, with a separate promise for each wait.
function startPage(standalone = false, opts?: { slowFont?: boolean; subscribe?: boolean; terminal?: () => boolean; firstFrame?: () => boolean; pendingNavigate?: string }) {
  const start = CORE_TS.indexOf("const starting = fetchCarried(");
  const end = CORE_TS.indexOf("void navigator.serviceWorker?.register", start);
  const startWorker = CORE_TS.slice(CORE_TS.indexOf("function startWorker()"), CORE_TS.indexOf("interface MbHostFiles"));
  assert.ok(start > 0 && end > start && startWorker.length > 0);
  const font = Promise.withResolvers<void>(), fade = Promise.withResolvers<void>();
  const assets: Record<string, Uint8Array> = {};
  const posted: unknown[] = [];
  const sent: unknown[] = [];
  const fonts: string[] = [];
  class Worker {
    onerror?: (event: { message: string }) => void;
    postMessage(message: unknown) { posted.push(structuredClone(message)); }
    terminate() {}
  }
  const core = new CoreWorker<Worker>();
  const calls: string[] = [];
  const hooks: { __mbBeforeRun?: () => Promise<void>; __mbappBoot?: (p: Promise<unknown>) => void } = {};
  const reports: [string, string][] = [];
  const control: { send?: (json: string, bytes: null) => void; startWorker?: () => void; setFirstFrame?: (v: boolean) => void } = {};
  const script = `${startWorker}
    control.send = send;
    control.startWorker = startWorker;
    control.setFirstFrame = (v) => { firstFrameDrawn = v; };
    startWorker();
    (async () => { ${CORE_TS.slice(start, end)} })()`;
  let receiveCore: ((data: unknown) => void) | undefined;
  let workerReady: (() => void) | undefined;
  let onFirstPresented: (() => void) | undefined;
  const boot = vm.runInNewContext(stripTypeScriptTypes(script), {
    globalThis: hooks, preparing: undefined, assets, interLatin, appFile: (name: string) => name,
    fetchCarried: async (name: string, url: string) => {
      fonts.push(url);
      if (opts?.slowFont) await font.promise;
      assets[name] = Uint8Array.of(1);
      return true;
    },
    peripherals: { fromApp() {} }, driveHeld: {}, prepareCoreMessage: (m: unknown) => m,
    warm: { sent: (m: unknown) => sent.push(structuredClone(m)) },
    thrownText, isNoise, WEB_FATAL, reportClientError: (source: string, message: string) => reports.push([source, message]),
    host: () => ({ requestFrame: () => calls.push("redraw"), post() {} }),
    bootGoesWithFirstFrame: (_h: unknown, onP?: () => void) => { onFirstPresented = onP; },
    bootIsTerminal: () => opts?.terminal?.() ?? false,
    backendTracker: { seedFromHost() {} }, PREVIEW_ORIGIN: "", takeShare() {},
    flushCorePosts() {}, keepHistory, control, firstFrameDrawn: opts?.firstFrame?.() ?? false, navigator: {},
    pendingNavigate: opts?.pendingNavigate ?? null, handleStillfailNavigate: (to: string) => calls.push(`open ${to}`),
    setTimeout: () => 0,
    errors: { flush() {} }, errorPost() {}, bootFailed: () => calls.push("failed"),
    toApp: (data: unknown, worker: Worker) => core.heard(data, worker),
    takeWorker: ({ message, ready }: { message(data: unknown): void; ready(): void }) => {
      const worker = new Worker();
      worker.onerror = (event) => message({ fatal: event.message });
      receiveCore = message;
      workerReady = ready;
      return worker;
    },
    bootChannelDone: (channel: string) => calls.push(`${channel} done`),
    cores: core,
    referral: { reset() {}, want() { calls.push("claim"); } },
    bootMarkOut: () => { calls.push("fade"); return fade.promise; },
    bootWaits: ({ showProgress }: { showProgress: boolean }) => { assert.equal(showProgress, false); calls.push("wait"); },
    load(name: string) {
      calls.push(name);
      if (name !== "app.js" || standalone) return;
      const before = hooks.__mbBeforeRun!();
      assert.equal(hooks.__mbBeforeRun!(), before);
      hooks.__mbappBoot!(before.then(() => {
        calls.push("main");
        control.startWorker!();
        if (opts?.subscribe) control.send!('{"id":1,"subscribe":{"topic":"accounts"}}', null);
      }));
    },
  }) as Promise<void>;
  return { font, fonts, core, fade, calls, boot, hooks, reports, posted, sent,
    answer: (data: unknown) => receiveCore!(data),
    workerReady: () => workerReady!(),
    workerFatal: () => receiveCore!({ fatal: "core failed to start" }),
    firstFrame: () => { control.setFirstFrame?.(true); onFirstPresented?.(); },
  };
}

test("main overlaps worker startup and a slow Inter request, then redraws once on arrival", async () => {
  const settled = () => new Promise<void>(done => setImmediate(done));
  for (const standalone of [false, true]) {
    const page = startPage(standalone, { slowFont: true });
    await settled();
    const early = ["host.js", "app.js", ...(standalone ? [] : ["main"])];
    assert.deepEqual(page.calls, early);
    assert.deepEqual(page.fonts, [interLatin]);
    await page.boot;
    page.workerReady();
    await settled();
    assert.deepEqual(page.calls, [...early, "core done", "fade", "claim"]);
    page.fade.resolve();
    await settled();
    assert.deepEqual(page.calls, [...early, "core done", "fade", "claim", "wait"]);
    page.font.resolve();
    await settled();
    assert.deepEqual(page.calls.slice(-2), ["wait", "redraw"]);
    // (the boot's own hooks taken off again; what the host is told of the tab's history stays)
    assert.deepEqual(page.hooks, { __invarBootConfig: { history: false } });
    assert.deepEqual(page.reports, []);
  }
});

test("main starts while migrate waits, but accounts, warming and referral wait for its answer", async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const account = { sub: "lin", refresh: "r1" };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => JSON.stringify([account]), removeItem() {},
  } });
  for (const answer of [{ id: HANDOVER, ok: null }, { id: HANDOVER, error: {} }]) {
    const page = startPage(false, { subscribe: true });
    await new Promise<void>(done => setImmediate(done));
    assert.deepEqual(page.calls, ["host.js", "app.js", "main"]);
    page.workerReady();
    await new Promise<void>(done => setImmediate(done));
    const migrate = { id: HANDOVER, call: "migrate", params: { accounts: [account] } };
    assert.deepEqual(page.posted, [migrate]);
    assert.deepEqual(page.sent, []);
    assert.deepEqual(page.calls.slice(3), ["core done", "fade"]);
    page.answer(answer);
    await new Promise<void>(done => setImmediate(done));
    const accounts = { id: 1, subscribe: { topic: "accounts" } };
    assert.deepEqual(page.posted, [migrate, accounts]);
    assert.deepEqual(page.sent, [accounts]);
    assert.equal(page.calls.at(-1), "claim");
    await page.boot;
    assert.deepEqual(page.hooks, { __invarBootConfig: { history: false } });
    assert.deepEqual(page.reports, []);
  }
});

for (const failure of ["fatal", "ended"] as const) {
  test(`core startup ${failure} leaves main free to start another worker without prematurely firing ready callbacks`, async () => {
    const settled = () => new Promise<void>((done) => setImmediate(done));
    const page = startPage();
    const failedWorker = page.core.current!;
    if (failure === "fatal") page.workerFatal();
    else failedWorker.onerror!({ message: "worker could not load" });
    await page.core.ready;
    assert.equal(page.core.current, null);
    assert.equal(page.core.isReady, false);
    assert.deepEqual(page.calls, ["host.js", "app.js"]);
    page.fade.resolve();
    await page.boot;
    // Worker #1 failed -> main starts Worker #2, but claim/fade/wait must NOT fire yet!
    assert.deepEqual(page.calls, ["host.js", "app.js", "main"]);
    assert.ok(page.core.current);
    assert.notEqual(page.core.current, failedWorker);
    // Only when Worker #2 actually becomes ready do claim/fade/wait run
    page.workerReady();
    await settled();
    assert.deepEqual(page.calls, ["host.js", "app.js", "main", "core done", "fade", "claim", "wait"]);
    assert.deepEqual(page.hooks, { __invarBootConfig: { history: false } });
  });
}

test("firstReady late arrival skips bootMarkOut/bootWaits when terminal, and skips bootWaits when firstFrameDrawn is already true (background tab)", async () => {
  const settled = () => new Promise<void>((done) => setImmediate(done));
  // Case 1: terminal state (bootFailed or bootGuideShown) already active before firstReady settles
  let terminal = false;
  const p1 = startPage(false, { terminal: () => terminal });
  p1.fade.resolve();
  await p1.boot;
  terminal = true;
  p1.workerReady();
  await settled();
  assert.equal(p1.calls.includes("claim"), false, "terminal boot must not claim referral on late firstReady");
  assert.equal(p1.calls.includes("fade"), false, "terminal boot must not fade mark on late firstReady");
  assert.equal(p1.calls.includes("wait"), false, "terminal boot must not re-arm bootWaits on late firstReady");

  // Case 2: firstFrameDrawn already true (e.g. background tab where rAF is paused) before firstReady settles
  const p2 = startPage(false);
  p2.fade.resolve();
  await p2.boot;
  p2.firstFrame();
  p2.workerReady();
  await settled();
  assert.equal(p2.calls.includes("claim"), true);
  assert.equal(p2.calls.includes("fade"), true);
  assert.equal(p2.calls.includes("wait"), false, "must not re-arm 15s stall timer once firstFrameDrawn is already true");
});

test("a notice tapped before the first frame opens once, with that frame", async () => {
  const page = startPage(false, { pendingNavigate: "/o/w1/s1/c2" });
  await page.boot;
  const opened = () => page.calls.filter((call) => call.startsWith("open "));
  assert.deepEqual(opened(), []);
  page.firstFrame();
  page.firstFrame();
  assert.deepEqual(opened(), ["open /o/w1/s1/c2"]);
});

test("bootGoesWithFirstFrame keeps #boot and 15s stall recovery alive while worker ready gate is pending, then removes #boot once both settle", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const boot = new BootElement();
  const body = new BootElement();
  body.append(boot);
  const rafs: (() => void)[] = [];
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevNav = globalThis.navigator;
  const prevLoc = globalThis.location;
  const prevProg = (globalThis as Record<string, unknown>).__mbBootProgress;
  const prevDone = (globalThis as Record<string, unknown>).__mbBootChannelDone;
  Object.assign(globalThis, {
    document: {
      body,
      visibilityState: "visible",
      documentElement: { hasAttribute: () => true },
      getElementById: (id: string) => (id === "boot" && body.children.includes(boot) ? boot : null),
      createElement: () => new BootElement(),
    },
    window: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    requestAnimationFrame: (cb: () => void) => { rafs.push(cb); return rafs.length; },
    location: { hostname: "app.still.fail", reload() {} },
  });
  Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });

  const mod = await import("../web/src/app/boot.ts") as typeof import("../web/src/app/boot.ts");
  t.after(() => {
    mod.bootHide();
    Object.assign(globalThis, { document: prevDoc, window: prevWin, requestAnimationFrame: prevRaf, location: prevLoc });
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    if (prevProg === undefined) delete (globalThis as Record<string, unknown>).__mbBootProgress;
    else (globalThis as Record<string, unknown>).__mbBootProgress = prevProg;
    if (prevDone === undefined) delete (globalThis as Record<string, unknown>).__mbBootChannelDone;
    else (globalThis as Record<string, unknown>).__mbBootChannelDone = prevDone;
  });
  const core = new CoreWorker<{ postMessage(m: unknown): void; terminate(): void }>();
  const gate = { isReady: () => core.isReady, onReady: (cb: () => void) => core.onReady(cb) };
  const w1 = core.start(() => ({ postMessage() {}, terminate() {} }))!;
  let presented = 0;
  let notifyFirst: (() => void) | undefined;
  mod.bootWaits();
  mod.bootGoesWithFirstFrame({ addOnFirstPresented: (cb) => { notifyFirst = cb; }, present() {} }, () => { presented++; }, gate);

  // Case A: Worker A marks ready, then dies BEFORE firstFrame, and Worker B starts & hangs
  core.markReady(w1);
  assert.equal(core.isReady, true);
  core.ended(w1);
  assert.equal(core.isReady, false);
  const w2 = core.start(() => ({ postMessage() {}, terminate() {} }))!;
  notifyFirst!();
  assert.equal(presented, 1);
  assert.equal(rafs.length, 0, "must not remove #boot when worker #1 died after ready and worker #2 is pending");
  assert.equal(body.children.includes(boot), true, "#boot must remain mounted while worker #2 is pending");

  // Case B: Worker #2 marks ready (scheduling rAF), then dies BEFORE rAF runs, and Worker #3 starts & hangs
  core.markReady(w2);
  assert.equal(rafs.length, 1);
  core.ended(w2);
  const w3 = core.start(() => ({ postMessage() {}, terminate() {} }))!;
  rafs.shift()!();
  assert.equal(body.children.includes(boot), true, "groundOff must abort before clearWait if live worker died before rAF");

  // 15s stall timer must STILL be alive and fire .again while Worker #3 hangs
  t.mock.timers.tick(15_000);
  assert.ok(boot.querySelector(".again"), "15s stall reload button must appear when worker #3 hangs");

  // Once worker #3 actually becomes ready, rAF lifts #boot
  core.markReady(w3);
  assert.equal(rafs.length, 1);
  rafs.shift()!();
  assert.equal(body.children.includes(boot), false, "#boot must be removed once both first frame and live worker are ready");
});

test("groundOff re-arms 15s stall recovery if the live worker dies during the 160ms fade window", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const boot = new BootElement();
  const body = new BootElement();
  body.append(boot);
  const rafs: (() => void)[] = [];
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevNav = globalThis.navigator;
  const prevLoc = globalThis.location;
  const prevProg = (globalThis as Record<string, unknown>).__mbBootProgress;
  const prevDone = (globalThis as Record<string, unknown>).__mbBootChannelDone;
  Object.assign(globalThis, {
    document: {
      body,
      visibilityState: "visible",
      documentElement: { hasAttribute: () => false },
      getElementById: (id: string) => (id === "boot" && body.children.includes(boot) ? boot : null),
      createElement: () => new BootElement(),
    },
    window: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    requestAnimationFrame: (cb: () => void) => { rafs.push(cb); return rafs.length; },
    location: { hostname: "app.still.fail", reload() {} },
  });
  Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });

  const mod = await import("../web/src/app/boot.ts") as typeof import("../web/src/app/boot.ts");
  t.after(() => {
    mod.bootHide();
    Object.assign(globalThis, { document: prevDoc, window: prevWin, requestAnimationFrame: prevRaf, location: prevLoc });
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    if (prevProg === undefined) delete (globalThis as Record<string, unknown>).__mbBootProgress;
    else (globalThis as Record<string, unknown>).__mbBootProgress = prevProg;
    if (prevDone === undefined) delete (globalThis as Record<string, unknown>).__mbBootChannelDone;
    else (globalThis as Record<string, unknown>).__mbBootChannelDone = prevDone;
  });

  const core = new CoreWorker<{ postMessage(m: unknown): void; terminate(): void }>();
  const gate = { isReady: () => core.isReady, onReady: (cb: () => void) => core.onReady(cb) };
  const w1 = core.start(() => ({ postMessage() {}, terminate() {} }))!;
  let notifyFirst: (() => void) | undefined;
  mod.bootWaits();
  mod.bootGoesWithFirstFrame({ addOnFirstPresented: (cb) => { notifyFirst = cb; }, present() {} }, undefined, gate);

  // Worker #1 ready + first frame -> rAF starts 160ms fade
  core.markReady(w1);
  notifyFirst!();
  assert.equal(rafs.length, 1);
  rafs.shift()!();
  assert.equal(boot.classList.contains("gone"), true);

  // 50ms into the 160ms fade, Worker #1 dies and Worker #2 starts but hangs
  t.mock.timers.tick(50);
  core.ended(w1);
  const w2 = core.start(() => ({ postMessage() {}, terminate() {} }))!;

  // 160ms fade timer completes -> must keep #boot, remove .gone, and re-arm 15s stall recovery
  t.mock.timers.tick(160);
  assert.equal(body.children.includes(boot), true, "#boot must remain in DOM when worker died during fade");
  assert.equal(boot.classList.contains("gone"), false, ".gone class must be removed when fade aborts");

  // Advancing 15s must surface .again reload button
  t.mock.timers.tick(15_000);
  assert.ok(boot.querySelector(".again"), "15s stall reload button must appear after fade-abort re-arm");

  // Once Worker #2 becomes ready, rAF + 160ms fade cleanly removes #boot
  core.markReady(w2);
  assert.equal(rafs.length, 1);
  rafs.shift()!();
  t.mock.timers.tick(160);
  assert.equal(body.children.includes(boot), false, "#boot must be removed once Worker #2 is ready and fade finishes");
});

test("groundOff re-arms 15s stall recovery when first frame + bootMarkOut cleared waiting and worker dies before rAF", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const boot = new BootElement();
  const body = new BootElement();
  body.append(boot);
  const rafs: (() => void)[] = [];
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevNav = globalThis.navigator;
  const prevLoc = globalThis.location;
  const prevProg = (globalThis as Record<string, unknown>).__mbBootProgress;
  const prevDone = (globalThis as Record<string, unknown>).__mbBootChannelDone;
  Object.assign(globalThis, {
    document: {
      body,
      visibilityState: "visible",
      documentElement: { hasAttribute: () => false },
      getElementById: (id: string) => (id === "boot" && body.children.includes(boot) ? boot : null),
      createElement: () => new BootElement(),
    },
    window: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    requestAnimationFrame: (cb: () => void) => { rafs.push(cb); return rafs.length; },
    location: { hostname: "app.still.fail", reload() {} },
  });
  Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });

  const mod = await import("../web/src/app/boot.ts") as typeof import("../web/src/app/boot.ts");
  t.after(() => {
    mod.bootHide();
    Object.assign(globalThis, { document: prevDoc, window: prevWin, requestAnimationFrame: prevRaf, location: prevLoc });
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    if (prevProg === undefined) delete (globalThis as Record<string, unknown>).__mbBootProgress;
    else (globalThis as Record<string, unknown>).__mbBootProgress = prevProg;
    if (prevDone === undefined) delete (globalThis as Record<string, unknown>).__mbBootChannelDone;
    else (globalThis as Record<string, unknown>).__mbBootChannelDone = prevDone;
  });

  const core = new CoreWorker<{ postMessage(m: unknown): void; terminate(): void }>();
  const gate = { isReady: () => core.isReady, onReady: (cb: () => void) => core.onReady(cb) };
  const w1 = core.start(() => ({ postMessage() {}, terminate() {} }))!;
  let notifyFirst: (() => void) | undefined;
  mod.bootWaits();
  mod.bootGoesWithFirstFrame({ addOnFirstPresented: (cb) => { notifyFirst = cb; }, present() {} }, undefined, gate);

  // First frame arrives first, then Worker #1 becomes ready (scheduling rAF) and bootMarkOut() clears waiting
  notifyFirst!();
  assert.equal(rafs.length, 0);
  core.markReady(w1);
  assert.equal(rafs.length, 1);
  await mod.bootMarkOut();

  // Before rAF(groundOff) runs, Worker #1 dies and Worker #2 starts but hangs
  core.ended(w1);
  const w2 = core.start(() => ({ postMessage() {}, terminate() {} }))!;

  // rAF runs groundOff -> !readyGate.isReady() && waiting === 0 -> re-arms 15s stall recovery
  rafs.shift()!();
  assert.equal(body.children.includes(boot), true, "#boot must remain in DOM when worker died before rAF");
  assert.equal(boot.querySelector(".again"), null);
  t.mock.timers.tick(15_000);
  assert.ok(boot.querySelector(".again"), "15s stall reload button must appear after groundOff entry re-arm");

  // Once Worker #2 becomes ready, rAF + 160ms fade cleanly removes #boot
  core.markReady(w2);
  assert.equal(rafs.length, 1);
  rafs.shift()!();
  t.mock.timers.tick(160);
  assert.equal(body.children.includes(boot), false, "#boot must be removed once Worker #2 is ready and fade finishes");
});

test("bootGuidePending blocks trailing bootFailed() during cold-start import, restores #boot + 15s stall recovery after first frame, and allows force fallback", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const boot = new BootElement();
  const body = new BootElement();
  body.append(boot);
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLoc = globalThis.location;
  const prevNav = globalThis.navigator;
  const prevProg = (globalThis as Record<string, unknown>).__mbBootProgress;
  const prevDone = (globalThis as Record<string, unknown>).__mbBootChannelDone;
  Object.assign(globalThis, {
    document: {
      body,
      visibilityState: "visible",
      documentElement: { hasAttribute: () => true },
      getElementById: (id: string) => (id === "boot" ? (body.children.find((c) => c === boot || c.id === "boot") ?? null) : null),
      createElement: () => new BootElement(),
    },
    window: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    location: { hostname: "app.still.fail", reload() {} },
  });
  Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });

  const mod = await import("../web/src/app/boot.ts") as typeof import("../web/src/app/boot.ts");
  t.after(() => {
    mod.bootHide();
    Object.assign(globalThis, { document: prevDoc, window: prevWin, location: prevLoc });
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    if (prevProg === undefined) delete (globalThis as Record<string, unknown>).__mbBootProgress;
    else (globalThis as Record<string, unknown>).__mbBootProgress = prevProg;
    if (prevDone === undefined) delete (globalThis as Record<string, unknown>).__mbBootChannelDone;
    else (globalThis as Record<string, unknown>).__mbBootChannelDone = prevDone;
  });

  // Cold-start pending guide: blocks ordinary bootFailed() (2 microtasks later) while keeping 15s stall recovery alive
  mod.bootWaits();
  mod.bootGuidePending();
  assert.equal(mod.bootIsTerminal(), true);
  await Promise.resolve();
  await Promise.resolve();
  mod.bootFailed();
  assert.equal(boot.querySelector(".again"), null, "ordinary bootFailed() must not flash crash UI during bootGuidePending");
  t.mock.timers.tick(15_000);
  assert.ok(boot.querySelector(".again"), "15s stall recovery must remain alive if gpu-page import hangs");

  // Guide mounts -> bootGuideShown + bootGone
  mod.bootGuideShown();
  mod.bootGone();
  assert.equal(body.children.length, 0);
  mod.bootFailed();
  assert.equal(body.children.length, 0, "ordinary bootFailed() stays blocked after bootGuideShown");
  await mod.bootMarkOut();

  // Runtime post-first-frame fatal (when #boot was already removed from DOM): bootGuidePending restores #boot & 15s stall timer
  mod.bootWaits();
  mod.bootGone();
  assert.equal(body.children.length, 0);
  mod.bootGuidePending();
  assert.equal(body.children.length, 1, "bootGuidePending must restore #boot if already removed");
  assert.equal(mod.bootIsTerminal(), true);
  t.mock.timers.tick(15_000);
  assert.ok(body.children[0]!.querySelector(".again"), "restored #boot must offer 15s stall reload if gpu-page import hangs");

  // Explicit force fallback still works
  mod.bootGone();
  mod.bootFailed({ force: true });
  assert.equal(body.children.length, 1);
  assert.equal(mod.bootIsTerminal(), true);
});

test("core.ts defers non-critical carried assets with carryAssets getter/setter, keeps retryable listeners while in-flight, respects cooldown vs online retry, and unbinds once all loaded", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  assert.ok(CORE_TS.includes('detail?.backend === "none" || !hasWebgl2('), "invar:fatal must probe real WebGL2 when backend is omitted");
  assert.ok(CORE_TS.includes("stop();") && CORE_TS.includes("bootGuidePending();") && CORE_TS.includes(".catch(() => bootFailed({ force: true }))"), "invar:fatal must call stop(), bootGuidePending(), and catch sync showGpuGuide throws");
  assert.ok(!CORE_TS.includes("name in assets"), "must not use `name in assets` which is always true under carryAssets()");
  const appHtml = readFileSync(new URL("../web/app.html", import.meta.url), "utf8");
  assert.match(appHtml, /<textarea[^>]*id="ime"[^>]*aria-label=/, "#ime textarea must have an accessible label");
  const robots = readFileSync(new URL("../web/public/robots.txt", import.meta.url), "utf8");
  assert.match(robots, /^User-agent:\s*\*\nAllow:\s*\/\s*$/m, "web/public/robots.txt must allow crawling on prod");

  // Simulate real carryAssets() pre-defined getter/setter where `name in assets` is ALWAYS true even before bytes arrive
  const assets: Record<string, Uint8Array | undefined> = {};
  for (const name of ["jetbrains_mono.ttf", "math_glyphs.gz", "color_icons_cold.gz", "share_400.gz", "share_600.gz"]) {
    let held: Uint8Array | undefined;
    Object.defineProperty(assets, name, {
      configurable: true,
      enumerable: true,
      get: () => held,
      set: (v: Uint8Array | undefined) => { held = v; },
    });
  }
  assert.equal("math_glyphs.gz" in assets, true);

  const start = CORE_TS.indexOf("const DEFERRED_CARRIED =");
  const end = CORE_TS.indexOf("// app.html's mark while the app comes", start);
  assert.ok(start > 0 && end > start);
  const fetched: string[] = [];
  let mathPending = Promise.withResolvers<boolean>();
  let mathAttempt = 0;
  let redraws = 0;
  let idleCb: (() => void) | undefined;
  const listeners = new Map<string, Set<() => void>>();
  const globals: { requestIdleCallback?: (cb: () => void) => number } = {
    requestIdleCallback: (cb: () => void) => { idleCb = cb; return 1; },
  };
  const posted: Array<[string, string]> = [];
  const timeouts: Array<[string, number | undefined]> = [];
  const runDeferred = vm.runInNewContext(
    `${stripTypeScriptTypes(CORE_TS.slice(start, end))}\n({ scheduleDeferredCarried, loadDeferredCarriedNow })`,
    {
      Date,
      assets,
      globalThis: globals,
      host: () => ({
        requestFrame: () => { redraws++; },
        post: (ch: string, data: string) => { posted.push([ch, data]); },
      }),
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
      fetchCarried: async (name: string, _url?: string, timeoutMs?: number): Promise<boolean> => {
        fetched.push(name);
        timeouts.push([name, timeoutMs]);
        if (name === "math_glyphs.gz") {
          mathAttempt++;
          if (mathAttempt === 1) return mathPending.promise;
          assets[name] = Uint8Array.of(1);
          return true;
        }
        if (name === "share_400.gz" && posted.length === 0) {
          return false;
        }
        assets[name] = Uint8Array.of(1);
        return true;
      },
    },
  ) as { scheduleDeferredCarried(): void; loadDeferredCarriedNow(forceRetry?: boolean): void };

  assert.deepEqual(fetched, [], "zero deferred fetches before first frame");
  runDeferred.scheduleDeferredCarried();
  runDeferred.scheduleDeferredCarried();
  assert.deepEqual(fetched, [], "scheduling alone must not fetch synchronously");
  assert.equal(listeners.get("pointerdown")?.size, 1);
  assert.equal(listeners.get("keydown")?.size, 1);
  assert.equal(listeners.get("online")?.size, 1);
  assert.equal(typeof idleCb, "function");

  // First interaction triggers all 5; math_glyphs is still in flight, share_400 fails once and notifies asset:share_failed
  for (const fn of listeners.get("pointerdown")!) fn();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(fetched, ["jetbrains_mono.ttf", "math_glyphs.gz", "color_icons_cold.gz", "share_400.gz", "share_600.gz"]);
  assert.ok(timeouts.every(([, ms]) => ms === 15_000), "deferred carried assets must pass 15s timeout");
  assert.deepEqual(posted, [["asset:share_failed", ""]], "failed share font must post asset:share_failed to unlock export");
  assert.equal(redraws, 3);

  // Another click while math_glyphs is still in-flight must not exhaust the listener or double-fetch (share_400 is in cooldown)
  for (const fn of listeners.get("pointerdown")!) fn();
  assert.equal(listeners.get("pointerdown")?.size, 1, "listener must stay bound while assets are still incomplete");
  assert.equal(fetched.length, 5);

  // math_glyphs fails (returns false) — must NOT be marked loaded even though `"math_glyphs.gz" in assets` is true
  mathPending.resolve(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(listeners.get("pointerdown")?.size, 1);

  // Immediate click within 2000ms cooldown does not spam retry
  for (const fn of listeners.get("pointerdown")!) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(fetched.length, 5, "cooldown suppresses immediate pointerdown spam");

  // `online` event bypasses cooldown and retries ONLY the failed math_glyphs.gz and share_400.gz, then unbinds all listeners
  for (const fn of listeners.get("online")!) fn();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(fetched, ["jetbrains_mono.ttf", "math_glyphs.gz", "color_icons_cold.gz", "share_400.gz", "share_600.gz", "math_glyphs.gz", "share_400.gz"]);
  assert.equal(redraws, 5);
  assert.equal(listeners.get("pointerdown")?.size, 0, "pointerdown unbound once all deferred assets loaded");
  assert.equal(listeners.get("keydown")?.size, 0, "keydown unbound once all deferred assets loaded");
  assert.equal(listeners.get("online")?.size, 0, "online unbound once all deferred assets loaded");
});

test("invar:fatal calls stop() (cores + peripherals), sets bootGuidePending synchronously, and catches sync showGpuGuide throws", async () => {
  const start = CORE_TS.indexOf("function hearErrors(): void {");
  const end = CORE_TS.indexOf("/// What worker `from` says", start);
  const stopFnStart = CORE_TS.indexOf("function stop(): void {");
  const stopFnEnd = CORE_TS.indexOf("\n}\n", stopFnStart) + 3;
  assert.ok(start > 0 && end > start && stopFnStart > 0 && stopFnEnd > stopFnStart);
  const src = `${stripTypeScriptTypes(CORE_TS.slice(stopFnStart, stopFnEnd))}\n${stripTypeScriptTypes(CORE_TS.slice(start, end)).replace('import("./gpu-page.ts")', "importGpuPage()")}`;

  const runFatalCase = async (mode: "pending" | "sync-throw" | "ok") => {
    const events: string[] = [];
    const handlers = new Map<string, (ev: unknown) => void>();
    const gpuImport = Promise.withResolvers<{ showGpuGuide(): void }>();
    vm.runInNewContext(`${src}\nhearErrors();`, {
      errorsHeard: false,
      firstFrameDrawn: false,
      WEB_FATAL: "web_fatal",
      thrownText,
      isNoise,
      reportClientError: () => {},
      document: { createElement: () => ({}) },
      hasWebgl2: () => false,
      driveHeld: { clear: () => events.push("driveHeld.clear") },
      peripherals: { stop: () => events.push("peripherals.stop") },
      cores: { stop: () => events.push("cores.stop") },
      bootGuidePending: () => events.push("bootGuidePending"),
      bootGuideShown: () => events.push("bootGuideShown"),
      bootGone: () => events.push("bootGone"),
      bootFailed: (opts?: { force?: boolean }) => events.push(opts?.force ? "bootFailed:force" : "bootFailed"),
      retryBoot: <T>(fn: () => Promise<T>) => fn(),
      importGpuPage: () => gpuImport.promise,
      backendTracker: {
        onBackendEvent() {},
        onFatalEvent(_ev: unknown, hooks: { onBootFailed(): void }) { hooks.onBootFailed(); },
      },
      addEventListener: (name: string, fn: (ev: unknown) => void) => handlers.set(name, fn),
    });
    // Default WebGL2 fatal event has NO `backend` field in detail
    handlers.get("invar:fatal")!({ detail: { error: "webgl2 context null" } });
    await new Promise((r) => setImmediate(r));
    if (mode === "pending") {
      assert.deepEqual(events, ["driveHeld.clear", "peripherals.stop", "cores.stop", "bootGuidePending"]);
      return;
    }
    if (mode === "sync-throw") {
      gpuImport.resolve({ showGpuGuide() { throw new Error("dom unavailable"); } });
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(events, ["driveHeld.clear", "peripherals.stop", "cores.stop", "bootGuidePending", "bootFailed:force"]);
      return;
    }
    gpuImport.resolve({ showGpuGuide() { events.push("showGpuGuide"); } });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(events, ["driveHeld.clear", "peripherals.stop", "cores.stop", "bootGuidePending", "showGpuGuide", "bootGuideShown", "bootGone"]);
  };

  await runFatalCase("pending");
  await runFatalCase("sync-throw");
  await runFatalCase("ok");
});

test("fetchOptionalAsset aborts and returns null on explicit 15s timeout, leaves default untimed, and fetchCarried rejects non-gzip .gz payloads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const prevFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = prevFetch; });
  let slowResolve: ((res: Response) => void) | undefined;
  globalThis.fetch = ((url: unknown, init?: RequestInit) => new Promise((resolve, reject) => {
    if (String(url).includes("inter.woff2")) slowResolve = resolve;
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  })) as unknown as typeof fetch;

  const { fetchOptionalAsset } = await import("../web/src/app/boot.ts");
  const timed = fetchOptionalAsset("/mbui/assets/math_glyphs.gz", 15_000);
  const untimed = fetchOptionalAsset("/mbui/assets/inter.woff2");
  t.mock.timers.tick(15_000);
  assert.equal(await timed, null, "stalled deferred fetchOptionalAsset must abort and return null after 15s");
  slowResolve!(new Response(Uint8Array.of(0x77, 0x4f, 0x46, 0x32), { status: 200 }));
  assert.deepEqual(await untimed, Uint8Array.of(0x77, 0x4f, 0x46, 0x32), "default timeoutMs=0 must not abort slow inter.woff2");

  // Verify core.ts fetchCarried rejects non-gzip magic bytes for *.gz
  const fcStart = CORE_TS.indexOf("const fetchCarried =");
  const fcEnd = CORE_TS.indexOf("const starting =", fcStart);
  assert.ok(fcStart > 0 && fcEnd > fcStart);
  const assets: Record<string, Uint8Array> = {};
  const fetchCarried = vm.runInNewContext(
    `${stripTypeScriptTypes(CORE_TS.slice(fcStart, fcEnd))}\nfetchCarried`,
    {
      assets,
      appFile: (n: string) => `/mbui/${n}`,
      fetchOptionalAsset: async (url: string) => url.includes("bad") ? Uint8Array.of(0x3c, 0x21, 0x64) : Uint8Array.of(0x1f, 0x8b, 0x08),
    },
  ) as (name: string, url?: string, timeoutMs?: number) => Promise<boolean>;
  assert.equal(await fetchCarried("math_glyphs.gz", "/mbui/assets/bad.gz"), false, "non-gzip magic must return false");
  assert.equal("math_glyphs.gz" in assets, false);
  assert.equal(await fetchCarried("math_glyphs.gz", "/mbui/assets/good.gz"), true, "valid gzip magic must return true");
  assert.deepEqual(assets["math_glyphs.gz"], Uint8Array.of(0x1f, 0x8b, 0x08));
});

class BootElement extends EventTarget {
  id = "";
  className = "";
  hidden = false;
  style: Record<string, string> = {};
  textContent = "";
  children: BootElement[] = [];
  #parent: BootElement | null = null;
  #attrs = new Map<string, string>();
  attrWrites = 0;
  classList = {
    contains: (name: string) => this.className.split(" ").includes(name),
    add: (name: string) => { if (!this.classList.contains(name)) this.className += " " + name; },
    remove: (name: string) => { this.className = this.className.split(" ").filter((part) => part !== name).join(" "); },
  };
  setAttribute(key: string, value: string) { this.attrWrites++; this.#attrs.set(key, value); }
  getAttribute(key: string) { return this.#attrs.get(key); }
  removeAttribute(key: string) { this.#attrs.delete(key); }
  querySelector(selector: string): BootElement | null {
    const classes = selector.slice(1).split(".");
    for (const child of this.children) {
      if (classes.every((name) => child.classList.contains(name))) return child;
      const match = child.querySelector(selector);
      if (match) return match;
    }
    return null;
  }
  append(...nodes: BootElement[]) {
    for (const node of nodes) {
      node.#parent = this;
      this.children.push(node);
    }
  }
  appendChild(node: BootElement) {
    this.append(node);
    return node;
  }
  remove() {
    if (this.#parent) this.#parent.children = this.#parent.children.filter((child) => child !== this);
    this.#parent = null;
  }
}

async function bootOverlay(t: TestContext, sizes?: Record<string, number>) {
  const api = await import("../web/src/app/boot.ts");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const body = new BootElement(), root = new BootElement(), mark = new BootElement();
  const appHtml = readFileSync(new URL("../web/app.html", import.meta.url), "utf8");
  const ime = { hidden: /<textarea[^>]*id="ime"[^>]*\bhidden\b/.test(appHtml) };
  const frames: (() => void)[] = [];
  mark.className = "mark";
  body.append(root);
  root.append(mark);
  const setTimer = t.mock.fn(setTimeout);
  let active: ProgressChannel | undefined;
  class ProgressChannel {
    onmessage?: (event: { data: unknown }) => void;
    constructor(name: string) { assert.equal(name, "stillfail-boot-progress"); active = this; }
    close() { if (active === this) active = undefined; }
  }
  const globals = {
    document: {
      getElementById: (id: string) => id === "ime" ? ime : id === "boot" && body.children.includes(root) ? root : null,
      createElement: () => new BootElement(),
      documentElement: { hasAttribute: () => false },
      visibilityState: "visible",
    },
    window: { setTimeout: setTimer },
    requestAnimationFrame: (cb: () => void) => frames.push(cb),
    navigator: { language: "en" },
    location: { hostname: "app.still.fail" },
    getComputedStyle: () => ({ opacity: "1" }),
    BroadcastChannel: ProgressChannel,
    __APP_WASM_SIZES__: sizes,
    __APP_VERSION__: "current",
  };
  const previous = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    api.bootHide();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const progress = () => root.querySelector(".progress");
  const track = () => progress()?.querySelector(".progress-track") ?? null;
  const label = () => progress()?.querySelector(".progress-label")?.textContent;
  const value = () => track()?.getAttribute("aria-valuenow");
  const tick = (ms: number) => t.mock.timers.tick(ms);
  const broadcast = (data: unknown) => {
    assert.ok(active?.onmessage);
    active.onmessage({ data });
  };
  const hasBroadcast = () => active !== undefined;
  return { ...api, body, root, mark, ime, frames, progress, track, label, value, tick, broadcast, hasBroadcast, setTimer };
}

test("web boot keeps the invisible IME field out of focus on the handoff, reload and guide pages", async (t) => {
  const page = await bootOverlay(t);
  assert.equal(page.ime.hidden, true, "the field starts hidden before any script runs");
  page.bootHide();
  assert.equal(page.ime.hidden, true, "Tab should reach the handoff button");
  page.bootShow();
  assert.equal(page.ime.hidden, true, "continuing in the browser still has to load the app");
  page.bootWaits();
  page.bootGoesWithFirstFrame(undefined);
  assert.equal(page.ime.hidden, false, "hosts without a presentation callback can use the field");
  page.bootFailed();
  assert.equal(page.ime.hidden, true, "Tab should reach Reload");
  page.bootGone();
  assert.equal(page.ime.hidden, true, "Tab should reach the guide's controls");
});

test("web boot keeps the IME hidden across slow reloads until the first frame replaces the splash", async (t) => {
  const page = await bootOverlay(t);
  page.bootShow();
  page.bootWaits();
  page.tick(15_000);
  assert.ok(page.root.querySelector(".again"));
  assert.equal(page.ime.hidden, true, "Tab should reach Reload on a slow download");

  page.bootProgress(1, 100, "app");
  assert.equal(page.root.querySelector(".again"), null);
  assert.equal(page.ime.hidden, true, "progress alone does not make the app interactive");
  page.tick(15_000);
  assert.ok(page.root.querySelector(".again"));
  assert.equal(page.ime.hidden, true, "a second stall must still leave Reload first");

  const host = { present() {} };
  page.bootGoesWithFirstFrame(host);
  host.present();
  page.frames.shift()!();
  assert.equal(page.ime.hidden, true, "the splash is still fading");
  page.tick(160);
  assert.equal(document.getElementById("boot"), null);
  assert.equal(page.ime.hidden, false, "the app can accept text after the splash is gone");
});

const wasmSizes = { "stillfail_web.wasm": 600, "core.wasm": 400 };

test("boot shows an indeterminate bar at 1s and weights Brotli streams by uncompressed Wasm sizes", async (t) => {
  const page = await bootOverlay(t, wasmSizes);
  page.bootWaits();
  page.tick(999);
  assert.equal(page.progress(), null);
  page.tick(1);
  assert.ok(page.progress()?.querySelector(".progress-track.indeterminate"));
  assert.equal(page.track()?.getAttribute("aria-label"), "still.fail");
  assert.equal(page.progress()?.querySelector(".progress-label")?.getAttribute("aria-hidden"), "true");
  assert.equal(page.value(), undefined);
  assert.equal(page.label(), "");

  // The loaders omit Content-Length for Brotli responses and report decoded bytes.
  page.bootProgress(300, undefined, "app");
  page.bootProgress(120, undefined, "core");
  assert.equal(page.value(), "42");
  assert.equal(page.label(), "42%");
  assert.equal(page.track()?.querySelector(".progress-fill")?.style.transform, "scaleX(0.42)");
  assert.equal(page.track()?.classList.contains("indeterminate"), false);
  page.bootProgress(wasmSizes["stillfail_web.wasm"], undefined, "app");
  assert.equal(page.value(), "72");
  page.bootChannelDone("app");
  assert.equal(page.value(), "72");
  page.bootProgress(wasmSizes["core.wasm"], undefined, "core");
  assert.equal(page.value(), "99");
  page.bootChannelDone("core");
  assert.equal(page.value(), "100");
});

test("verified delta stays full through local replay, and an unverified delta can fall back to a full stream", async (t) => {
  const page = await bootOverlay(t, wasmSizes);
  page.bootWaits();
  page.tick(1000);
  const delta = { channel: "app", build: "current", loaded: 42, total: 42, delta: true };
  page.broadcast(delta);
  assert.equal(page.value(), "60");
  page.broadcast({ ...delta, build: "stale", deltaReady: true });
  page.bootProgress(60);
  assert.equal(page.value(), "6");

  page.broadcast({ ...delta, loaded: 600, total: 600, deltaReady: true });
  assert.equal(page.value(), "60");
  page.bootProgress(20);
  assert.equal(page.value(), "60");
  const writes = page.track()?.attrWrites;
  page.tick(14_000);
  page.bootProgress(50);
  assert.equal(page.value(), "60");
  assert.equal(page.track()?.attrWrites, writes);
  page.tick(1000);
  assert.equal(page.root.querySelector(".again"), null);
});

test("a stream retry resets its byte progress and gets a fresh 15s watchdog", async (t) => {
  const page = await bootOverlay(t, wasmSizes);
  page.bootWaits();
  page.tick(1000);
  page.bootProgress(240, undefined, "core");
  page.tick(14_999);
  page.bootProgress(40, undefined, "core");
  assert.equal(page.value(), "4");
  page.tick(14_999);
  assert.equal(page.root.querySelector(".again"), null);
  page.tick(1);
  assert.ok(page.root.querySelector(".again"));
  assert.equal(page.progress(), null);
  page.bootProgress(80, undefined, "core");
  assert.equal(page.root.querySelector(".again"), null);
  assert.equal(page.value(), "8");
});

test("a stream retry at the same byte count clears the slow notice and restarts the watchdog", async (t) => {
  const page = await bootOverlay(t, wasmSizes);
  page.bootWaits();
  page.bootProgress(40, undefined, "core");
  page.tick(15_000);
  assert.ok(page.root.querySelector(".again"));

  // A stalled download times out at 20s and retries after another second.
  page.tick(6000);
  page.bootProgress(40, undefined, "core");
  assert.equal(page.root.querySelector(".again"), null);
  assert.equal(page.value(), "4");
  page.tick(14_999);
  assert.equal(page.root.querySelector(".again"), null);
  page.tick(1);
  assert.ok(page.root.querySelector(".again"));
});

test("a duplicate delta broadcast does not postpone the slow notice", async (t) => {
  const page = await bootOverlay(t, wasmSizes);
  page.bootWaits();
  const delta = { channel: "app", build: "current", loaded: 20, total: 42, delta: true };
  page.broadcast(delta);
  page.tick(14_999);
  page.broadcast(delta);
  page.tick(1);
  assert.ok(page.root.querySelector(".again"));
});

test("a follower's core readiness revokes a slow notice and counts toward progress without a core download", async (t) => {
  const page = await bootOverlay(t, wasmSizes);
  page.bootWaits();
  page.tick(15_000);
  assert.ok(page.root.querySelector(".again"));
  page.bootChannelDone("core");
  assert.equal(page.root.querySelector(".again"), null);
  assert.equal(page.root.querySelector(".said"), null);
  assert.equal(page.root.classList.contains("stuck"), false);
  assert.equal(page.value(), "40");
  page.bootChannelDone("app");
  assert.equal(page.value(), "100");
  page.bootFailed();
  page.bootChannelDone("core");
  page.bootProgress(60);
  assert.ok(page.root.querySelector(".again"));
  assert.equal(page.progress(), null);
});

test("one ready channel never shows 100% even without Wasm size metadata", async (t) => {
  const page = await bootOverlay(t);
  page.bootWaits();
  page.tick(1000);
  page.bootChannelDone("app");
  assert.equal(page.value(), "99");
  page.bootChannelDone("core");
  assert.equal(page.value(), "100");
});

test("prepareMain resumes waiting during the first-frame fade after the worker stops", async (t) => {
  const page = await bootOverlay(t);
  page.bootWaits();
  const markOut = page.bootMarkOut();
  const host = { present() {} };
  let ready = true;
  page.bootGoesWithFirstFrame(host, undefined, { isReady: () => ready, onReady: () => () => {} });
  host.present();
  page.frames.shift()!();
  assert.equal(page.root.classList.contains("gone"), true);

  ready = false;
  page.mark.dispatchEvent(new Event("transitionend"));
  await markOut;
  page.bootWaits({ showProgress: false });
  page.tick(15_000);
  assert.equal(document.getElementById("boot"), page.root);
  assert.ok(page.root.querySelector(".again"));
  assert.equal(page.root.classList.contains("gone"), false);
});

test("bootMarkOut fades progress and the first-frame watchdog does not show it again", async (t) => {
  const page = await bootOverlay(t);
  page.bootWaits();
  page.tick(1000);
  const progress = page.progress();
  assert.ok(progress);
  const faded = page.bootMarkOut();
  assert.equal(progress.style.transition, "opacity 100ms ease-out");
  assert.equal(progress.style.opacity, "0");
  assert.equal(page.progress(), progress);
  page.mark.dispatchEvent(new Event("transitionend"));
  await faded;
  assert.equal(page.progress(), null);
  page.bootWaits({ showProgress: false });
  page.tick(1000);
  page.bootProgress(50, 100);
  assert.equal(page.progress(), null);
  page.tick(14_999);
  assert.equal(page.root.querySelector(".again"), null);
  page.tick(1);
  assert.ok(page.root.querySelector(".again"));
  assert.equal(page.progress(), null);
});

test("late boot messages do not arm the watchdog after the overlay is removed", async (t) => {
  const page = await bootOverlay(t, wasmSizes);
  page.bootWaits();
  page.bootGone();
  const timers = page.setTimer.mock.callCount();
  assert.ok(timers > 0);
  page.bootChannelDone("core");
  page.bootProgress(100, 600, "app");
  assert.equal(page.setTimer.mock.callCount(), timers);
});

test("bootGuidePending clears progress and stops trailing boot progress from delaying or clearing 15s stall recovery", async (t) => {
  const page = await bootOverlay(t, wasmSizes);

  // Case 1: cold-boot failure before 1s progress bar renders -> progressShowTimer must not inject .progress
  page.bootWaits();
  assert.equal(page.hasBroadcast(), true);
  page.bootGuidePending();
  assert.equal(page.hasBroadcast(), false, "bootGuidePending must close boot progress BroadcastChannel");
  page.tick(1000);
  assert.equal(page.progress(), null, "progressShowTimer must not render a download bar while a guide is pending");
  page.tick(14_000);
  assert.ok(page.root.querySelector(".again"), "15s stall recovery must fire on schedule during bootGuidePending");

  // Case 2: cold-boot failure after progress bar is visible -> removes .progress, ignores trailing progress/done
  page.bootWaits();
  page.tick(1000);
  page.bootProgress(150, 600, "app");
  assert.ok(page.progress());
  page.bootGuidePending();
  assert.equal(page.progress(), null, "bootGuidePending must remove existing download progress");
  assert.equal(page.hasBroadcast(), false);

  const timersAfterPending = page.setTimer.mock.callCount();
  page.tick(5000);
  page.bootProgress(300, 600, "core");
  page.bootChannelDone("core");
  assert.equal(page.setTimer.mock.callCount(), timersAfterPending, "trailing progress must not re-arm watchdog during bootGuidePending");
  assert.equal(page.progress(), null);

  page.tick(10_000);
  assert.ok(page.root.querySelector(".again"), "15s stall reload must not be postponed by trailing Wasm progress");

  // Trailing progress/done after stall reload appears must not clear .again
  page.bootProgress(450, 600, "core");
  page.bootChannelDone("app");
  assert.ok(page.root.querySelector(".again"), "trailing progress must not clear reload notice during bootGuidePending");
  assert.equal(page.progress(), null);
});

test("late boot progress does not arm watchdog while #boot is hidden or fading out, and bootGuidePending cancels active fade", async (t) => {
  const page = await bootOverlay(t, wasmSizes);

  // Case 1: #boot hidden on handoff page (still in DOM with hidden=true)
  page.bootWaits();
  page.bootHide();
  assert.equal(page.root.hidden, true);
  const timersHidden = page.setTimer.mock.callCount();
  page.bootProgress(100, 600, "app");
  page.bootChannelDone("core");
  assert.equal(page.setTimer.mock.callCount(), timersHidden, "hidden #boot must ignore progress and never arm stall watchdog");
  assert.equal(page.progress(), null);
  page.tick(15_000);
  assert.equal(page.root.querySelector(".again"), null);

  // Case 2: #boot in 160ms fade-out (groundOff)
  page.bootShow();
  page.bootWaits();
  const host = { present() {} };
  page.bootGoesWithFirstFrame(host);
  host.present();
  page.frames.shift()!();
  assert.equal(page.root.classList.contains("gone"), true);
  const timersFading = page.setTimer.mock.callCount();
  page.tick(50);
  page.bootProgress(300, 600, "app");
  page.bootChannelDone("core");
  assert.equal(page.setTimer.mock.callCount(), timersFading, "fading #boot must not re-arm 15s stall watchdog");
  assert.equal(page.progress(), null);
  page.tick(110);
  assert.equal(document.getElementById("boot"), null);

  // Case 3: bootGuidePending during 160ms fade cancels the fade removal and keeps #boot with 15s stall recovery
  page.body.append(page.root);
  page.root.classList.remove("gone");
  page.bootShow();
  page.bootWaits();
  const host2 = { present() {} };
  page.bootGoesWithFirstFrame(host2);
  host2.present();
  page.frames.shift()!();
  assert.equal(page.root.classList.contains("gone"), true);
  page.tick(50);
  page.bootGuidePending();
  assert.equal(page.root.classList.contains("gone"), false);
  page.tick(200);
  assert.equal(document.getElementById("boot"), page.root, "cancelled fade must not remove #boot");
  page.tick(14_800);
  assert.ok(page.root.querySelector(".again"), "15s stall recovery must fire after cancelling fade");
});

test("CoreWorker resolves on current-worker readiness, rejoin or stop and preserves pending readiness across suspend", async () => {
  const core = new CoreWorker<{ postMessage(data: unknown): void; terminate(): void }>();
  const make = () => ({ postMessage() {}, terminate() {} });
  const first = core.start(make)!;
  const ready = core.ready;
  let settled = false;
  void ready.then(() => { settled = true; });
  core.suspend();
  core.markReady(first);
  await Promise.resolve();
  assert.equal(settled, false);
  core.resume(() => {});
  assert.equal(core.ready, ready);
  assert.notEqual(core.current, first);
  core.markReady(first);
  await Promise.resolve();
  assert.equal(settled, false);
  core.markReady(core.current!);
  await ready;
  core.stop();

  const next = core.start(make)!;
  assert.notEqual(core.ready, ready);
  assert.equal(core.heard({ rejoin: true }, next), false);
  await core.ready;
  core.stop();

  core.start(make);
  const stopped = core.ready;
  core.stop();
  await stopped;
});

test("a current core package failure offers Reload once and does not restart the worker", async t => {
  const page = await bootOverlay(t);
  page.bootWaits();
  const core = new CoreWorker<{ postMessage(data: unknown): void; terminate(): void }>();
  const make = () => ({ postMessage() {}, terminate() {} });
  const worker = core.start(make)!;
  assert.equal(core.heard({ fatal: "core-wasm" }, make()), true);
  assert.equal(page.root.querySelector(".again"), null);
  assert.equal(core.heard({ fatal: "core-wasm" }, worker), true);
  await core.ready;
  assert.equal(core.current, null);
  assert.equal(core.start(make), null);
  assert.equal(page.root.querySelector(".again")?.textContent, "Reload");
  assert.doesNotMatch(page.root.querySelector(".said")!.textContent, /core-wasm|Error|digest/);
});

test("CoreWorker releases its readiness wait when a worker fails before ready", async () => {
  const core = new CoreWorker<{ postMessage(data: unknown): void; terminate(): void }>();
  const make = () => ({ postMessage() {}, terminate() {} });
  const first = core.start(make)!;
  assert.equal(core.heard({ fatal: "cannot open core storage" }, first), false);
  await core.ready;
  assert.equal(core.current, null);

  const next = core.start(make)!;
  core.ended(next);
  await core.ready;
  assert.equal(core.current, null);

  core.start(make);
  const resuming = core.ready;
  core.suspend();
  assert.throws(() => core.resume(() => { throw new Error("cannot resume the worker"); }), /cannot resume the worker/);
  await resuming;
  assert.equal(core.current, null);
});

test("boot-fetch retryBoot retries transient TypeError/503, never retries 404, and recovers from stream stalls", async (t) => {
  const { BootHttpError, fetchWithProgress, retryBoot } = await import("../web/src/app/boot-fetch.ts");
  let attempts = 0;
  const ok = await retryBoot(async (attempt) => {
    attempts++;
    if (attempt === 0) throw new TypeError("network drop");
    if (attempt === 1) throw new BootHttpError("/mbui/core.wasm", 503);
    return "recovered";
  }, { delays: [0, 0, 0, 0], sleep: async () => undefined, waitForOnline: async () => undefined });
  assert.equal(ok, "recovered");
  assert.equal(attempts, 3);

  let fourOhFourAttempts = 0;
  await assert.rejects(
    retryBoot(async () => {
      fourOhFourAttempts++;
      throw new BootHttpError("/mbui/missing.wasm", 404);
    }, { delays: [0, 0, 0, 0], sleep: async () => undefined, waitForOnline: async () => undefined }),
    /404/,
  );
  assert.equal(fourOhFourAttempts, 1, "HTTP 404 must never be retried");

  // Stream stall triggers abort and retry succeeds, reporting progress without r.clone()
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fetchCalls = 0;
  const progress: [number, number | undefined][] = [];
  const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
    fetchCalls++;
    const signal = init?.signal;
    if (fetchCalls === 1) {
      const stalled = new ReadableStream<Uint8Array>({
        start(ctrl) {
          signal?.addEventListener("abort", () => ctrl.error(signal.reason ?? new Error("aborted")));
        },
      });
      const r = new Response(stalled, { status: 200, headers: { "content-length": "4" } });
      r.clone = () => { throw new Error("clone must not be called"); };
      return r;
    }
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(Uint8Array.of(1, 2));
        ctrl.enqueue(Uint8Array.of(3, 4));
        ctrl.close();
      },
    });
    const r = new Response(body, { status: 200, headers: { "content-length": "4" } });
    r.clone = () => { throw new Error("clone must not be called"); };
    return r;
  };
  const run = retryBoot(async () => {
    const r = await fetchWithProgress("/mbui/core.wasm?b=1", {
      fetch: fakeFetch,
      stallMs: 500,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });
    return new Uint8Array(await r.arrayBuffer());
  }, { delays: [0, 0, 0, 0], sleep: async () => undefined, waitForOnline: async () => undefined });

  // Advance virtual clock to trigger the 500ms stall abort on attempt 0
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(500);
  const bytes = await run;
  assert.equal(fetchCalls, 2);
  assert.deepEqual([...bytes], [1, 2, 3, 4]);
  assert.deepEqual(progress, [[2, 4], [4, 4]]);
});

test("pion/app/web/app.js retries transient import() once with &r=1 and never re-imports when bootStillfail throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-retry-"));
  const prevBoot = (globalThis as Record<string, unknown>).__mbappBoot;
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevSetTimeout = globalThis.setTimeout;
  const prevSeen = (globalThis as Record<string, unknown>).__retrySeenUrls;
  const prevBootCalls = (globalThis as Record<string, unknown>).__retryBootCalls;
  try {
    writeFileSync(
      join(dir, "stillfail_web.mjs"),
      `globalThis.__retrySeenUrls.push(import.meta.url);
      if (!new URL(import.meta.url).searchParams.get("r")) {
        throw new TypeError("transient import network drop");
      }
      export async function bootStillfail(opts) {
        globalThis.__retryBootCalls++;
        globalThis.__retryCapturedWasmUrl = opts.wasmUrl.href;
        return "ok";
      }\n`,
    );
    // Launch app.js with a retry param `&r=2` to ensure app.js strips `r` before computing stillfail_web.mjs & wasmUrl
    const scriptUrl = pathToFileURL(join(dir, "app.js")).href + "?b=v1&r=2";
    let received: Promise<unknown> | null = null;
    (globalThis as Record<string, unknown>).__retrySeenUrls = [];
    (globalThis as Record<string, unknown>).__retryBootCalls = 0;
    (globalThis as Record<string, unknown>).__mbappBoot = (p: Promise<unknown>) => { received = p; };
    (globalThis as Record<string, unknown>).document = { currentScript: { src: scriptUrl } };
    globalThis.setTimeout = ((fn: () => void) => { setImmediate(fn); return 1; }) as unknown as typeof setTimeout;

    vm.runInThisContext(APP_JS, {
      filename: "pion/app/web/app.js",
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    assert.ok(received !== null);
    assert.equal(await received!, "ok");
    const seen = (globalThis as Record<string, unknown>).__retrySeenUrls as string[];
    assert.equal(seen.length, 2);
    assert.ok(seen[0]!.endsWith("/stillfail_web.mjs?b=v1"), `first import must strip r: ${seen[0]}`);
    assert.ok(seen[1]!.endsWith("/stillfail_web.mjs?b=v1&r=1"));
    assert.equal((globalThis as Record<string, unknown>).__retryBootCalls, 1);
    const wasmHref = (globalThis as Record<string, unknown>).__retryCapturedWasmUrl as string;
    assert.ok(wasmHref.endsWith("/stillfail_web.wasm?b=v1"), `wasmUrl must strip r: ${wasmHref}`);
    delete (globalThis as Record<string, unknown>).__retryCapturedWasmUrl;

    // When bootStillfail throws, import() must not be retried
    const dir2 = mkdtempSync(join(tmpdir(), "sf-web-boot-noretry-"));
    try {
      writeFileSync(
        join(dir2, "stillfail_web.mjs"),
        `globalThis.__retrySeenUrls.push(import.meta.url);
        export async function bootStillfail() { throw new Error("wasm trap in main"); }\n`,
      );
      (globalThis as Record<string, unknown>).__retrySeenUrls = [];
      let failReceived: Promise<unknown> | null = null;
      (globalThis as Record<string, unknown>).__mbappBoot = (p: Promise<unknown>) => { failReceived = p; };
      (globalThis as Record<string, unknown>).document = { currentScript: { src: pathToFileURL(join(dir2, "app.js")).href + "?b=v2" } };
      vm.runInThisContext(APP_JS, {
        filename: "pion/app/web/app.js",
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      await assert.rejects(failReceived!, /wasm trap in main/);
      const seen2 = (globalThis as Record<string, unknown>).__retrySeenUrls as string[];
      assert.equal(seen2.length, 1, "bootStillfail failure must never re-import");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    if (prevBoot === undefined) delete (globalThis as Record<string, unknown>).__mbappBoot;
    else (globalThis as Record<string, unknown>).__mbappBoot = prevBoot;
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevSeen === undefined) delete (globalThis as Record<string, unknown>).__retrySeenUrls;
    else (globalThis as Record<string, unknown>).__retrySeenUrls = prevSeen;
    if (prevBootCalls === undefined) delete (globalThis as Record<string, unknown>).__retryBootCalls;
    else (globalThis as Record<string, unknown>).__retryBootCalls = prevBootCalls;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pion/app/web/stillfail_web.mjs never calls r.clone(), retries transient fetch drop, streams compile and reports progress", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-stillfail-web-mjs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "stillfail_web.mjs"), readFileSync(new URL("../pion/app/web/stillfail_web.mjs", import.meta.url), "utf8"));
  writeFileSync(join(dir, "pion_wasm_rt_web.mjs"), `export function createPionRuntime() { return { imports: { pion_rt: {} }, bindExports() {} }; }\n`);
  writeFileSync(join(dir, "pion_host_bridge.mjs"), `export function attachHostBridge() { return { enter(fn) { fn(); }, dead() { return null; } }; }\n`);
  writeFileSync(join(dir, "pion_mbcore_bridge.mjs"), `export function attachMbcoreBridge() {} export function carryAssets() {}\n`);
  writeFileSync(join(dir, "words.mjs"), readFileSync(new URL("../pion/app/web/words.mjs", import.meta.url), "utf8"));
  writeFileSync(join(dir, "pdf_provider.mjs"), `export function createPdfProvider() { return {}; }\n`);
  writeFileSync(join(dir, "pion_gpu_webgl2.mjs"), `export function attachGpuBridge() { return { dispose() {} }; }\n`);
  const mod = await import(pathToFileURL(join(dir, "stillfail_web.mjs")).href) as {
    bootStillfail: (opts: Record<string, unknown>) => Promise<{ instance: WebAssembly.Instance }>;
  };

  // Minimal valid Wasm module exporting `main: () -> ()`
  const minimalWasm = Uint8Array.of(
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x08, 0x01, 0x04, 0x6d, 0x61, 0x69, 0x6e, 0x00, 0x00,
    0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
  );
  const progress: [number, number | undefined][] = [];
  const fetchedUrls: string[] = [];
  const prevProgress = (globalThis as Record<string, unknown>).__mbBootProgress;
  (globalThis as Record<string, unknown>).__mbBootProgress = (loaded: number, total?: number) => {
    progress.push([loaded, total]);
  };
  t.after(() => {
    if (prevProgress === undefined) delete (globalThis as Record<string, unknown>).__mbBootProgress;
    else (globalThis as Record<string, unknown>).__mbBootProgress = prevProgress;
  });

  const fakeFetch = async (url: string) => {
    fetchedUrls.push(url);
    if (fetchedUrls.length === 1) throw new TypeError("beam handoff drop");
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(minimalWasm.subarray(0, 16));
        ctrl.enqueue(minimalWasm.subarray(16));
        ctrl.close();
      },
    });
    const res = new Response(stream, {
      status: 200,
      headers: { "content-type": "application/wasm", "content-length": String(minimalWasm.byteLength) },
    });
    res.clone = () => { throw new Error("r.clone() must not be called"); };
    return res;
  };

  const result = await mod.bootStillfail({
    wasmUrl: "https://app.example/mbui/stillfail_web.wasm?b=v1",
    wordsText: "",
    fetchImpl: fakeFetch,
    retryDelays: [0, 0, 0, 0],
    stallMs: 5000,
  });
  assert.ok(result.instance);
  assert.deepEqual(fetchedUrls, [
    "https://app.example/mbui/stillfail_web.wasm?b=v1",
    "https://app.example/mbui/stillfail_web.wasm?b=v1&r=1",
  ]);
  assert.deepEqual(progress, [
    [16, minimalWasm.byteLength],
    [minimalWasm.byteLength, minimalWasm.byteLength],
  ]);

  // Compressed responses omit content-length as total (decompressed bytes would exceed compressed length)
  const compressedProgress: [number, number | undefined][] = [];
  (globalThis as Record<string, unknown>).__mbBootProgress = (loaded: number, total?: number) => {
    compressedProgress.push([loaded, total]);
  };
  await mod.bootStillfail({
    wasmUrl: "https://app.example/mbui/stillfail_web.wasm?b=v2",
    wordsText: "",
    fetchImpl: async () => new Response(minimalWasm, {
      status: 200,
      headers: { "content-type": "application/wasm", "content-encoding": "br", "content-length": "10" },
    }),
    retryDelays: [0, 0, 0, 0],
    stallMs: 5000,
  });
  assert.deepEqual(compressedProgress, [[minimalWasm.byteLength, undefined]]);

  // Deterministic WebAssembly.LinkError must never be retried
  // The mock rejects before it consumes the stream. A pending pull can still arm the stall timer.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let linkFetches = 0;
  const origInstantiateStreaming = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = (async () => {
    throw new WebAssembly.LinkError("missing import");
  }) as typeof WebAssembly.instantiateStreaming;
  t.after(() => { WebAssembly.instantiateStreaming = origInstantiateStreaming; });
  await assert.rejects(
    mod.bootStillfail({
      wasmUrl: "https://app.example/mbui/stillfail_web.wasm?b=v3",
      wordsText: "",
      fetchImpl: async () => {
        linkFetches++;
        return new Response(minimalWasm, { status: 200, headers: { "content-type": "application/wasm" } });
      },
      retryDelays: [0, 0, 0, 0],
      stallMs: 5000,
    }),
    WebAssembly.LinkError,
  );
  t.mock.timers.tick(5000);
  assert.equal(linkFetches, 1, "LinkError must not retry fetching Wasm");
});

test("pion-worker loadPionCoreArtifacts retries core.wasm fetch drop and rtUrl import failure", async () => {
  const { loadPionCoreArtifacts } = await import("../web/src/core/pion-worker.ts");
  const minimalWasm = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
  const wasmUrls: string[] = [];
  const rtUrls: string[] = [];
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    wasmUrls.push(url);
    if (wasmUrls.length === 1) throw new TypeError("core wasm network drop");
    return new Response(minimalWasm, { status: 200, headers: { "content-type": "application/wasm" } });
  };
  const fakeImport = async (url: string) => {
    rtUrls.push(url);
    if (rtUrls.length === 1) throw new TypeError("rt module fetch drop");
    return { createPionRuntime: (() => ({})) as never };
  };
  const progress: [number, number | undefined][] = [];
  const [mod, rtMod] = await loadPionCoreArtifacts(
    { wasmUrl: "https://app.example/mbui/core.wasm?b=v1", rtUrl: "https://app.example/mbui/pion_wasm_rt.mjs?b=v1" },
    {
      fetch: fakeFetch,
      importModule: fakeImport,
      onProgress: (loaded, total) => progress.push([loaded, total]),
      retry: { delays: [0, 0, 0, 0], sleep: async () => undefined, waitForOnline: async () => undefined },
    },
  );
  assert.ok(mod instanceof WebAssembly.Module);
  assert.equal(typeof rtMod.createPionRuntime, "function");
  assert.deepEqual(wasmUrls, [
    "https://app.example/mbui/core.wasm?b=v1",
    "https://app.example/mbui/core.wasm?b=v1&r=1",
  ]);
  assert.deepEqual(rtUrls, [
    "https://app.example/mbui/pion_wasm_rt.mjs?b=v1",
    "https://app.example/mbui/pion_wasm_rt.mjs?b=v1&r=1",
  ]);
  assert.equal(progress.length, 1);
  assert.equal(progress[0]![0], minimalWasm.byteLength);
});

test("createRetryableLoader shares concurrent loads, clears cache on terminal failure, and recovers on next call", async () => {
  const { createRetryableLoader } = await import("../web/src/app/boot-fetch.ts");
  let phase = 0;
  let calls = 0;
  const loader = createRetryableLoader(async () => {
    calls++;
    if (phase === 0) throw new TypeError("offline");
    return "iroh-ready";
  }, { delays: [0, 0], sleep: async () => undefined, waitForOnline: async () => undefined });

  // Concurrent callers share one failing load (2 attempts total, not 4)
  const [r1, r2] = await Promise.allSettled([loader(), loader()]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.equal(calls, 2);

  // Cache cleared on terminal failure: next call starts fresh and succeeds
  phase = 1;
  const [ok1, ok2] = await Promise.all([loader(), loader()]);
  assert.equal(ok1, "iroh-ready");
  assert.equal(ok2, "iroh-ready");
  assert.equal(calls, 3);
  // Subsequent call reuses cached resolved promise
  assert.equal(await loader(), "iroh-ready");
  assert.equal(calls, 3);
});

test("WASM SHA-256 hashes flow from appFile/preloadApp into app.js wasmUrl and core.ts warmUrls", async (t) => {
  const appHash = "a".repeat(64);
  const coreHash = "b".repeat(64);
  const globals = globalThis as Record<string, unknown>;
  const prevVer = globals.__APP_VERSION__;
  const prevHashes = globals.__APP_WASM_HASHES__;
  const prevWasmHash = globals.__mbWasmHash;
  t.after(() => {
    if (prevVer === undefined) delete globals.__APP_VERSION__;
    else globals.__APP_VERSION__ = prevVer;
    if (prevHashes === undefined) delete globals.__APP_WASM_HASHES__;
    else globals.__APP_WASM_HASHES__ = prevHashes;
    if (prevWasmHash === undefined) delete globals.__mbWasmHash;
    else globals.__mbWasmHash = prevWasmHash;
  });
  globals.__APP_VERSION__ = "ver42";
  globals.__APP_WASM_HASHES__ = { "stillfail_web.wasm": appHash, "core.wasm": coreHash };

  const { appFile, appWasmHash, preloadApp } = await import("../web/src/app/boot.ts");
  assert.equal(appWasmHash("stillfail_web.wasm"), appHash);
  assert.equal(appWasmHash("core.wasm"), coreHash);
  assert.equal(appWasmHash("app.js"), null);
  assert.equal(appFile("stillfail_web.wasm"), `/mbui/stillfail_web.wasm?b=ver42&h=${appHash}`);
  assert.equal(appFile("core.wasm"), `/mbui/core.wasm?b=ver42&h=${coreHash}`);
  assert.equal(appFile("app.js"), "/mbui/app.js?b=ver42");

  const links: { href?: string }[] = [];
  const doc = {
    createElement(tag: string) { return { tag }; },
    head: { appendChild(link: { href?: string }) { links.push(link); } },
  };
  preloadApp(doc as unknown as Document);
  assert.equal(globals.__mbWasmHash, appHash);
  assert.equal(links[0]?.href, `/mbui/stillfail_web.wasm?b=ver42&h=${appHash}`);

  // app.js reads __mbWasmHash and appends `&h=` to wasmUrl alone (matching preload), leaving mjs/pdf_worker untouched
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-hash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "stillfail_web.mjs"),
    `export async function bootStillfail(opts) { globalThis.__capturedHashOpts = opts; return "ok"; }\n`,
  );
  const prevBoot = globals.__mbappBoot;
  const prevDoc = globals.document;
  const prevCaptured = globals.__capturedHashOpts;
  t.after(() => {
    if (prevBoot === undefined) delete globals.__mbappBoot;
    else globals.__mbappBoot = prevBoot;
    if (prevDoc === undefined) delete globals.document;
    else globals.document = prevDoc;
    if (prevCaptured === undefined) delete globals.__capturedHashOpts;
    else globals.__capturedHashOpts = prevCaptured;
  });
  let received: Promise<unknown> | null = null;
  globals.__mbappBoot = (p: Promise<unknown>) => { received = p; };
  globals.document = { currentScript: { src: pathToFileURL(join(dir, "app.js")).href + "?b=ver42&r=1" } };
  vm.runInThisContext(APP_JS, {
    filename: "pion/app/web/app.js",
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  assert.equal(await received!, "ok");
  const opts = globals.__capturedHashOpts as { wasmUrl: URL; pdfWorkerUrl: URL };
  assert.ok(opts.wasmUrl.href.endsWith(`/stillfail_web.wasm?b=ver42&h=${appHash}`), opts.wasmUrl.href);
  assert.ok(opts.pdfWorkerUrl.href.endsWith("/pdf_worker.mjs?b=ver42"), opts.pdfWorkerUrl.href);

  // core.ts posts warmUrls alongside stillfailBuild to seed first-visit Cache Storage
  assert.match(CORE_TS, /warmUrls:\s*\[appFile\(bootApp\(\)\),\s*appFile\(bootCore\(\)\)\]/);

  // First-visit SW registration when controller and reg.active are initially null waits for serviceWorker.ready
  const swStart = CORE_TS.indexOf("void navigator.serviceWorker?.register");
  const swEnd = CORE_TS.indexOf("/// The host's say of pushes", swStart);
  assert.ok(swStart > 0 && swEnd > swStart);
  const posted: unknown[] = [];
  const ready = Promise.withResolvers<{ active: { postMessage: (m: unknown) => void } }>();
  vm.runInNewContext(stripTypeScriptTypes(CORE_TS.slice(swStart, swEnd)), {
    appVersion: () => "ver42",
    bootApp: () => "stillfail_web.wasm",
    bootCore: () => "core.wasm",
    appFile: (n: string) => `/mbui/${n}?b=ver42`,
    navigator: {
      serviceWorker: {
        controller: null,
        register: async () => ({ active: null }),
        ready: ready.promise,
      },
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(posted.length, 0, "must wait for serviceWorker.ready when controller and reg.active are null");
  ready.resolve({ active: { postMessage: (m: unknown) => { posted.push(m); } } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{
    stillfailBuild: "ver42",
    warmUrls: ["/mbui/stillfail_web.wasm?b=ver42", "/mbui/core.wasm?b=ver42"],
  }]);
});

test("fetchWithProgress extends header stall timer on stillfail-boot-progress broadcasts and aborts when stalled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fetchWithProgress } = await import("../web/src/app/boot-fetch.ts");
  const prevBc = (globalThis as Record<string, unknown>).BroadcastChannel;
  const listeners = new Set<(event: { data: unknown }) => void>();
  class FakeBroadcastChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(_name: string) {
      listeners.add((e) => this.onmessage?.(e));
    }
    postMessage(data: unknown) {
      for (const fn of listeners) fn({ data });
    }
    close() {
      this.onmessage = null;
    }
  }
  (globalThis as Record<string, unknown>).BroadcastChannel = FakeBroadcastChannel;
  t.after(() => {
    if (prevBc === undefined) delete (globalThis as Record<string, unknown>).BroadcastChannel;
    else (globalThis as Record<string, unknown>).BroadcastChannel = prevBc;
  });

  // Keep headers pending for 35s (> 20s stallMs) while SW broadcasts matching URL delta progress every 10s
  const appUrl = "https://local.invalid/mbui/stillfail_web.wasm?b=v2";
  const coreUrl = "https://local.invalid/mbui/core.wasm?b=v2";
  let resolveFetch!: (res: Response) => void;
  let aborted = false;
  const run = fetchWithProgress("/mbui/stillfail_web.wasm?b=v2", {
    stallMs: 20_000,
    fetch: (_url, init) => new Promise<Response>((resolve, reject) => {
      resolveFetch = resolve;
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    }),
  });
  const sender = new FakeBroadcastChannel("stillfail-boot-progress");
  t.mock.timers.tick(10_000);
  sender.postMessage({ channel: "app", url: appUrl, build: "v2", loaded: 500_000, total: 1_800_000 });
  t.mock.timers.tick(10_000);
  sender.postMessage({ channel: "app", url: appUrl, build: "v2", loaded: 1_000_000, total: 1_800_000 });
  t.mock.timers.tick(10_000);
  sender.postMessage({ channel: "app", url: appUrl, build: "v2", loaded: 1_500_000, total: 1_800_000 });
  t.mock.timers.tick(5_000);
  assert.equal(aborted, false, "active matching-URL delta progress broadcasts must prevent 20s header timeout");
  resolveFetch(new Response(Uint8Array.of(1, 2, 3), { status: 200 }));
  const ok = await run;
  assert.equal(ok.status, 200);

  // Unrelated URL broadcasts (stillfail_web.wasm) must NOT extend a stalled core.wasm header timeout
  let coreAborted = false;
  const coreStalled = fetchWithProgress("/mbui/core.wasm?b=v2", {
    stallMs: 20_000,
    fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        coreAborted = true;
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    }),
  });
  t.mock.timers.tick(10_000);
  sender.postMessage({ channel: "app", url: appUrl, build: "v2", loaded: 2_000_000, total: 3_000_000 });
  t.mock.timers.tick(10_000);
  await assert.rejects(coreStalled, /stalled after 20000ms/);
  assert.equal(coreAborted, true, "unrelated URL broadcast must not keep core.wasm alive");

  // Retry URL (&r=1) never subscribes to SW delta progress broadcasts even for the same URL
  let retryAborted = false;
  const retryStalled = fetchWithProgress("/mbui/core.wasm?b=v2&r=1", {
    stallMs: 20_000,
    fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        retryAborted = true;
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    }),
  });
  t.mock.timers.tick(10_000);
  sender.postMessage({ channel: "core", url: `${coreUrl}&r=1`, build: "v2", loaded: 500_000, total: 1_000_000 });
  sender.postMessage({ channel: "core", url: coreUrl, build: "v2", loaded: 600_000, total: 1_000_000 });
  t.mock.timers.tick(10_000);
  await assert.rejects(retryStalled, /stalled after 20000ms/);
  assert.equal(retryAborted, true, "retry request must not extend timeout via SW broadcasts");
});

test("only matching cold delta heartbeats keep the header wait alive, without boot progress", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fetchWithProgress } = await import("../web/src/app/boot-fetch.ts");
  const open = new Set<Channel>();
  class Channel {
    name: string;
    onmessage?: (event: { data: unknown }) => void;
    constructor(name: string) { this.name = name; open.add(this); }
    close() { open.delete(this); }
  }
  const prev = globalThis.BroadcastChannel;
  Object.assign(globalThis, { BroadcastChannel: Channel });
  t.after(() => { globalThis.BroadcastChannel = prev; });
  const cold = "stillfail-cold-progress", boot = "stillfail-boot-progress";
  const send = (name: string, url: string, loaded: number) => {
    for (const bc of open) if (bc.name === name) bc.onmessage?.({ data: { url, loaded } });
  };
  const pending = (url: string, init: RequestInit = {}) => {
    const headers = Promise.withResolvers<Response>();
    const result = fetchWithProgress(url, {
      stallMs: 20_000, init,
      fetch: (_, opts) => {
        opts!.signal!.addEventListener("abort", () => headers.reject(opts!.signal!.reason));
        return headers.promise;
      },
    });
    return { headers, result };
  };
  const url = "https://local.invalid/mbui/core.cold.wasm?b=v2&h=" + "a".repeat(64);
  for (const target of [url, url.replace("core", "stillfail_web"), url.replace("cold", "hot")]) {
    const channel = target.includes(".cold.") ? cold : boot;
    const { headers, result } = pending(target);
    assert.deepEqual(Array.from(open, bc => bc.name), [channel]);
    for (const n of [1, 2, 3]) {
      t.mock.timers.tick(10_000);
      send(channel, target, n);
    }
    t.mock.timers.tick(5_000);
    headers.resolve(new Response("done"));
    assert.equal(await (await result).text(), "done");
    assert.equal(open.size, 0);
  }
  const stalled = pending(url);
  t.mock.timers.tick(10_000);
  send(cold, url, 8);
  t.mock.timers.tick(10_000);
  send(cold, url, 8);
  send(cold, url, 7);
  send(cold, url, Infinity);
  send(cold, url.replace("a".repeat(64), "b".repeat(64)), 9);
  send(cold, url.replace("v2", "v1"), 10);
  send(cold, url.replace("core", "stillfail_web"), 11);
  send(boot, url, 12);
  t.mock.timers.tick(10_000);
  await assert.rejects(stalled.result, /stalled after 20000ms/);
  assert.equal(open.size, 0);
  for (const retry of [pending(url + "&r=1"), pending(url, { cache: "reload" }),
    pending(url.replace("cold", "hot"), { cache: "reload" }), pending(url.replace("local.invalid", "other.example")),
    pending(url.split("&h=")[0]!)]) {
    assert.equal(open.size, 0);
    retry.headers.resolve(new Response(null));
    await retry.result;
  }
  const caller = new AbortController();
  const cancelled = pending(url, { signal: caller.signal });
  caller.abort(new Error("cancel"));
  await assert.rejects(cancelled.result, /cancel/);
  assert.equal(open.size, 0);
});
