// Boots the pure-Pion still.fail app (`pion/app/packages/stillfail_web`) in a page that has Invar's browser host
// (`host.js`, `globalThis.__mbhost`) and, when it is still.fail's own page (`web/src/app/core.ts`), the core
// (`globalThis.__mbcore`) and its carried files (`globalThis.__mbassets`).
import { createPionRuntime } from "./pion_wasm_rt_web.mjs";
import { attachHostBridge } from "./pion_host_bridge.mjs";
import { attachMbcoreBridge, carryAssets } from "./pion_mbcore_bridge.mjs";
import { attachGpuBridge } from "./pion_gpu_webgl2.mjs";
import { createPdfProvider } from "./pdf_provider.mjs";
import { createWords } from "./words.mjs";

const RETRY_DELAYS = [0, 1000, 2500, 5000];
const STALL_MS = 20_000;
const ONLINE_WAIT_MS = 15_000;

function waitOnline(maxMs = ONLINE_WAIT_MS) {
  if (typeof navigator === "undefined" || navigator.onLine !== false || typeof addEventListener !== "function") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      removeEventListener("online", finish);
      resolve();
    };
    const timer = setTimeout(finish, maxMs);
    addEventListener("online", finish, { once: true });
  });
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function retryUrl(url, attempt) {
  const s = typeof url === "string" ? url : url.href;
  if (attempt <= 0) return s;
  return `${s}${s.includes("?") ? "&" : "?"}r=${attempt}`;
}

async function fetchAndInstantiateWasm(url, imports, { fetchImpl = globalThis.fetch, retryDelays = RETRY_DELAYS, stallMs = STALL_MS } = {}) {
  let lastError;
  for (let attempt = 0; attempt < retryDelays.length; attempt++) {
    if (attempt > 0) {
      await waitOnline();
      const delay = retryDelays[attempt] ?? 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    }
    const target = retryUrl(url, attempt);
    const controller = new AbortController();
    let stallTimer;
    const disarm = () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };
    const arm = () => {
      disarm();
      if (stallMs > 0) {
        stallTimer = setTimeout(() => {
          controller.abort(new Error(`${target}: stalled after ${stallMs}ms`));
        }, stallMs);
      }
    };
    try {
      arm();
      let progressBc = null;
      try {
        const targetUrl = new URL(target, globalThis.location?.href ?? "https://local.invalid");
        if (!targetUrl.searchParams.has("r") && typeof BroadcastChannel === "function") {
          let lastSwLoaded = 0;
          progressBc = new BroadcastChannel("stillfail-boot-progress");
          progressBc.onmessage = (event) => {
            const data = event?.data;
            if (data && data.url === targetUrl.href && typeof data.loaded === "number" && data.loaded > lastSwLoaded) {
              lastSwLoaded = data.loaded;
              arm();
            }
          };
        }
      } catch {
        progressBc = null;
      }
      let r;
      try {
        r = await fetchImpl(target, { signal: controller.signal });
      } finally {
        try { progressBc?.close(); } catch {}
      }
      if (!r.ok) {
        disarm();
        void r.body?.cancel();
        const err = new Error(`${target}: ${r.status}`);
        err.status = r.status;
        if (!isRetryableStatus(r.status)) throw err;
        lastError = err;
        continue;
      }
      const rawLength = r.headers.has("content-encoding") ? null : r.headers.get("content-length");
      const total = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
      const mime = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const canStream = typeof WebAssembly.instantiateStreaming === "function" && r.body != null && mime === "application/wasm";

      if (!r.body) {
        disarm();
        const buf = await r.arrayBuffer();
        globalThis.__mbBootProgress?.(buf.byteLength, total, "app");
        return (await WebAssembly.instantiate(buf, imports)).instance;
      }

      const reader = r.body.getReader();
      let loaded = 0;
      const stream = new ReadableStream({
        async pull(ctrl) {
          arm();
          try {
            const { done, value } = await reader.read();
            if (done) {
              disarm();
              ctrl.close();
              return;
            }
            loaded += value.byteLength;
            arm();
            globalThis.__mbBootProgress?.(loaded, total, "app");
            ctrl.enqueue(value);
          } catch (err) {
            disarm();
            ctrl.error(err);
          }
        },
        cancel(reason) {
          disarm();
          return reader.cancel(reason);
        },
      });
      const streamResponse = new Response(stream, { status: r.status, statusText: r.statusText, headers: r.headers });

      if (canStream) {
        try {
          return (await WebAssembly.instantiateStreaming(streamResponse, imports)).instance;
        } catch (err) {
          if (err instanceof WebAssembly.LinkError || err instanceof WebAssembly.RuntimeError) {
            void reader.cancel().catch(() => undefined);
            throw err;
          }
          // Only fall back to arrayBuffer on the same response when streaming failed before locking/consuming the body.
          if (!streamResponse.bodyUsed && !streamResponse.body?.locked) {
            const buf = await streamResponse.arrayBuffer();
            return (await WebAssembly.instantiate(buf, imports)).instance;
          }
          void reader.cancel().catch(() => undefined);
          throw err;
        }
      }

      const buf = await streamResponse.arrayBuffer();
      return (await WebAssembly.instantiate(buf, imports)).instance;
    } catch (err) {
      disarm();
      if (err instanceof WebAssembly.LinkError || err instanceof WebAssembly.RuntimeError) throw err;
      if (typeof err?.status === "number" && !isRetryableStatus(err.status)) throw err;
      lastError = err;
      if (attempt === retryDelays.length - 1) throw err;
    }
  }
  throw lastError;
}

/// `load(address)` with the wasm's tries for what may pass (a dropped connection, a busy server).
async function withRetries(url, load, retryDelays = RETRY_DELAYS) {
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      await waitOnline();
      const delay = retryDelays[attempt] ?? 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    }
    try {
      return await load(retryUrl(url, attempt));
    } catch (err) {
      if (attempt >= retryDelays.length - 1 || (typeof err?.status === "number" && !isRetryableStatus(err.status))) throw err;
    }
  }
}

/// Till trying again is worth it: `ms` on, or as the browser comes online, which alone is waited for while it is not;
/// or as `signal` says now.
function worthTrying(ms, signal) {
  return new Promise((resolve) => {
    const hears = typeof addEventListener === "function";
    let timer;
    const finish = () => {
      clearTimeout(timer);
      if (hears) removeEventListener("online", finish);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    if (hears) addEventListener("online", finish);
    signal.addEventListener("abort", finish);
    if (!hears || !isOffline()) timer = setTimeout(finish, ms);
  });
}

function isOffline() {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/// Tells sandboxed viz iframes (`sandbox="allow-scripts"`) when the pointer leaves them onto the parent page or window.
/// Chromium site isolation can omit `pointerleave` inside an opaque-origin OOPIF when the pointer moves straight out.
export function watchSandboxedFrames(doc = globalThis.document) {
  if (!doc || typeof doc.addEventListener !== "function") return () => {};
  const win = doc.defaultView ?? globalThis;
  const openWindows = new Set();
  const isSandboxedFrame = (el) => el?.tagName === "IFRAME" && typeof el.hasAttribute === "function" && el.hasAttribute("sandbox");
  const notifyWindow = (targetWin) => {
    openWindows.delete(targetWin);
    try {
      targetWin?.postMessage({ vizMessage: true, type: "leave" }, "*");
    } catch {}
  };
  const dismissAll = () => {
    for (const targetWin of [...openWindows]) notifyWindow(targetWin);
  };
  const onMessage = (event) => {
    if (!event?.data?.vizMessage || event.data.type !== "tooltip" || !event.source) return;
    if (event.data.open) openWindows.add(event.source);
    else openWindows.delete(event.source);
  };
  const onParentPointer = (event) => {
    if (openWindows.size === 0 || isSandboxedFrame(event.target)) return;
    dismissAll();
  };
  const onOut = (event) => {
    if (event?.pointerType === "touch") return;
    if (isSandboxedFrame(event.target) && event.target.contentWindow) {
      notifyWindow(event.target.contentWindow);
    }
  };
  const onDocLeave = (event) => {
    if (event?.pointerType !== "touch") dismissAll();
  };
  const onBlur = () => {
    const active = doc.activeElement;
    const focusedWin = isSandboxedFrame(active) ? active.contentWindow : null;
    for (const targetWin of [...openWindows]) {
      if (targetWin !== focusedWin) notifyWindow(targetWin);
    }
  };
  win?.addEventListener?.("message", onMessage);
  doc.addEventListener("pointermove", onParentPointer, true);
  doc.addEventListener("pointerover", onParentPointer, true);
  doc.addEventListener("pointerdown", onParentPointer, true);
  doc.addEventListener("pointerout", onOut, true);
  doc.documentElement?.addEventListener("pointerleave", onDocLeave);
  win?.addEventListener?.("blur", onBlur);
  return () => {
    win?.removeEventListener?.("message", onMessage);
    doc.removeEventListener("pointermove", onParentPointer, true);
    doc.removeEventListener("pointerover", onParentPointer, true);
    doc.removeEventListener("pointerdown", onParentPointer, true);
    doc.removeEventListener("pointerout", onOut, true);
    doc.documentElement?.removeEventListener("pointerleave", onDocLeave);
    win?.removeEventListener?.("blur", onBlur);
    openWindows.clear();
  };
}

const PREVIEW_HASH = /* web-preview.mjs */ "";

export function attachPreviewBridge(rt, { wasmUrl, fetchImpl } = {}) {
  // Fetch in the app's origin, never in a service's iframe. The app still assembles
  // the document with its original sandbox, CSP, language and per-page state.
  rt.imports.pion_rt.mb_stillfail_web_preview_want = async () => {
    const name = "preview-viz.txt";
    const host = globalThis.__mbhost;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STALL_MS);
    let bytes = null;
    let stale = false;
    try {
      const url = new URL(name, import.meta.url);
      const build = new URL(wasmUrl ?? import.meta.url, import.meta.url).searchParams.get("b");
      if (build) url.searchParams.set("b", build);
      const response = await (fetchImpl ?? globalThis.fetch)(url.href, {
        mode: "same-origin", redirect: "error", signal: controller.signal,
      });
      if (response.status === 200 && !response.redirected) {
        // An old ?b= can return this release's bytes with no-store. Only use files this tab knows.
        const body = await response.arrayBuffer();
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
        stale = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") !== PREVIEW_HASH;
        if (!stale) bytes = new Uint8Array(body);
      }
    } catch {
      // An empty response releases pending requests and lets the next preview retry.
    } finally {
      clearTimeout(timer);
    }
    host?.post(`asset:${name}`, JSON.stringify(stale), bytes);
  };
}

/// Instantiates `stillfail_web.wasm` (fetched beside this module, or `wasmBytes`) and runs its `main`, the words of the
/// language it opens in fetched at the same time (`words.mjs`; `wordsLang` and `wordsText` where the caller has them).
export async function bootStillfail({ wasmUrl, wasmBytes, wordsUrl, wordsLang, wordsText, pdfWorkerUrl, pdfWasmUrl, beforeRun, perfHooks = {}, print = console.log, eprint = console.error, fetchImpl, retryDelays, stallMs } = {}) {
  const rt = createPionRuntime({ print, println: print, eprintln: eprint });
  const hostBridge = attachHostBridge(rt, perfHooks);
  const words = createWords({
    url: wordsUrl ?? ((lang) => new URL(`./words-${lang}.txt${wasmUrl ? new URL(wasmUrl, import.meta.url).search : ""}`, import.meta.url).href),
    first: wordsLang,
    boot: (url, load) => withRetries(url, load, retryDelays),
    again: retryUrl,
    post: (said) => globalThis.__mbhost?.post("words", JSON.stringify(said)),
    later: worthTrying,
    offline: isOffline,
    fetchImpl,
    stallMs,
  });
  const firstWords = words.begin(wordsText);
  // (awaited below, after the wasm: a failure there first must not leave this one unheard)
  firstWords.catch(() => undefined);
  attachMbcoreBridge(rt, words);
  attachPreviewBridge(rt, { wasmUrl, fetchImpl });
  // (ThreeP's device for the Christmas recap: its `pion_gpu_*` imports there as the module is instantiated, one offscreen
  // WebGL2 context of its own made only as a scene is first drawn, never the host canvas's)
  const gpuBridge = attachGpuBridge(rt);
  if (typeof globalThis.Worker === "function" && globalThis.__mbhost && !globalThis.__mbhost.pdfProvider) {
    const search = wasmUrl ? new URL(wasmUrl, import.meta.url).search : "";
    globalThis.__mbhost.pdfProvider = createPdfProvider({
      workerUrl: pdfWorkerUrl ?? new URL("./pdf_worker.mjs" + search, import.meta.url),
      wasmUrl: pdfWasmUrl ?? new URL("./pdf-worker.wasm" + search, import.meta.url),
    });
  }
  const split = !wasmBytes && globalThis.__mbSplitApp;
  let instance, page;
  if (split) {
    page = await split(rt, hostBridge, globalThis.__mbhost);
    instance = page.instance;
  } else if (wasmBytes) {
    instance = (await WebAssembly.instantiate(wasmBytes, rt.imports)).instance;
  } else {
    const url = wasmUrl ?? new URL("./stillfail_web.wasm", import.meta.url);
    instance = await fetchAndInstantiateWasm(url, rt.imports, { fetchImpl, retryDelays, stallMs });
  }
  await firstWords;
  rt.bindExports(page?.exports ?? instance.exports);
  globalThis.__mbBootChannelDone?.("app");
  const unwatchSandboxed = watchSandboxedFrames();
  if (typeof beforeRun === "function") await beforeRun();
  const run = instance.exports.main ?? instance.exports._start;
  // (through the host bridge's fail-stop, as every call into the instance: a throw out of `main` ends the instance
  // once, stopping its frames and telling the page `invar:fatal`, and still fails this boot for the page to show)
  let failed;
  if (page) failed = await page.start(run);
  else hostBridge.enter(run, 0, 0n);
  failed ??= hostBridge.dead();
  if (failed !== null) {
    unwatchSandboxed();
    gpuBridge.dispose?.();
    throw failed;
  }
  // (the files the page carries, once the app's handlers for them are there: as they arrive, between frames)
  carryAssets();
  return { rt, instance, hostBridge, gpuBridge };
}
