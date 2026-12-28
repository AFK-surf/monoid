// The mark app.html shows from its first paint while the app comes (`#boot`: its font, Invar's host and the app's
// script on their way), taken away once the app's first frame is on the canvas, so nothing of it is left to lay out or
// draw after. A load that fails, or that takes far longer than it should, says so under the mark with a way to load the
// page again, as an app on the home screen has no reload of its own.
import { productOf } from "../../../client/i18n/brand.ts";
import { bootText, hasWasmJspi, langFor, type Lang } from "./gpu.ts";
import { appFile, appWasmHash, appWasmName, coreWasmName, needsWasmReload } from "../core/wasm-assets.ts";
export { appFile, appWasmHash };

export const bootApp = () => appWasmName(hasWasmJspi());
export const bootCore = () => coreWasmName(hasWasmJspi());

/** How long a load may stall with no progress before the page offers to load it again (index.html's splash waits as long). */
const WAIT_MS = 15_000;
/** Show download progress only after the load has been waiting long enough to matter. */
const PROGRESS_SHOW_MS = 1_000;
export type BootChannel = "app" | "core";
export type BootProgressSource = "stream" | "delta";
interface ChannelProgress {
  loaded: number;
  total?: number;
  source: BootProgressSource;
  done: boolean;
  completedDelta?: boolean;
}
const PROGRESS_CHANNEL = "stillfail-boot-progress";
let waiting = 0;
let progressShowTimer = 0;
let showProgressEnabled = true;
let waitStartedAt = 0;
let terminalFailed = false;
let guideShown = false;
let guidePending = false;
let fadeRemoveTimer: ReturnType<typeof setTimeout> | null = null;
let progressChannel: BroadcastChannel | null = null;
const channels: Partial<Record<BootChannel, ChannelProgress>> = {};

const boot = (): HTMLElement | null => document.getElementById("boot");

// The canvas's input field is transparent but still takes Tab and appears as a text box to screen readers.
// It starts hidden in app.html and only becomes available when the app replaces the splash.
function hideIme(hidden: boolean): void {
  const ime = document.getElementById("ime");
  if (ime) ime.hidden = hidden;
}

function removeProgress(): void {
  const b = boot();
  if (typeof b?.querySelector === "function") b.querySelector(".progress")?.remove();
}

function clearSlowNotice(b: HTMLElement): void {
  if (typeof b.querySelector === "function") {
    b.querySelector(".said")?.remove();
    b.querySelector(".again")?.remove();
  }
  b.classList?.remove?.("stuck");
}

function closeProgressChannel(): void {
  if (progressChannel !== null) {
    try { progressChannel.close(); } catch {}
    progressChannel = null;
  }
}

function clearFadeRemove(): void {
  if (fadeRemoveTimer !== null) {
    clearTimeout(fadeRemoveTimer);
    fadeRemoveTimer = null;
  }
}

function clearProgressShowTimer(): void {
  clearTimeout(progressShowTimer);
  progressShowTimer = 0;
}

function clearWait(keepProgress = false): void {
  clearTimeout(waiting);
  waiting = 0;
  clearProgressShowTimer();
  waitStartedAt = 0;
  terminalFailed = false;
  clearFadeRemove();
  closeProgressChannel();
  delete channels.app;
  delete channels.core;
  if (!keepProgress) removeProgress();
}

function formatMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function armStallTimer(): void {
  clearTimeout(waiting);
  // (timer: a deadline fired only after WAIT_MS with no byte progress)
  waiting = window.setTimeout(() => {
    waiting = 0;
    offerReload(false);
  }, WAIT_MS);
}

function lang(): Lang {
  let kept: string | null = null;
  try {
    kept = localStorage.getItem("stillfail.prefs");
  } catch {
    kept = null;
  }
  return langFor(navigator.language || "", kept);
}

/** Under the mark: what happened and 重新加载 (said once; a terminal failure upgrades a prior slow-load notice). */
function offerReload(failed: boolean): void {
  const b = boot();
  if (!b) return;
  const mark = b.querySelector<HTMLElement>(".mark");
  if (mark && mark.classList.contains("still")) {
    mark.style.transition = "";
    mark.style.opacity = "1";
  }
  const existing = b.querySelector(".again");
  clearProgressShowTimer();
  removeProgress();
  if (existing) {
    if (failed) {
      const said = b.querySelector<HTMLElement>(".said");
      if (said) {
        const l = lang();
        const product = productOf(location.hostname).name;
        said.textContent = bootText(l, "web-boot.boot.failed", { product });
      }
      b.classList.add("stuck");
    }
    return;
  }
  const l = lang();
  // (the product this host is: monoid on monoid's, client/i18n/brand.ts)
  const product = productOf(location.hostname).name;
  const said = document.createElement("p");
  said.className = "said";
  said.textContent = failed ? bootText(l, "web-boot.boot.failed", { product }) : bootText(l, "web-boot.boot.slow");
  const again = document.createElement("button");
  again.type = "button";
  again.className = "again";
  again.textContent = bootText(l, "web-boot.boot.reload");
  again.onclick = () => location.reload();
  b.classList.add("stuck");
  b.append(said, again);
}

function computeProgress(): { ratio: number | null; sumLoaded: number; anyActivity: boolean } {
  const appSize = appWasmSize(bootApp());
  const coreSize = appWasmSize(bootCore());
  const anyActivity = channels.app !== undefined || channels.core !== undefined;
  let sumLoaded = 0;
  for (const ch of ["app", "core"] as const) {
    const c = channels[ch];
    if (c) sumLoaded += c.loaded;
  }
  if (!anyActivity) return { ratio: null, sumLoaded: 0, anyActivity: false };

  if (appSize !== null && coreSize !== null) {
    const weights: Record<BootChannel, number> = { app: appSize, core: coreSize };
    let weighted = 0;
    const totalWeight = appSize + coreSize;
    let allDeterminate = true;
    let allDone = true;
    for (const ch of ["app", "core"] as const) {
      const c = channels[ch];
      if (!c) {
        allDone = false;
        continue;
      }
      if (!c.done) allDone = false;
      if (c.done || c.completedDelta) {
        weighted += weights[ch];
      } else if (c.total !== undefined && c.total > 0) {
        weighted += Math.min(1, Math.max(0, c.loaded / c.total)) * weights[ch];
      } else {
        allDeterminate = false;
      }
    }
    if (!allDeterminate) return { ratio: null, sumLoaded, anyActivity: true };
    const raw = weighted / totalWeight;
    return { ratio: allDone ? 1 : Math.min(0.99, raw), sumLoaded, anyActivity: true };
  }

  const active = (["app", "core"] as const)
    .map((ch) => channels[ch])
    .filter((c): c is ChannelProgress => c !== undefined);
  let weighted = 0;
  let totalWeight = 0;
  let allDeterminate = active.length > 0;
  const allDone = channels.app?.done === true && channels.core?.done === true;
  for (const c of active) {
    if (c.done || c.completedDelta) {
      const weight = c.total !== undefined && c.total > 0 ? c.total : c.loaded > 0 ? c.loaded : 1;
      weighted += weight;
      totalWeight += weight;
    } else if (c.total !== undefined && c.total > 0) {
      const frac = Math.min(1, Math.max(0, c.loaded / c.total));
      weighted += frac * c.total;
      totalWeight += c.total;
    } else {
      allDeterminate = false;
    }
  }
  if (!allDeterminate || totalWeight <= 0) return { ratio: null, sumLoaded, anyActivity: true };
  const raw = weighted / totalWeight;
  return { ratio: allDone ? 1 : Math.min(0.99, raw), sumLoaded, anyActivity: true };
}

function renderProgress(b: HTMLElement): void {
  let el = typeof b.querySelector === "function" ? b.querySelector<HTMLElement>(".progress") : null;
  let track: HTMLElement | null = null;
  let fill: HTMLElement | null = null;
  let label: HTMLElement | null = null;
  if (!el) {
    el = document.createElement("div");
    el.className = "progress";
    track = document.createElement("div");
    track.className = "progress-track indeterminate";
    track.setAttribute?.("role", "progressbar");
    track.setAttribute?.("aria-label", productOf(location.hostname).name);
    track.setAttribute?.("aria-valuemin", "0");
    track.setAttribute?.("aria-valuemax", "100");
    fill = document.createElement("div");
    fill.className = "progress-fill";
    track.append?.(fill);
    label = document.createElement("p");
    label.className = "progress-label";
    label.setAttribute?.("aria-hidden", "true");
    el.append?.(track, label);
    b.append(el);
  } else {
    track = typeof el.querySelector === "function" ? el.querySelector<HTMLElement>(".progress-track") : null;
    fill = typeof el.querySelector === "function" ? el.querySelector<HTMLElement>(".progress-fill") : null;
    label = typeof el.querySelector === "function" ? el.querySelector<HTMLElement>(".progress-label") : null;
  }
  const { ratio, sumLoaded, anyActivity } = computeProgress();
  if (ratio !== null) {
    const pct = Math.round(ratio * 100);
    track?.classList?.remove?.("indeterminate");
    track?.setAttribute?.("aria-valuenow", String(pct));
    if (fill?.style) fill.style.transform = `scaleX(${ratio})`;
    if (label) label.textContent = `${pct}%`;
  } else if (anyActivity && sumLoaded > 0) {
    track?.classList?.add?.("indeterminate");
    track?.removeAttribute?.("aria-valuenow");
    if (fill?.style) fill.style.transform = "";
    if (label) label.textContent = `${formatMegabytes(sumLoaded)} MB`;
  } else {
    track?.classList?.add?.("indeterminate");
    track?.removeAttribute?.("aria-valuenow");
    if (fill?.style) fill.style.transform = "";
    if (label) label.textContent = "";
  }
}

/** The load has begun: offered again once it has stalled with no progress for WAIT_MS (timer: a deadline). */
export function bootWaits(opts?: { showProgress?: boolean }): void {
  clearTimeout(waiting);
  waiting = 0;
  clearProgressShowTimer();
  clearFadeRemove();
  boot()?.classList?.remove?.("gone");
  terminalFailed = false;
  guideShown = false;
  guidePending = false;
  showProgressEnabled = opts?.showProgress !== false;
  closeProgressChannel();
  delete channels.app;
  delete channels.core;
  removeProgress();
  waitStartedAt = Date.now();
  try {
    if (typeof BroadcastChannel === "function") {
      const bc = new BroadcastChannel(PROGRESS_CHANNEL);
      bc.onmessage = (event: MessageEvent) => {
        const data = event.data as { channel?: unknown; build?: unknown; loaded?: unknown; total?: unknown; delta?: unknown; deltaReady?: unknown } | null;
        if (!data || typeof data.loaded !== "number") return;
        const currentBuild = appVersion();
        if (typeof data.build === "string" && data.build !== "" && currentBuild !== "" && data.build !== currentBuild) return;
        const ch: BootChannel = data.channel === "core" ? "core" : "app";
        bootProgress(
          data.loaded,
          typeof data.total === "number" ? data.total : undefined,
          ch,
          data.delta === true ? "delta" : "stream",
          data.delta === true && data.deltaReady === true,
        );
      };
      progressChannel = bc;
    }
  } catch {
    progressChannel = null;
  }
  armStallTimer();
  if (showProgressEnabled) {
    // (timer: delay showing boot progress bar for PROGRESS_SHOW_MS so fast/cached loads never flash it)
    progressShowTimer = window.setTimeout(() => {
      progressShowTimer = 0;
      if (bootIsTerminal() || !showProgressEnabled || fadeRemoveTimer !== null) return;
      const b = boot();
      if (!b || b.hidden) return;
      if (typeof b.querySelector === "function" && b.querySelector(".again")) return;
      renderProgress(b);
    }, PROGRESS_SHOW_MS);
  }
}

/** Download bytes advanced (or restarted on retry): reset the stall watchdog, revoke any non-terminal slow notice, and show progress after 1s. */
export function bootProgress(
  loaded: number,
  total?: number,
  channel: BootChannel = "app",
  source: BootProgressSource = "stream",
  deltaReady = false,
): void {
  if (bootIsTerminal() || fadeRemoveTimer !== null || !Number.isFinite(loaded) || loaded <= 0) return;
  const b = boot();
  if (!b || b.hidden) return;
  const prev = channels[channel];
  if (prev?.done) return;
  if (prev?.completedDelta && prev.source === "stream" && source === "stream") {
    armStallTimer();
    return;
  }
  let effectiveTotal =
    typeof total === "number" && Number.isFinite(total) && total > 0 && total >= loaded
      ? total
      : undefined;
  if (effectiveTotal === undefined && source === "stream") {
    const known = appWasmSize(channel === "core" ? bootCore() : bootApp());
    if (known !== null && known >= loaded) effectiveTotal = known;
  }
  if (prev?.completedDelta && source === "stream") {
    // The verified Wasm is already local. Keep its full weight as the compiler reads it.
    channels[channel] = { ...prev, source };
  } else if (deltaReady || !prev?.completedDelta) {
    // A stream reports each new chunk. A retry's first chunk can match the previous attempt's byte count.
    if (source === "delta" && !deltaReady && prev?.source === source && loaded === prev.loaded && effectiveTotal === prev.total) return;
    channels[channel] = {
      loaded,
      ...(effectiveTotal !== undefined ? { total: effectiveTotal } : {}),
      source,
      done: false,
      completedDelta: deltaReady,
    };
  }
  if (waitStartedAt === 0) waitStartedAt = Date.now();
  armStallTimer();
  if (typeof b.querySelector === "function" && b.querySelector(".again")) {
    clearSlowNotice(b);
  }
  if (!showProgressEnabled || Date.now() - waitStartedAt < PROGRESS_SHOW_MS) return;
  clearProgressShowTimer();
  renderProgress(b);
}

/** Mark one boot channel fully ready. The bar reaches 100% when both are done. */
export function bootChannelDone(channel: BootChannel): void {
  if (bootIsTerminal() || fadeRemoveTimer !== null) return;
  const b = boot();
  if (!b || b.hidden) return;
  const prev = channels[channel];
  const known = appWasmSize(channel === "core" ? bootCore() : bootApp());
  const total = prev?.total ?? known ?? prev?.loaded;
  channels[channel] = {
    loaded: total ?? prev?.loaded ?? 0,
    ...(total !== undefined && total > 0 ? { total } : {}),
    source: prev?.source ?? "stream",
    done: true,
  };
  if (waitStartedAt === 0) waitStartedAt = Date.now();
  armStallTimer();
  if (typeof b.querySelector === "function" && b.querySelector(".again")) clearSlowNotice(b);
  if (!showProgressEnabled || Date.now() - waitStartedAt < PROGRESS_SHOW_MS) return;
  clearProgressShowTimer();
  renderProgress(b);
}

(globalThis as { __mbBootProgress?: typeof bootProgress }).__mbBootProgress = bootProgress;
(globalThis as { __mbBootChannelDone?: typeof bootChannelDone }).__mbBootChannelDone = bootChannelDone;

/** Whether the boot overlay has already transitioned to a terminal failure or dedicated recovery guide. */
export function bootIsTerminal(): boolean {
  return terminalFailed || guideShown || guidePending;
}

function ensureBootElement(): HTMLElement | null {
  hideIme(true);
  let b = boot();
  if (!b && typeof document !== "undefined" && document.body && typeof document.createElement === "function") {
    b = document.createElement("div");
    b.id = "boot";
    b.setAttribute?.("role", "status");
    document.body.appendChild?.(b);
  }
  if (b) {
    b.hidden = false;
    b.classList?.remove?.("gone");
  }
  return b;
}

/** Mark that a dedicated recovery guide is being loaded: blocks trailing bootFailed() and groundOff(),
 *  while preserving (or restoring, if #boot was already removed) #boot and its 15s stall recovery timer. */
export function bootGuidePending(): void {
  const hadBoot = boot() !== null;
  clearFadeRemove();
  ensureBootElement();
  if (!hadBoot || waiting === 0) {
    bootWaits({ showProgress: false });
  }
  showProgressEnabled = false;
  clearProgressShowTimer();
  closeProgressChannel();
  removeProgress();
  guidePending = true;
}

/** Mark that a dedicated recovery guide (e.g. GPU hardware-acceleration guide) replaced #boot so subsequent
 *  bootFailed() calls from trailing rejections cannot overwrite it. */
export function bootGuideShown(): void {
  guidePending = false;
  guideShown = true;
  clearWait();
}

/** What the app needs did not come (a script that did not load, one that threw as it ran, or a fatal graphics loss). */
export function bootFailed(opts?: { force?: boolean }): void {
  if ((guideShown || guidePending) && !opts?.force) return;
  guidePending = false;
  clearWait();
  terminalFailed = true;
  ensureBootElement();
  offerReload(true);
}

/** Out of sight while the page shows something in its place (handoff-page.ts), with no reload offered meanwhile; kept
 *  in the page to come back (bootShow) should the person go on to the app. */
export function bootHide(): void {
  clearWait();
  hideIme(true);
  const b = boot();
  if (b) b.hidden = true;
}

/** Back in sight, as the app is loaded after all. */
export function bootShow(): void {
  const b = boot();
  if (b) b.hidden = false;
}

/** Taken away from the page at once (the guide put up in the app's place). */
export function bootGone(): void {
  hideIme(true);
  removeBoot();
}

function removeBoot(): void {
  clearWait();
  boot()?.remove();
}

/** The bare ground left (bootMarkOut) faded off what the app's first frame drew, so the app comes in from the ground
 *  rather than at a cut (the app's first screen has no way in of its own); at once where motion is reduced or the page
 *  is not shown. Then out of the page, whether or not the fade was seen. */
function groundOff(readyGate?: ReadyGate, onRemoved?: () => void): void {
  if (bootIsTerminal()) return;
  if (readyGate && !readyGate.isReady()) {
    if (waiting === 0 && boot() !== null) bootWaits({ showProgress: false });
    return;
  }
  clearWait();
  const b = boot();
  if (!b) {
    onRemoved?.();
    return;
  }
  if (document.documentElement.hasAttribute("data-reduced-motion") || document.visibilityState !== "visible") {
    b.remove();
    onRemoved?.();
    return;
  }
  b.classList.add("gone");
  clearFadeRemove();
  // (timer: remove the ground after the #boot.gone fade)
  fadeRemoveTimer = setTimeout(() => {
    fadeRemoveTimer = null;
    if (bootIsTerminal()) {
      return;
    }
    if (readyGate && !readyGate.isReady()) {
      bootWaits({ showProgress: false });
      return;
    }
    b.remove();
    onRemoved?.();
  }, 160);
}

declare const __APP_VERSION__: string;
declare const __APP_WASM_SIZES__: Record<string, number> | undefined;

export function appVersion(): string {
  return typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "";
}

export function appWasmSize(name: string): number | null {
  if (typeof __APP_WASM_SIZES__ !== "object" || __APP_WASM_SIZES__ === null) return null;
  const size = __APP_WASM_SIZES__[name];
  return typeof size === "number" && Number.isFinite(size) && size > 0 ? size : null;
}

// The hint and the app's fetch must use the same Vite asset URL and request mode.
export const interLatin = new URL("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2", import.meta.url).href;

/** Start downloads only after the gate selects the app. The ordinary loads handle any failures. */
export function preloadApp(doc = document): void {
  const wasmHash = appWasmHash("stillfail_web.wasm");
  (globalThis as { __mbWasmHash?: string | undefined }).__mbWasmHash = wasmHash ?? undefined;
  function hint(href: string, as?: "fetch" | "script"): void {
    const link = doc.createElement("link");
    link.rel = as ? "preload" : "modulepreload";
    if (as) link.as = as;
    if (as === "fetch") link.crossOrigin = "anonymous";
    link.href = href;
    doc.head.appendChild(link);
  }
  try {
    const app = bootApp();
    if (app === "stillfail_web.wasm") hint(appFile(app), "fetch");
    else void needsWasmReload(location.origin + "/mbui/" + app).then(reload => {
      if (!reload) hint(appFile(app), "fetch");
    }).catch(() => { /* The browser can refuse resource hints. */ });
    hint(interLatin, "fetch");
    hint(appFile("host.js"), "script");
    hint(appFile("app.js"), "script");
    hint(appFile("stillfail_web.mjs"));
    hint(appFile("pion_wasm_rt_web.mjs"));
    hint(appFile("pion_host_bridge.mjs"));
    hint(appFile("pion_mbcore_bridge.mjs"));
    hint(appFile("pion_gpu_webgl2.mjs"));
    hint(appFile("pdf_provider.mjs"));
    hint(appFile("words.mjs"));
  } catch {
    // The browser can refuse resource hints.
  }
}

/** Read an optional app asset. Use the app's fallback if the fetch times out or the body read fails. */
export async function fetchOptionalAsset(url: string, timeoutMs = 0): Promise<Uint8Array | null> {
  const ac = timeoutMs > 0 && typeof AbortController === "function" ? new AbortController() : null;
  // (timer: bound deferred optional asset fetches so a stalled connection releases deferredInFlight for retry)
  const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
  try {
    const response = await fetch(url, ac ? { signal: ac.signal } : undefined);
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** The mark faded out on the bare ground once the core is ready, so it is never drawn over what the app draws: the
 *  app's first screen then comes in by its own fade from that same ground. At once where it was not seen yet (a load
 *  from the cache, still in its first 240 ms), where motion is reduced or where the page is not shown. */
export function bootMarkOut(): Promise<void> {
  if (bootIsTerminal()) return Promise.resolve();
  clearWait(true);
  const b = boot();
  const mark = typeof b?.querySelector === "function" ? b.querySelector<HTMLElement>(".mark") : null;
  const progress = typeof b?.querySelector === "function" ? b.querySelector<HTMLElement>(".progress") : null;
  if (!mark) {
    progress?.remove?.();
    return Promise.resolve();
  }
  const seen = Number.parseFloat(getComputedStyle(mark).opacity) || 0;
  // (from where it is: its way in, and the light over it, stopped there)
  mark.style.animation = "none";
  mark.style.opacity = String(seen);
  mark.classList.add("still");
  if (seen <= 0.02 || document.documentElement.hasAttribute("data-reduced-motion") || document.visibilityState !== "visible") {
    mark.style.opacity = "0";
    progress?.remove?.();
    return Promise.resolve();
  }
  return new Promise((done) => {
    let over = 0;
    const end = () => {
      clearTimeout(over);
      mark.removeEventListener("transitionend", end);
      progress?.remove?.();
      done();
    };
    mark.addEventListener("transitionend", end);
    // (timer: a deadline, should the browser tell no end: a page hidden meanwhile)
    over = window.setTimeout(end, 160);
    if (progress?.style) {
      const pSeen = Number.parseFloat(getComputedStyle(progress).opacity) || 1;
      progress.style.animation = "none";
      progress.style.opacity = String(pSeen);
    }
    void mark.offsetWidth;
    mark.style.transition = "opacity 100ms ease-out";
    mark.style.opacity = "0";
    if (progress?.style) {
      progress.style.transition = "opacity 100ms ease-out";
      progress.style.opacity = "0";
    }
  });
}

interface Presents {
  present(...args: unknown[]): unknown;
  addOnFirstPresented?(callback: () => void): (() => void) | void;
  setOnFirstPresented?(callback: () => void): void;
}

export interface ReadyGate {
  isReady(): boolean;
  onReady(callback: () => void): () => void;
  onVisible?(): void;
}

/** The host can defer a frame while shaders compile. Wait for it to draw (and an optional live readiness gate such as
 *  the core worker), then lift the ground on the next frame. Older hosts draw synchronously, so their first
 *  successful call to present still marks the first frame. */
export function bootGoesWithFirstFrame(host: Presents | undefined, onPresented?: () => void, readyGate?: ReadyGate): void {
  let drawn = false;
  let unsub: (() => void) | null = null;
  let rafScheduled = false;
  const finish = () => {
    hideIme(false);
    unsub?.();
    unsub = null;
    readyGate?.onVisible?.();
  };
  const tryLift = () => {
    if (!drawn || rafScheduled || bootIsTerminal()) return;
    if (readyGate && !readyGate.isReady()) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      groundOff(readyGate, finish);
    });
  };
  if (readyGate) {
    unsub = readyGate.onReady(tryLift);
  }
  const firstFrame = () => {
    if (drawn) return;
    drawn = true;
    onPresented?.();
    tryLift();
  };
  if (typeof host?.addOnFirstPresented === "function") {
    host.addOnFirstPresented(firstFrame);
    return;
  }
  if (typeof host?.setOnFirstPresented === "function") {
    host.setOnFirstPresented(firstFrame);
    return;
  }
  if (!host || typeof host.present !== "function") {
    if (bootIsTerminal()) return;
    removeBoot();
    finish();
    return;
  }
  const present = host.present;
  host.present = function (this: unknown, ...args: unknown[]) {
    const result = present.apply(this, args);
    host.present = present;
    firstFrame();
    return result;
  };
}
