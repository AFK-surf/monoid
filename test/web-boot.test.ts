// Web boot handoff (`pion/app/web/app.js`, `pion/app/web/stillfail_web.mjs`, `web/src/mbui/core.ts`):
// async Wasm module load/boot errors must reject to the host page's `bootFailed()` reload UI and must never
// let `core.ts` continue to register the Service Worker `stillfailShowing` handler on a dead page.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { isNoise, thrownText, WEB_FATAL } from "../web/src/mbui/client-error.ts";

const APP_JS = readFileSync(new URL("../pion/app/web/app.js", import.meta.url), "utf8");
const CORE_TS = readFileSync(new URL("../web/src/mbui/core.ts", import.meta.url), "utf8");

test("web boot skips an optional asset whose download fails after successful headers", async (t) => {
  const { fetchOptionalAsset } = await import("../web/src/mbui/boot.ts");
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
  const { fetchOptionalAsset } = await import("../web/src/mbui/boot.ts");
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

test("web/src/mbui/core.ts gates Service Worker stillfailShowing on firstFrameDrawn after appBoot", () => {
  const bootAwaitIdx = CORE_TS.indexOf("await appBoot;");
  const swListenIdx = CORE_TS.indexOf("if (data?.stillfailShowing)");
  const frameGuardIdx = CORE_TS.indexOf("if (!firstFrameDrawn) return;");
  assert.ok(bootAwaitIdx > 0, "core.ts must await appBoot");
  assert.ok(frameGuardIdx > bootAwaitIdx && frameGuardIdx < swListenIdx, "SW listener must stay silent until firstFrameDrawn");
});

test("web/src/mbui/navigate.ts accepts only same-window same-origin stillfailNavigate and core.ts wires it + page origin", async () => {
  const { stillfailWindowNavigateTarget } = await import("../web/src/mbui/navigate.ts");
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
  const { bootGoesWithFirstFrame } = await import("../web/src/mbui/boot.ts");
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
});

test("web/src/mbui/boot.ts upgrades slow-load notice and restores mark opacity on terminal bootFailed()", async () => {
  const { bootWaits, bootFailed, bootMarkOut, bootGoesWithFirstFrame } = await import("../web/src/mbui/boot.ts");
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

    bootWaits();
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
  Object.assign(globalThis, { __MBUI_VERSION__: "abc" });
  t.after(() => { Reflect.deleteProperty(globalThis, "__MBUI_VERSION__"); });
  const { preloadApp, appFile } = await import("../web/src/mbui/boot.ts");
  const start = readFileSync(new URL("../web/src/mbui/start.ts", import.meta.url), "utf8");
  assert.equal(start.match(/preloadApp\(/g)?.length, 1);
  assert.match(start, /function app\(\)[^}]*preloadApp\(\);\s*retryBoot\(\(\) => import\("\.\/core.ts"\)/);
  assert.equal(appFile("app.js"), "/mbui/app.js?b=abc");
  const links: unknown[] = [];
  const doc = {
    createElement(tag: string) { return { tag }; },
    head: { appendChild(link: unknown) { links.push(link); } },
  };
  assert.equal(preloadApp(doc as unknown as Document), undefined);
  assert.deepEqual(links, [
    { tag: "link", rel: "preload", as: "fetch", crossOrigin: "anonymous", href: appFile("stillfail_web.wasm") },
    { tag: "link", rel: "preload", as: "script", href: appFile("host.js") },
    { tag: "link", rel: "preload", as: "script", href: appFile("app.js") },
    { tag: "link", rel: "modulepreload", href: appFile("stillfail_web.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pion_wasm_rt_web.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pion_host_bridge.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pion_mbcore_bridge.mjs") },
    { tag: "link", rel: "modulepreload", href: appFile("pdf_provider.mjs") },
  ]);
  doc.head.appendChild = () => { throw new Error("no resource hints"); };
  assert.doesNotThrow(() => preloadApp(doc as unknown as Document));
});

// Run the page from its first font request through the app script, with a separate promise for each wait.
function startPage(standalone = false, waitFont?: (p: Promise<unknown>, ms: number) => Promise<boolean>) {
  const start = CORE_TS.indexOf("const starting = fetchCarried(");
  const end = CORE_TS.indexOf("void navigator.serviceWorker?.register", start);
  assert.ok(start > 0 && end > start);
  const font = Promise.withResolvers<void>(), accounts = Promise.withResolvers<void>(), fade = Promise.withResolvers<void>();
  const calls: string[] = [];
  const hooks: { __mbBeforeRun?: () => Promise<void>; __mbappBoot?: (p: Promise<unknown>) => void } = {};
  const reports: [string, string][] = [];
  const boot = vm.runInNewContext(stripTypeScriptTypes(`(async () => { ${CORE_TS.slice(start, end)} })()`), {
    globalThis: hooks, interLatin: "font", fetchCarried: () => font.promise, appFile: (name: string) => name,
    waitBounded: waitFont ?? (async (p: Promise<unknown>) => { await p; return true; }),
    thrownText, isNoise, WEB_FATAL, reportClientError: (source: string, message: string) => reports.push([source, message]),
    host: () => ({ requestFrame: () => calls.push("redraw") }), bootGoesWithFirstFrame() {}, PREVIEW_ORIGIN: "", takeShare() {},
    cores: { get handOver() { calls.push("accounts"); return accounts.promise; } },
    referral: { want() { calls.push("claim"); } },
    bootMarkOut: () => { calls.push("fade"); return fade.promise; },
    bootWaits: () => calls.push("wait"),
    load(name: string) {
      calls.push(name);
      if (name !== "app.js" || standalone) return;
      const before = hooks.__mbBeforeRun!();
      assert.equal(hooks.__mbBeforeRun!(), before);
      hooks.__mbappBoot!(before.then(() => calls.push("main")));
    },
  }) as Promise<void>;
  return { font, accounts, fade, calls, boot, hooks, reports };
}

test("the app starts to load before the font and accounts arrive, but main waits for both and the mark", async () => {
  const settled = () => new Promise<void>((done) => setImmediate(done));
  for (const standalone of [false, true]) {
    const page = startPage(standalone);
    await settled();
    assert.deepEqual(page.calls, ["host.js", "app.js"]);
    page.font.resolve();
    await settled();
    assert.deepEqual(page.calls, ["host.js", "app.js", "accounts"]);
    page.accounts.resolve();
    await settled();
    assert.deepEqual(page.calls, ["host.js", "app.js", "accounts", "claim", "fade"]);
    page.fade.resolve();
    await page.boot;
    assert.deepEqual(page.calls, ["host.js", "app.js", "accounts", "claim", "fade", "wait", ...(standalone ? [] : ["main"])]);
    assert.deepEqual(page.hooks, {});
    assert.deepEqual(page.reports, []);
  }
});

test("a failed handover rejects boot and removes the hooks before main", async () => {
  const page = startPage();
  page.font.resolve();
  await new Promise<void>((done) => setImmediate(done));
  page.accounts.reject(new Error("handover failed"));
  await assert.rejects(page.boot, /handover failed/);
  assert.deepEqual(page.calls, ["host.js", "app.js", "accounts"]);
  // (the failed boot said as the app's end, as the page's error reports say it)
  assert.deepEqual(page.reports, [["web_fatal", "Error: handover failed"]]);
  assert.deepEqual(page.hooks, {});
});

test("core.ts prepareMain does not block main when inter.woff2 exceeds 1500ms and redraws on late arrival", async () => {
  const settled = () => new Promise<void>((done) => setImmediate(done));
  let capturedMs = 0;
  const page = startPage(false, async (_p, ms) => {
    capturedMs = ms;
    return false;
  });
  await settled();
  assert.equal(capturedMs, 1500);
  assert.deepEqual(page.calls, ["host.js", "app.js", "accounts"]);
  page.accounts.resolve();
  await settled();
  page.fade.resolve();
  await page.boot;
  assert.deepEqual(page.calls, ["host.js", "app.js", "accounts", "claim", "fade", "wait", "main"]);
  page.font.resolve();
  await settled();
  assert.deepEqual(page.calls, ["host.js", "app.js", "accounts", "claim", "fade", "wait", "main", "redraw"]);
});

test("bootProgress resets the 15s stall timer, displays progress after 3s, and cleans up on bootMarkOut/bootFailed", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { bootWaits, bootProgress, bootMarkOut, bootFailed } = await import("../web/src/mbui/boot.ts");
  const globals = globalThis as Record<string, unknown>;
  for (const name of ["document", "window", "getComputedStyle", "location", "navigator"]) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else delete globals[name];
    });
  }
  type FakeEl = { className?: string; textContent?: string; type?: string; onclick?: () => void; remove: () => void };
  const kids: FakeEl[] = [];
  const makeEl = (): FakeEl => {
    const el: FakeEl = {
      remove() {
        const idx = kids.indexOf(el);
        if (idx >= 0) kids.splice(idx, 1);
      },
    };
    return el;
  };
  const mark = { style: {} as Record<string, string>, classList: { contains: () => false, add() {} } };
  const bootClasses = new Set<string>();
  const bootEl = {
    querySelector: (k: string) => (k === ".mark" ? mark : kids.find((e) => "." + e.className === k) ?? null),
    classList: {
      add(k: string) { bootClasses.add(k); },
      remove(k: string) { bootClasses.delete(k); },
      contains(k: string) { return bootClasses.has(k); },
    },
    append: (...x: FakeEl[]) => { kids.push(...x); },
  };
  globals.document = {
    getElementById: () => bootEl,
    createElement: makeEl,
    documentElement: { hasAttribute: () => true },
  };
  globals.window = { setTimeout: globalThis.setTimeout };
  globals.getComputedStyle = () => ({ opacity: "1" });
  globals.location = { hostname: "app.still.fail" };
  Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });

  bootWaits();
  t.mock.timers.tick(2000);
  bootProgress(512 * 1024, 4 * 1024 * 1024);
  assert.equal(bootEl.querySelector(".progress"), null, "progress stays hidden before 3s");

  t.mock.timers.tick(10_000); // t=12s, 10s since last progress -> still alive
  bootProgress(2 * 1024 * 1024, 4 * 1024 * 1024);
  assert.equal(bootEl.querySelector(".again"), null, "advancing bytes must prevent 15s slow-load prompt");
  assert.equal((bootEl.querySelector(".progress") as FakeEl | null)?.textContent, "2.0 / 4.0 MB");

  t.mock.timers.tick(10_000); // t=22s (> 15s wall clock), 10s since last progress -> still alive
  assert.equal(bootEl.querySelector(".again"), null);
  // Simulate retry restarting from 0.5 MB after reaching 2.0 MB: must reset watchdog and update progress
  bootProgress(512 * 1024, 4 * 1024 * 1024);
  assert.equal((bootEl.querySelector(".progress") as FakeEl | null)?.textContent, "0.5 / 4.0 MB");
  t.mock.timers.tick(10_000); // t=32s, 10s since retry progress -> still alive (not falsely stalled)
  assert.equal(bootEl.querySelector(".again"), null, "retry progress below previous high-water mark must reset watchdog");

  // Continuous slow download past 120s (up to 160s) must never trigger slow-load notice
  for (let i = 1; i <= 13; i++) {
    t.mock.timers.tick(10_000);
    bootProgress((512 + i * 256) * 1024, 8 * 1024 * 1024);
    assert.equal(bootEl.querySelector(".again"), null, `slow download still advancing at step ${i} must not show reload`);
  }

  // Stall for 15s -> triggers slow-load notice and clears progress
  t.mock.timers.tick(15_000);
  assert.ok(bootEl.querySelector(".again") !== null, "stalling for 15s must trigger slow-load notice");
  assert.equal(bootEl.querySelector(".progress"), null, "slow-load notice replaces progress");
  assert.equal(bootClasses.has("stuck"), true);

  // Resuming bytes after a non-terminal slow-load notice revokes .again/.said/stuck and re-arms the 15s timer
  t.mock.timers.tick(1000);
  bootProgress(4 * 1024 * 1024, 8 * 1024 * 1024);
  assert.equal(bootEl.querySelector(".again"), null, "resumed bytes must revoke non-terminal slow notice");
  assert.equal(bootEl.querySelector(".said"), null);
  assert.equal(bootClasses.has("stuck"), false);
  assert.equal((bootEl.querySelector(".progress") as FakeEl | null)?.textContent, "4.0 / 8.0 MB");
  t.mock.timers.tick(15_000);
  assert.ok(bootEl.querySelector(".again") !== null, "re-armed 15s stall timer must fire again if stalled");

  // Core-only channel progress resets the 15s timer and updates .progress
  kids.length = 0;
  bootClasses.clear();
  bootWaits();
  t.mock.timers.tick(10_000);
  bootProgress(1.5 * 1024 * 1024, 3 * 1024 * 1024, "core");
  assert.equal((bootEl.querySelector(".progress") as FakeEl | null)?.textContent, "1.5 / 3.0 MB");
  t.mock.timers.tick(10_000); // t=20s, only 10s since core progress -> still alive
  assert.equal(bootEl.querySelector(".again"), null, "core progress alone must keep watchdog alive");

  // bootMarkOut clears progress
  await bootMarkOut();
  assert.equal(bootEl.querySelector(".progress"), null);

  // Terminal bootFailed() must never be revoked by late bootProgress()
  bootWaits();
  t.mock.timers.tick(4000);
  bootProgress(1024 * 1024, 2 * 1024 * 1024);
  assert.ok(bootEl.querySelector(".progress") !== null);
  bootFailed();
  assert.equal(bootEl.querySelector(".progress"), null);
  assert.ok(bootEl.querySelector(".again") !== null);
  bootProgress(1.5 * 1024 * 1024, 2 * 1024 * 1024);
  assert.ok(bootEl.querySelector(".again") !== null, "late progress must never revoke terminal bootFailed");
  assert.equal(bootEl.querySelector(".progress"), null);
});

test("boot-fetch retryBoot retries transient TypeError/503, never retries 404, and recovers from stream stalls", async (t) => {
  const { BootHttpError, fetchWithProgress, retryBoot } = await import("../web/src/mbui/boot-fetch.ts");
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
  writeFileSync(join(dir, "pion_wasm_rt_web.mjs"), `export function createPionRuntime() { return { imports: {}, bindExports() {} }; }\n`);
  writeFileSync(join(dir, "pion_host_bridge.mjs"), `export function attachHostBridge() { return { enter(fn) { fn(); }, dead() { return null; } }; }\n`);
  writeFileSync(join(dir, "pion_mbcore_bridge.mjs"), `export function attachMbcoreBridge() {} export function carryAssets() {}\n`);
  writeFileSync(join(dir, "pdf_provider.mjs"), `export function createPdfProvider() { return {}; }\n`);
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
    fetchImpl: async () => new Response(minimalWasm, {
      status: 200,
      headers: { "content-type": "application/wasm", "content-encoding": "br", "content-length": "10" },
    }),
    retryDelays: [0, 0, 0, 0],
    stallMs: 5000,
  });
  assert.deepEqual(compressedProgress, [[minimalWasm.byteLength, undefined]]);

  // Deterministic WebAssembly.LinkError must never be retried
  let linkFetches = 0;
  const origInstantiateStreaming = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = (async () => {
    throw new WebAssembly.LinkError("missing import");
  }) as typeof WebAssembly.instantiateStreaming;
  t.after(() => { WebAssembly.instantiateStreaming = origInstantiateStreaming; });
  await assert.rejects(
    mod.bootStillfail({
      wasmUrl: "https://app.example/mbui/stillfail_web.wasm?b=v3",
      fetchImpl: async () => {
        linkFetches++;
        return new Response(minimalWasm, { status: 200, headers: { "content-type": "application/wasm" } });
      },
      retryDelays: [0, 0, 0, 0],
      stallMs: 5000,
    }),
    WebAssembly.LinkError,
  );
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
  const { createRetryableLoader } = await import("../web/src/mbui/boot-fetch.ts");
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
