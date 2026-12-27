// Loaded only when the build contains both page modules and the browser supports JSPI.
import { CoreWasmError, instantiateSplitWasm, type SplitReport } from "../core/core-split.ts";
import type { JSPI } from "../core/pion-host.ts";
import { loadHotWasm, loadWasmPart } from "../core/split-fetch.ts";
import { appFile, bootProgress } from "./boot.ts";

type Runtime = { imports: WebAssembly.Imports; rawFree(ptr: number): void };
type Bridge = { enter(fn: Function, ...args: unknown[]): unknown; dead(): unknown };
type Host = {
  stop(): void;
  requestFrame(): void;
  setIdlePrewarm(step: (n: number) => number): void;
};

const js = WebAssembly as unknown as JSPI;

// Invar calls the page synchronously. While JSPI has its stack suspended, further
// input must wait, and a frame requested in the meantime needs a fresh timestamp.
export function pageEntries(rt: Runtime, bridge: Bridge, host: Host, split: Awaited<ReturnType<typeof instantiateSplitWasm>>, fail: () => void) {
  const { instance, installed } = split;
  const queue: (() => unknown)[] = [];
  let busy = false, redraw = false, stopped = false;
  let prewarm = false;

  function schedulePrewarm() {
    if (!prewarm || busy || stopped || bridge.dead()) return;
    const step = instance.exports.web_idle_prewarm;
    if (typeof step !== "function") return;
    prewarm = false;
    // Invar advances n on every call. Register only after the suspended entry has returned.
    host.setIdlePrewarm(n => bridge.enter(step, n) ? 1 : 0);
  }

  function failed(error: unknown) {
    if (stopped) return;
    stopped = true;
    queue.length = 0;
    if (error instanceof CoreWasmError) {
      host.stop();
      fail();
    } else {
      // Async traps use the same fail-stop path as a synchronous throw in Invar.
      bridge.enter(() => { throw error; });
    }
  }

  async function run(first: () => unknown) {
    busy = true;
    try {
      await first();
      for (const next of queue) {
        if (stopped || bridge.dead()) break;
        await next();
      }
      queue.length = 0;
      if (redraw && !stopped && !bridge.dead()) host.requestFrame();
    } catch (error) {
      failed(error);
      return error;
    } finally {
      busy = redraw = false;
      schedulePrewarm();
    }
    return null;
  }

  // web_text and web_key_physical borrow a string. The bridge frees it in a
  // synchronous finally block. Order that free after the call using the string.
  const free = rt.rawFree;
  rt.rawFree = ptr => {
    if (busy) queue.push(() => free(ptr));
    else free(ptr);
  };

  const exports: Record<string, WebAssembly.ExportValue> = {};
  for (const key of Object.keys(instance.exports)) {
    // Binaryen exports internal helpers for the cold module. Only that module needs them.
    if (key.startsWith("__s_") || key === "web_idle_prewarm") continue;
    const fn = instance.exports[key]!;
    if (typeof fn !== "function" || !key.startsWith("web_")) {
      exports[key] = fn;
      continue;
    }
    const call = js.promising(fn as (...args: unknown[]) => unknown);
    exports[key] = (...args: unknown[]) => {
      if (stopped || bridge.dead()) return;
      if (busy) {
        if (key === "web_frame") redraw = true;
        else queue.push(() => installed() ? fn(...args) : call(...args));
      } else if (installed()) {
        return fn(...args);
      } else {
        void run(() => call(...args));
      }
    };
  }

  return {
    instance, exports,
    deferIfBusy(callback: () => void) {
      if (busy) queue.push(callback);
      return busy;
    },
    start: (main: () => unknown) => run(() => bridge.enter(js.promising(main), 0, 0n)),
    warm: () => split.warm().then(() => {
      prewarm = installed();
      schedulePrewarm();
    }).catch(failed),
  };
}

export function prepareSplitApp(fail: () => void, report: SplitReport) {
  const hot = loadHotWasm(appFile("stillfail_web.hot.wasm"), report, {
    onProgress: (loaded, total) => bootProgress(loaded, total, "app"),
  });
  hot.catch(() => undefined); // The host scripts may still be loading.
  let page: ReturnType<typeof pageEntries> | undefined;
  return {
    async load(rt: Runtime, bridge: Bridge, host: Host) {
      try {
        const split = await instantiateSplitWasm(await hot, rt.imports, js, () => loadWasmPart(appFile("stillfail_web.cold.wasm")), report);
        return page = pageEntries(rt, bridge, host, split, fail);
      } catch (error) {
        host.stop();
        fail();
        throw error;
      }
    },
    deferIfBusy(callback: () => void) { return page?.deferIfBusy(callback); },
    warm() { void page?.warm(); },
  };
}
