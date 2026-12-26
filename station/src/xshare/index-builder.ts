import { MbBackfill } from "../read/mb-reader.ts";
import { log } from "../ops/log.ts";
import { releaseStoppedBackfill } from "../store/backfill.ts";
import { chatShareIndexReady, hasChatShareIndex, refreshChatShareIndex, SHARE_MANY } from "../store/chat-share-index.ts";
import type { Store } from "../store/store.ts";

/// Sharing continues to answer the old way while the preceding station is up or a worker prepares its old grants.
export class ChatShareIndexBuilder {
  private pending: Promise<boolean> | null = null;
  private worker: MbBackfill | null = null;
  private stopped = false;
  private closing: Promise<void> | null = null;
  private previousState: "pending" | "ready" | "failed" = "pending";
  private readonly cancelled = Promise.withResolvers<boolean>();
  private readonly previous: Promise<boolean>;
  private readonly store: Store;
  private readonly binary: string | undefined;

  constructor(store: Store, previous: Promise<void>, binary?: string) {
    this.store = store;
    this.binary = binary;
    this.previous = previous.then(() => {
      this.previousState = "ready";
      return true;
    }, (error) => {
      this.previousState = "failed";
      if (!this.stopped) {
        log.warn("xshare", "could not wait for the previous station before preparing shares", { error: error instanceof Error ? error.message : String(error) });
      }
      return false;
    });
  }

  request(): void {
    if (this.stopped || this.pending !== null || this.previousState === "failed") return;
    try {
      if (chatShareIndexReady(this.store.db)) return;
      // A few shares are cheaper to read directly. Do not install anything until the table grows past this probe.
      if (!hasChatShareIndex(this.store.db) && this.store.db.prepare(SHARE_MANY).get() === undefined) return;
    } catch (error) {
      log.warn("xshare", "the share lookup could not be checked", { error: (error as Error).message });
      return;
    }
    const work = (async () => {
      if (this.previousState === "pending") {
        if (!await Promise.race([this.previous, this.cancelled.promise]) || this.stopped) return false;
      } else if (this.previousState !== "ready" || this.stopped) {
        return false;
      }
      return this.runWorker();
    })().catch((error) => {
      log.warn("xshare", "the share lookup could not be prepared", { error: (error as Error).message });
      return false;
    }).finally(() => { if (this.pending === work) this.pending = null; });
    this.pending = work;
  }

  async settled(): Promise<void> { await this.pending; }

  private runWorker(): Promise<boolean> {
    const path = this.store.db.location();
    if (path === null) {
      log.warn("xshare", "the share lookup's backfill requires a file-backed store");
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      // (by the reader's builder, stillfail-pion: `MbBackfill`)
      let worker: MbBackfill;
      try {
        worker = new MbBackfill(this.binary, ["--builder", "session-backfill", "--db", path], this.store.backfillPriority, 20);
      }
      catch (error) { log.warn("xshare", "the share worker could not start", { error: (error as Error).message }); resolve(false); return; }
      const owner = worker.threadId;
      let done = false;
      let terminating = false;
      this.worker = worker;
      worker.unref();
      worker.on("message", (result: { done: boolean; error?: string }) => {
        if (terminating) return;
        if (result.error) {
          terminating = true;
          done = false;
          log.warn("xshare", "a share batch stopped", { error: result.error });
          void worker.terminate();
        } else if (result.done || this.stopped) {
          terminating = true;
          done = result.done && !this.stopped;
          void worker.terminate();
        } else worker.postMessage({ kind: "chat-share" });
      });
      worker.on("error", (error) => log.warn("xshare", "the share worker failed", { error: error.message }));
      worker.once("exit", (code) => {
        releaseStoppedBackfill(this.store.backfillPriority, owner);
        if (this.worker === worker) this.worker = null;
        if (done && !this.stopped) {
          try { done = refreshChatShareIndex(this.store.db); }
          catch (error) { done = false; log.warn("xshare", "the prepared share lookup could not be found", { error: (error as Error).message }); }
        }
        if (!done && !this.stopped) log.warn("xshare", "the share worker stopped before finishing", { code });
        resolve(done && !this.stopped);
      });
      worker.postMessage({ kind: "chat-share" });
    });
  }

  close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    this.stopped = true;
    this.cancelled.resolve(false);
    this.closing = (async () => {
      const worker = this.worker;
      if (worker !== null) await worker.terminate().catch(() => {});
      await this.pending;
    })();
    return this.closing;
  }
}
