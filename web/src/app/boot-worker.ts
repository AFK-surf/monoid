// Only the worker that holds the core lock downloads core.wasm. Start it while the page fetches core.ts.
// A fetch preload on the page can download the same file a second time, even with the same URL.
import { BETA } from "../channel.ts";
import { BUILT_AT } from "../core/built.ts";
import { workerPage } from "../core/worker-page.ts";
import { bootProgress } from "./boot.ts";

type Listener = { message(data: unknown): void; ready(): void };
export type PageWorker = ReturnType<typeof workerPage>;

function openWorker(listener: Listener): PageWorker {
  const name = `stillfail-core-${BUILT_AT}${BETA ? "-test" : ""}`;
  const worker = new Worker(new URL("../core/worker.ts", import.meta.url), { type: "module", name });
  worker.onerror = (event) => listener.message({ fatal: event.message || "the core's worker failed" });
  return workerPage(
    worker,
    (data) => listener.message(data),
    (loaded, total) => bootProgress(loaded, total, "core"),
    () => listener.ready(),
  );
}

let pending: { take(listener: Listener): PageWorker; cancel(): void } | undefined;

/** Answer lock probes and report progress immediately. Keep the other events in order until core.ts takes the worker. */
export function preloadWorker(): void {
  if (pending) return;
  const queue: ((to: Listener) => void)[] = [];
  const listener: Listener = {
    message: (data) => queue.push((to) => to.message(data)),
    ready: () => queue.push((to) => to.ready()),
  };
  const worker = openWorker(listener);
  const events = new AbortController();
  const { signal } = events;
  addEventListener("pagehide", cancelWorkerPreload, { signal });
  document.addEventListener("freeze", cancelWorkerPreload, { signal });
  pending = {
    take(to) {
      events.abort();
      // CoreWorker.start sets its current worker after the factory returns, before the next worker event.
      queueMicrotask(() => {
        Object.assign(listener, to);
        for (const send of queue) send(to);
      });
      return worker;
    },
    cancel() {
      events.abort();
      worker.terminate();
    },
  };
}

export function cancelWorkerPreload(): void {
  pending?.cancel();
  pending = undefined;
}

export function takeWorker(listener: Listener): PageWorker {
  const early = pending;
  pending = undefined;
  return early ? early.take(listener) : openWorker(listener);
}
