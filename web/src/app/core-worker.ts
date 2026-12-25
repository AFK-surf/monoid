// The page's core worker (src/core/worker.ts) as the app's page keeps it (src/app/core.ts): one at a time, handed the
// accounts the sign-in page left (handover.ts) as it starts. One that ends (its `fatal`, or it fails to load or run)
// is let go of at once, whether or not the host was there yet to hear it, so the app's next `start` makes another
// (handed the accounts again) rather than talking to one that is gone; and the handover's wait ends with it. A core
// that is another now (`rejoin`: another tab's worker took it over, or the page came back from the back/forward cache)
// is handed the accounts still waiting again. A frozen page ends its worker but keeps the handover until it returns.
import { HANDOVER, Handover } from "./handover.ts";

/** What of a Worker this keeps to. */
export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
}

export class CoreWorker<W extends WorkerLike> {
  #current: W | null = null;
  #make: (() => W) | null = null;
  #deferredStart = false;
  #suspended = false;
  #handover = new Handover();
  #readyResolve: (() => void) | null = null;
  #isReady = false;
  #readyListeners = new Set<() => void>();
  /** The handover to the worker last started, answered or not: what the app's script waits for. */
  handOver: Promise<void> = Promise.resolve();
  /** Wait for the worker to signal ready or end, so the app can restart one that failed. */
  ready: Promise<void> = Promise.resolve();

  /** Whether a live current worker has signalled ready (`markReady` or `rejoin === true`). */
  get isReady(): boolean {
    return this.#isReady && this.#current !== null;
  }

  /** Subscribe to live worker ready transitions (called synchronously if already ready when `cb` runs on next transition). */
  onReady(cb: () => void): () => void {
    this.#readyListeners.add(cb);
    return () => {
      this.#readyListeners.delete(cb);
    };
  }

  /** The worker running, if one is. */
  get current(): W | null {
    return this.#current;
  }

  #ensurePendingReady(): void {
    if (this.#readyResolve !== null) return;
    this.#isReady = false;
    this.ready = new Promise<void>((resolve) => {
      this.#readyResolve = resolve;
    });
  }

  /** Start once while the page can run and hand the worker the accounts. */
  start(make: () => W): W | null {
    if (this.#current) return null;
    if (this.#suspended) {
      if (!this.#make) {
        this.#make = make;
        this.#deferredStart = true;
        this.#ensurePendingReady();
      }
      return null;
    }
    const w = make();
    this.#make = make;
    this.#deferredStart = false;
    this.#current = w;
    this.#isReady = false;
    this.ready = new Promise<void>((resolve) => {
      this.#readyResolve = resolve;
    });
    try {
      this.handOver = this.#handover.start((m) => w.postMessage(m));
    } catch (error) {
      this.#end();
      throw error;
    }
    return w;
  }

  /** Mark the current worker ready once its core is up (or followed another tab's leader). */
  markReady(from: W): void {
    if (from === this.#current) {
      this.#resolveReady();
      this.#markLiveReady();
    }
  }

  /** Release the worker and its open files. Keep the same wait for any accounts still in transit. */
  suspend(): void {
    this.#suspended = true;
    this.#isReady = false;
    const w = this.#current;
    this.#current = null;
    w?.terminate();
  }

  #rejoinSeq = 0;
  #nextRejoinId(): string {
    return `r-${++this.#rejoinSeq}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  resume(rejoin: (rejoinId: string) => void): void {
    if (!this.#suspended) return;
    this.#suspended = false;
    const deferred = this.#deferredStart;
    this.#deferredStart = false;
    if (!this.#make) return;
    this.#ensurePendingReady();
    try {
      const w = this.#make();
      this.#current = w;
      const id = this.#nextRejoinId();
      rejoin(id);
      if (deferred) {
        if (this.#current === w) {
          w.postMessage({ join: true, rejoinId: id });
          this.handOver = this.#handover.start((m) => w.postMessage(m));
        }
      } else {
        this.rejoined(id);
      }
    } catch (error) {
      this.#end();
      throw error;
    }
  }

  /** Keep old workers' messages and handover answers out of the app. */
  heard(data: unknown, from: W): boolean {
    if (from !== this.#current) return true;
    if (typeof data !== "object" || data === null) return false;
    const d = data as { id?: unknown; error?: unknown; fatal?: unknown; rejoin?: unknown };
    if (d.id === HANDOVER) {
      this.#handover.answered(d.error !== undefined);
      return true;
    }
    if (d.fatal !== undefined) this.ended(from);
    if (d.rejoin === true && from === this.#current) {
      this.#resolveReady();
      this.#handover.rejoin((m) => from.postMessage(m));
      this.#markLiveReady();
    }
    return false;
  }

  /** Worker `w` ended (its `fatal`, an error loading or running it): let go of. */
  ended(w: W): void {
    if (this.#current === w) this.#end();
  }

  #resolveReady(): void {
    const resolve = this.#readyResolve;
    this.#readyResolve = null;
    resolve?.();
  }

  #markLiveReady(): void {
    if (this.#isReady) return;
    this.#isReady = true;
    for (const cb of [...this.#readyListeners]) {
      try {
        cb();
      } catch {
        // Isolate subscriber failures so other readiness listeners still run.
      }
    }
  }

  #end(): void {
    this.#isReady = false;
    const w = this.#current;
    this.#current = null;
    this.#make = null;
    this.#deferredStart = false;
    w?.terminate();
    this.#handover.gone();
    this.#resolveReady();
  }

  /** The page's core asked again (shown again from the back/forward cache): reconnect and hand any waiting accounts again. */
  rejoined(rejoinId?: string): void {
    const w = this.#current;
    if (w) {
      w.postMessage(rejoinId ? { join: true, rejoinId } : { join: true });
      this.#handover.rejoin((m) => w.postMessage(m));
    }
  }

  /** Stopped by the app: said goodbye to, ended, let go of. */
  stop(): void {
    this.#current?.postMessage({ bye: true });
    this.#end();
  }
}
