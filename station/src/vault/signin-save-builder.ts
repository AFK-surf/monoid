import type { DatabaseSync } from "node:sqlite";
import { type BackfillOptions, MbBackfill } from "../read/mb-reader.ts";
import { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { releaseStoppedBackfill } from "../store/backfill.ts";
import { forgetSigninSave, installSigninSaveIndex, nextPendingSigninSave, queueSigninSave, signinForSave, signinSaveComplete, type PendingSigninSave } from "./signin-save-index.ts";

/// Older undecided saves are indexed only when needed. The queue survives a restart while an old session is indexed.
export class SigninSaveBuilder {
  readonly #db: DatabaseSync;
  readonly #path: string | null;
  readonly #options: BackfillOptions;
  readonly #answer: (pending: PendingSigninSave, body: string | null) => void;
  readonly #binary: string | undefined;
  readonly #timers = new Fibers("signin save index");
  readonly #terminating = new Set<Promise<void>>();
  #worker: MbBackfill | null = null;
  #current: string | null = null;
  #last: string | null = null;
  #closed = false;
  #closing: Promise<void> | null = null;
  #previousReady = false;
  #previousWaiting = false;
  #previousFailed = false;
  #timer: (() => void) | null = null;
  #retryMs = 250;

  constructor(db: DatabaseSync, answer: (pending: PendingSigninSave, body: string | null) => void,
    options: BackfillOptions = {}, binary?: string) {
    this.#db = db; this.#path = db.location(); this.#answer = answer; this.#options = options; this.#binary = binary;
    installSigninSaveIndex(db);
    this.#pump();
  }

  lookup(session: string, save: string): string | null { return signinForSave(this.#db, session, save); }

  /// An already covered session cannot contain an older matching ask. No work for ordinary non-sign-in saves.
  wait(session: string, save: string, status: string): void {
    if (this.#closed || signinSaveComplete(this.#db, session)) return;
    queueSigninSave(this.#db, session, save, status);
    this.#pump();
  }

  forget(session: string, save: string, status: string): void { forgetSigninSave(this.#db, session, save, status); }

  #schedule(ms: number): void {
    if (this.#closed || this.#timer !== null) return;
    this.#timer = this.#timers.after(ms, () => { this.#timer = null; this.#pump(); });
  }

  #retireWorker(worker: MbBackfill): Promise<void> {
    let done!: Promise<void>;
    done = worker.terminate().then(() => undefined, () => undefined).finally(() => {
      this.#terminating.delete(done);
      if (!this.#closed && this.#terminating.size === 0) this.#pump();
    });
    this.#terminating.add(done);
    return done;
  }

  #pump(): void {
    if (this.#closed || this.#current !== null || this.#timer !== null || this.#previousFailed) return;
    const pending = nextPendingSigninSave(this.#db, this.#last);
    if (pending === null) {
      if (this.#worker !== null) { const worker = this.#worker; this.#worker = null; void this.#retireWorker(worker); }
      return;
    }
    if (!this.#previousReady) {
      if (this.#previousWaiting) return;
      this.#previousWaiting = true;
      void (this.#options.previousGone ?? Promise.resolve()).then(() => {
        this.#previousReady = true; this.#previousWaiting = false;
        if (!this.#closed) this.#pump();
      }, (error) => {
        this.#previousWaiting = false;
        this.#previousFailed = true;
        if (!this.#closed) {
          log.warn("signin", "the previous station did not finish", { error: error instanceof Error ? error.message : String(error) });
        }
      });
      return;
    }
    if (signinSaveComplete(this.#db, pending.session)) {
      this.#last = pending.session;
      try {
        this.#answer(pending, this.lookup(pending.session, pending.save));
        // Do not drop a newer decision if one arrived while the answer was being told.
        forgetSigninSave(this.#db, pending.session, pending.save, pending.status);
        this.#retryMs = 250;
        this.#schedule(0);
      } catch (error) {
        log.warn("signin", "an older sign-in decision could not be told", { error: (error as Error).message });
        this.#schedule(this.#retryMs);
        this.#retryMs = Math.min(this.#retryMs * 2, 30_000);
      }
      return;
    }
    if (this.#path === null) {
      // (left queued: no step in TypeScript to fall back to)
      log.warn("signin", "signin-save backfill requires a file-backed store");
      return;
    }
    if (this.#worker === null) {
      if (this.#terminating.size > 0) return;
      // (by the reader's builder, stillfail-pion: `MbBackfill`)
      let worker: MbBackfill;
      try {
        worker = new MbBackfill(this.#binary, ["--builder", "signin-save", "--db", this.#path], this.#options.priority, 20);
      }
      catch (error) {
        log.warn("signin", "the sign-in index worker could not start", { error: (error as Error).message });
        this.#schedule(this.#retryMs); this.#retryMs = Math.min(this.#retryMs * 2, 30_000); return;
      }
      const owner = worker.threadId;
      this.#worker = worker;
      worker.unref();
      worker.on("message", (result: { done: boolean; error?: string }) => {
        if (this.#closed || this.#worker !== worker) return;
        this.#current = null;
        if (result.error) {
          this.#worker = null;
          log.warn("signin", "an older sign-in index batch stopped", { error: result.error });
          void this.#retireWorker(worker);
          if (nextPendingSigninSave(this.#db, null) !== null) {
            this.#schedule(this.#retryMs);
            this.#retryMs = Math.min(this.#retryMs * 2, 30_000);
          }
        } else { this.#retryMs = 250; this.#pump(); }
      });
      worker.on("error", (error) => log.warn("signin", "the sign-in index worker failed", { error: error.message }));
      worker.once("exit", () => {
        releaseStoppedBackfill(this.#options.priority, owner);
        if (this.#worker !== worker) return;
        this.#worker = null; this.#current = null;
        if (!this.#closed && nextPendingSigninSave(this.#db, null) !== null) {
          this.#schedule(this.#retryMs);
          this.#retryMs = Math.min(this.#retryMs * 2, 30_000);
        }
      });
    }
    this.#last = pending.session;
    this.#current = pending.session;
    this.#worker.postMessage(pending.session);
  }

  close(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    this.#closed = true;
    this.#timer?.(); this.#timer = null;
    const worker = this.#worker; this.#worker = null; this.#current = null;
    if (worker !== null) void this.#retireWorker(worker);
    this.#closing = (async () => {
      await Promise.all([...this.#terminating]);
      await this.#timers.close();
    })();
    return this.#closing;
  }
}
