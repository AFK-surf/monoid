// Automatic Monoid Garden chat syncing scheduler, HTTP client, streaming `/raw` adopt,
// and 3-way monotonic prefix merge for the Node station.
// 1:1 parity with `pion/station-host/host_upkeep/src/garden_chat_sync.pion`.
import { join } from "node:path";
import type { CloudGarden } from "../cloud/state.ts";
import { typeOf } from "../drive/drive.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { StoreChange } from "../store/rows.ts";
import { type SaidFile, chatFileUri, readChatFile, saidFiles, uploadTimeoutMs } from "./chat-files.ts";
import {
  type AdoptAccumulator,
  type CursorWatermark,
  type EntryLike,
  type LetterLike,
  MAX_RECORD_BYTES,
  OUTBOX_MAX_BYTES,
  RAW_ADOPT_MAX_BYTES,
  SEGMENT_TARGET_BYTES,
  createAdoptState,
  finalizeAdoptState,
  foldAdoptNdjson,
  frameSegments,
  idempotencyKeyOf,
  isSkippedWorkspace,
  monoidEntry,
  monoidLetter,
  monoidMetaWireAndHash,
  monoidTurn,
  parsePendingState,
  parseRawPageJson,
  serializePendingState,
  targetKeyOf,
  threadAddress,
} from "./chat-records.ts";
import {
  GardenChatStore,
  type RuntimeRow,
  type TargetRow,
  type ThreadCursorRow,
  type ThreadRow,
  emptyCursor,
} from "./chat-store.ts";

const DEFAULT_DEBOUNCE_MS = 2_000;
const DEFAULT_BACKFILL_DELAY_MS = 100;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const BASE_RETRY_MS = 2_000;
const MAX_RETRY_MS = 300_000;
const MAX_SERVER_RETRY_AFTER_MS = 86_400_000;
const AUTH_MIN_PAUSE_MS = 60_000;
const QUARANTINE_MS = 3_600_000;
const OUTBOX_FULL_RETRY_MS = 2_000;
const STREAM_PAGE_LIMIT = 200;
const RAW_ADOPT_PAGE_LIMIT = 100;
const BACKFILL_BATCH_SIZE = 64;
const MAX_DIRTY_PER_ROUND = 8;

const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export interface GardenChatSyncClock {
  now(): number;
}

export type GardenChatSyncSchedule = (ms: number, fn: () => void) => () => void;

export interface GardenChatSyncOptions {
  storePath?: string;
  clock?: GardenChatSyncClock;
  schedule?: GardenChatSyncSchedule;
  fetchImpl?: typeof fetch;
  isMemoryPressed?: () => boolean;
  debounceMs?: number;
  backfillDelayMs?: number;
  segmentTargetBytes?: number;
  maxRecordBytes?: number;
  outboxMaxBytes?: number;
  rawAdoptMaxBytes?: number;
  requestTimeoutMs?: number;
}

type SyncStep = "settled" | "more" | "deferred";

interface AdoptSession {
  chatId: string;
  visibility: string;
  segCount: number;
  acc: AdoptAccumulator;
  nextAfterSeq: number;
  curLimit: number;
  verifyingTurns: boolean;
  verifyAfterSeq: number;
  verifyMatchedSeq: number;
}

/** How far a thread's files are in Garden chat `chatId`: another chat's says nothing of it. */
interface FileProgress {
  chatId: string;
  /** The `uri`s this chat was told of since its cursor's file marks last moved past them. */
  told: Set<string>;
  /** The chat takes no files (an older Garden's), or one could not be read: left alone until the station starts again. */
  held: boolean;
}

interface ActiveBinding {
  ws: string;
  garden: CloudGarden;
  targetKey: string;
  /** Where the workspace's chats have their pages (`<origin>/o/<ws>/<station>/`), "" where they have none. */
  pageBase: string;
  pausedUntil: number;
  pausedFailures: number;
  authPausedToken: string | null;
  needsTargetUpsert: boolean;
  resetBackfillOnUpsert: boolean;
  backfillBuf: number[];
  adoptSessions: Map<number, AdoptSession>;
  adoptLimits: Map<number, number>;
  files: Map<number, FileProgress>;
  abort: AbortController;
}

interface TimedItem {
  effAt: number;
  rawAt: number;
  kind: "entry" | "letter" | "turn";
  n: number;
  turnSeq: number;
  turnId: string;
  lines: string[];
}

function retryAfterMs(res: Response): number {
  const raw = res.headers.get("retry-after");
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(MAX_SERVER_RETRY_AFTER_MS, Math.round(secs * 1000));
  }
  return 0;
}

function hasWatermarks(c: CursorWatermark): boolean {
  return (
    c.entry_n > 0 ||
    c.letter_n > 0 ||
    c.turn_at > 0 ||
    c.turn_seq > 0 ||
    c.turn_hist_ceiling > 0 ||
    c.meta_hash !== "" ||
    c.links_hash !== "" ||
    c.meta_seq > 0
  );
}

function backoffMs(failures: number): number {
  const exp = Math.max(0, failures - 1);
  return Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(exp, 10));
}

function isTargetLevelStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

export class GardenChatSync {
  readonly #data: string;
  readonly #store: GardenChatStore;
  readonly #clock: GardenChatSyncClock;
  readonly #schedule: GardenChatSyncSchedule;
  readonly #fetch: typeof fetch;
  readonly #isMemoryPressed: () => boolean;
  readonly #debounceMs: number;
  readonly #backfillDelayMs: number;
  readonly #segmentTargetBytes: number;
  readonly #maxRecordBytes: number;
  readonly #outboxMaxBytes: number;
  readonly #rawAdoptMaxBytes: number;
  readonly #requestTimeoutMs: number;

  #homeWs = "";
  #turnsReady = false;
  #bindings = new Map<string, ActiveBinding>();
  #dirtyThreads = new Set<number>();
  #dirtySessions = new Set<string>();
  #movedThreads = new Set<number>();
  #movedSessions = new Set<string>();
  #backfillPausedUntil = 0;
  #localDbBackoffUntil = 0;
  #retryRrIdx = 0;
  #backfillRrIdx = 0;

  #started = false;
  #stopped = false;
  #running: Promise<void> | null = null;
  #pendingWake = false;
  #cancelTimer: (() => void) | null = null;
  #timerDueAt = 0;

  constructor(data: string, opts: GardenChatSyncOptions = {}) {
    this.#data = data;
    this.#store = new GardenChatStore(data, opts.storePath ?? join(data, "stillfail.db"));
    this.#clock = opts.clock ?? wall;
    this.#schedule = opts.schedule ?? ((ms, fn) => wall.after(ms, fn));
    this.#fetch = opts.fetchImpl ?? globalThis.fetch;
    this.#isMemoryPressed = opts.isMemoryPressed ?? (() => false);
    this.#debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.#backfillDelayMs = opts.backfillDelayMs ?? DEFAULT_BACKFILL_DELAY_MS;
    this.#segmentTargetBytes = opts.segmentTargetBytes ?? SEGMENT_TARGET_BYTES;
    this.#maxRecordBytes = opts.maxRecordBytes ?? MAX_RECORD_BYTES;
    this.#outboxMaxBytes = opts.outboxMaxBytes ?? OUTBOX_MAX_BYTES;
    this.#rawAdoptMaxBytes = opts.rawAdoptMaxBytes ?? RAW_ADOPT_MAX_BYTES;
    this.#requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  start(): void {
    if (this.#stopped) return;
    this.#started = true;
    if (this.#bindings.size > 0) this.#armTimer(this.#backfillDelayMs);
    else if (this.#hasPendingMoved()) this.#armTimer(0);
  }

  /** Synchronously updates active `(workspace -> CloudGarden)` bindings and aborts removed/replaced targets. */
  syncBindings(homeWs: string, bindings: ReadonlyMap<string, CloudGarden>, pageBase: (ws: string) => string = () => ""): void {
    if (this.#stopped) return;
    this.#homeWs = homeWs;
    const next = new Map<string, ActiveBinding>();
    let resumedOrAdded = false;

    for (const [ws, g] of bindings) {
      if (isSkippedWorkspace(ws)) continue;
      const targetKey = targetKeyOf(ws, g.origin, g.tenant_slug, g.handle);
      const base = pageBase(ws);
      const prev = this.#bindings.get(ws);
      if (prev !== undefined && prev.targetKey === targetKey) {
        const tokenChanged = prev.garden.token !== g.token;
        if (g.files === true && prev.garden.files !== true) {
          prev.needsTargetUpsert = true;
          prev.resetBackfillOnUpsert = true;
          resumedOrAdded = true;
        }
        prev.garden = g;
        // Every chat is read again, for its files as its workspace gives them (above) or to name its page. Pages not known for now leave the ones named.
        if (base !== "" && prev.pageBase !== base) {
          prev.pageBase = base;
          prev.needsTargetUpsert = true;
          prev.resetBackfillOnUpsert = true;
          resumedOrAdded = true;
        }
        // Token rotation clears 401/403 pause immediately without resetting backfill_done.
        if (tokenChanged && prev.authPausedToken !== null) {
          prev.authPausedToken = null;
          prev.pausedUntil = 0;
          prev.pausedFailures = 0;
          resumedOrAdded = true;
        }
        next.set(ws, prev);
      } else {
        if (prev !== undefined) prev.abort.abort();
        next.set(ws, {
          ws,
          garden: g,
          targetKey,
          pageBase: base,
          pausedUntil: 0,
          pausedFailures: 0,
          authPausedToken: null,
          needsTargetUpsert: true,
          resetBackfillOnUpsert: true,
          backfillBuf: [],
          adoptSessions: new Map(),
          adoptLimits: new Map(),
          files: new Map(),
          abort: new AbortController(),
        });
        resumedOrAdded = true;
      }
    }

    for (const [ws, prev] of this.#bindings) {
      if (!next.has(ws)) prev.abort.abort();
    }
    this.#bindings = next;

    if (this.#bindings.size === 0) {
      this.#dirtyThreads.clear();
      this.#dirtySessions.clear();
      this.#turnsReady = false;
      this.#clearTimer();
      if (this.#hasPendingMoved()) this.#armTimer(0);
      return;
    }
    if (this.#store.hasStateDb) {
      try {
        this.#flushPendingTargetUpserts();
      } catch (err) {
        log.warn("garden-chat", "target upsert failed during syncBindings", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (this.#started && (resumedOrAdded || this.#hasBackfillPending())) {
      this.#armTimer(this.#backfillDelayMs);
    }
  }

  markThreadDirty(threadId: number): void {
    if (this.#stopped || this.#bindings.size === 0 || !Number.isInteger(threadId) || threadId <= 0) return;
    this.#dirtyThreads.add(threadId);
    if (this.#started) this.#armTimer(this.#debounceMs);
  }

  markSessionDirty(sessionKey: string): void {
    if (this.#stopped || this.#bindings.size === 0 || sessionKey === "") return;
    this.#dirtySessions.add(sessionKey);
    if (this.#started) this.#armTimer(this.#debounceMs);
  }

  /** Maps a `StoreChange` to dirty or cross-station-moved invalidation marks (non-blocking). */
  markChange(change: StoreChange): void {
    if (this.#stopped) return;
    switch (change.type) {
      case "thread":
      case "letters":
        this.markThreadDirty(change.id);
        return;
      case "session":
      case "conversation":
        this.markSessionDirty(change.key);
        return;
      case "chatMark":
        if (change.thread !== null) this.markThreadDirty(change.thread);
        else this.markSessionDirty(change.session);
        return;
      case "moved":
        if (change.thread !== null) {
          this.#movedThreads.add(change.thread);
          this.markThreadDirty(change.thread);
        } else {
          this.#movedSessions.add(change.key);
          this.markSessionDirty(change.key);
        }
        if (this.#bindings.size === 0) this.#armTimer(0);
        return;
      case "threadRemoved":
        this.#dirtyThreads.delete(change.id);
        this.#movedThreads.delete(change.id);
        return;
      case "sessionRemoved":
        this.#dirtySessions.delete(change.key);
        this.#movedSessions.delete(change.key);
        return;
      default:
        return;
    }
  }

  async flushNow(): Promise<void> {
    if (this.#stopped) return;
    this.#clearTimer();
    if (this.#running !== null) {
      this.#pendingWake = true;
      await this.#running;
      return;
    }
    const task = this.#drainLoop();
    this.#running = task;
    try {
      await task;
    } finally {
      this.#running = null;
      if (this.#pendingWake && !this.#stopped && (this.#bindings.size > 0 || this.#hasPendingMoved())) {
        this.#pendingWake = false;
        this.#armTimer(0);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#clearTimer();
    for (const b of this.#bindings.values()) b.abort.abort();
    this.#bindings.clear();
    if (this.#running !== null) await this.#running.catch(() => {});
    this.#turnsReady = false;
    this.#store.close();
  }

  getTarget(targetKey: string): TargetRow | null {
    return this.#store.getTarget(targetKey);
  }

  getCursor(targetKey: string, threadId: number): ThreadCursorRow | null {
    return this.#store.getCursor(targetKey, threadId);
  }

  #hasPendingMoved(): boolean {
    return this.#movedThreads.size > 0 || this.#movedSessions.size > 0;
  }

  #clearTimer(): void {
    if (this.#cancelTimer !== null) {
      this.#cancelTimer();
      this.#cancelTimer = null;
    }
    this.#timerDueAt = 0;
  }

  #armTimer(delayMs: number): void {
    if (this.#stopped || (this.#bindings.size === 0 && !this.#hasPendingMoved())) return;
    const due = this.#clock.now() + Math.max(0, delayMs);
    if (this.#cancelTimer !== null && this.#timerDueAt <= due) return;
    this.#clearTimer();
    this.#timerDueAt = due;
    this.#cancelTimer = this.#schedule(Math.max(0, delayMs), () => {
      this.#cancelTimer = null;
      this.#timerDueAt = 0;
      void this.#onTimer();
    });
  }

  async #onTimer(): Promise<void> {
    if (this.#stopped || (this.#bindings.size === 0 && !this.#hasPendingMoved())) return;
    try {
      await this.flushNow();
    } catch (err) {
      this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
      log.warn("garden-chat", "sync flush failed", { error: err instanceof Error ? err.message : String(err) });
    }
    this.#scheduleNext();
  }

  #scheduleNext(): void {
    if (this.#stopped) return;
    const now = this.#clock.now();
    if (this.#bindings.size === 0) {
      if (!this.#hasPendingMoved()) return;
      this.#armTimer(this.#localDbBackoffUntil > now ? this.#localDbBackoffUntil - now : 0);
      return;
    }
    if (!this.#started) return;
    if (this.#localDbBackoffUntil > now) {
      this.#armTimer(this.#localDbBackoffUntil - now);
      return;
    }
    let best: number | null = null;
    const consider = (at: number) => {
      if (best === null || at < best) best = at;
    };
    if (this.#backfillPausedUntil > now) consider(this.#backfillPausedUntil);
    if (
      this.#dirtyThreads.size > 0 ||
      this.#dirtySessions.size > 0 ||
      this.#movedThreads.size > 0 ||
      this.#movedSessions.size > 0
    ) {
      consider(now + this.#debounceMs);
    }
    for (const b of this.#bindings.values()) {
      if (this.#isPaused(b, now)) {
        consider(b.pausedUntil);
        continue;
      }
      try {
        const nextRetry = this.#store.earliestRetryAt(b.targetKey);
        if (nextRetry !== null) consider(nextRetry);
        const t = this.#store.getTarget(b.targetKey);
        if (!t || t.backfill_done === 0) {
          consider(now + (this.#isMemoryPressed() ? BASE_RETRY_MS : this.#backfillDelayMs));
        }
      } catch {
        consider(now + BASE_RETRY_MS);
      }
    }
    if (best !== null) this.#armTimer(Math.max(0, best - now));
  }

  #flushPendingTargetUpserts(): void {
    const now = this.#clock.now();
    for (const b of this.#bindings.values()) {
      if (!b.needsTargetUpsert) continue;
      this.#store.upsertTarget(b.targetKey, b.ws, b.garden, now, b.resetBackfillOnUpsert);
      b.needsTargetUpsert = false;
      b.resetBackfillOnUpsert = false;
      b.backfillBuf = [];
    }
  }

  #isPaused(b: ActiveBinding, now: number): boolean {
    if (b.pausedUntil <= 0) return false;
    if (now < b.pausedUntil) return true;
    b.pausedUntil = 0;
    return false;
  }

  #clearTargetPause(b: ActiveBinding): void {
    b.pausedUntil = 0;
    b.pausedFailures = 0;
    b.authPausedToken = null;
  }

  #pauseTarget(b: ActiveBinding, token: string, status: number | null, retryAfter: number): void {
    b.pausedFailures += 1;
    let delay = Math.max(backoffMs(b.pausedFailures), retryAfter);
    if (status === 401 || status === 403) {
      delay = Math.max(delay, AUTH_MIN_PAUSE_MS);
      b.authPausedToken = token;
    }
    b.pausedUntil = this.#clock.now() + delay;
  }

  #hasBackfillPending(): boolean {
    if (!this.#store.hasStateDb) return this.#bindings.size > 0;
    const now = this.#clock.now();
    for (const b of this.#bindings.values()) {
      if (this.#isPaused(b, now)) continue;
      const t = this.#store.getTarget(b.targetKey);
      if (!t || t.backfill_done === 0) return true;
    }
    return false;
  }

  #isStillBound(b: ActiveBinding): boolean {
    return !this.#stopped && this.#bindings.get(b.ws) === b && !b.abort.signal.aborted;
  }

  #activeTargetKeys(): string[] {
    const keys: string[] = [];
    for (const b of this.#bindings.values()) keys.push(b.targetKey);
    return keys;
  }

  #drainMovedInvalidations(): boolean {
    if (this.#movedSessions.size > 0) {
      const keys = [...this.#movedSessions];
      this.#movedSessions.clear();
      try {
        for (const tid of this.#store.threadsForSessions(keys)) this.#movedThreads.add(tid);
      } catch (err) {
        for (const k of keys) this.#movedSessions.add(k);
        log.warn("garden-chat", "could not resolve moved sessions", {
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    }
    if (this.#movedThreads.size === 0) return true;
    const tids = [...this.#movedThreads];
    this.#movedThreads.clear();
    let ok = true;
    for (const tid of tids) {
      for (const b of this.#bindings.values()) {
        b.adoptSessions.delete(tid);
      }
      try {
        if (this.#store.resetCursorForMoveAll(tid) && this.#bindings.size > 0) {
          this.#dirtyThreads.add(tid);
        }
      } catch (err) {
        this.#movedThreads.add(tid);
        ok = false;
        log.warn("garden-chat", "could not reset moved cursor", {
          threadId: tid,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return ok;
  }

  async #drainLoop(): Promise<void> {
    if (this.#stopped) return;
    if (this.#bindings.size === 0) {
      if (!this.#hasPendingMoved()) return;
      if (!(await this.#store.hasExistingStateDb())) {
        this.#movedThreads.clear();
        this.#movedSessions.clear();
        return;
      }
      if (!(await this.#store.open())) {
        this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
        this.#armTimer(BASE_RETRY_MS);
        return;
      }
      const drained = this.#drainMovedInvalidations();
      if (this.#bindings.size === 0) {
        this.#store.close();
        if (!drained) {
          this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
          this.#armTimer(BASE_RETRY_MS);
        }
        return;
      }
      if (!drained) {
        this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
      }
      this.#pendingWake = true;
      return;
    }
    if (!(await this.#store.open())) {
      this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
      return;
    }

    const dbDeferredDirty = new Set<number>();
    let rounds = 0;

    try {
      while (!this.#stopped && this.#bindings.size > 0) {
        if (rounds > 0) await yieldEventLoop();
        rounds += 1;
        if (this.#stopped || this.#bindings.size === 0) break;

        try {
          this.#flushPendingTargetUpserts();
        } catch (err) {
          this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
          log.warn("garden-chat", "target upsert failed; backing off", {
            error: err instanceof Error ? err.message : String(err),
          });
          break;
        }

        // Lazily ensure `turn_sync_seq` is installed and historical backfill has completed (1000 rows/tx)
        // before syncing any thread, so non-Garden stations pay zero startup cost and missing tables never return empty turns.
        if (!this.#turnsReady) {
          try {
            if (this.#store.isTurnSyncSeqComplete()) {
              this.#turnsReady = true;
            } else {
              const done = this.#store.stepTurnSyncSeqBackfill(1000);
              if (done) this.#turnsReady = true;
              continue;
            }
          } catch (err) {
            this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
            log.warn("garden-chat", "turn_sync_seq backfill failed; backing off", {
              error: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }

        if (!this.#drainMovedInvalidations()) {
          this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
          break;
        }

        if (this.#dirtySessions.size > 0) {
          const keys = [...this.#dirtySessions];
          this.#dirtySessions.clear();
          try {
            for (const tid of this.#store.threadsForSessions(keys)) this.#dirtyThreads.add(tid);
          } catch (err) {
            for (const k of keys) this.#dirtySessions.add(k);
            this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
            log.warn("garden-chat", "could not resolve dirty sessions; backing off", {
              error: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }

        let didWork = false;
        let localDbFailed = false;
        const moreDirty: number[] = [];

        // 1. Live dirty threads (capped at MAX_DIRTY_PER_ROUND; each thread runs at most 1 page/segment per round).
        let dirtyBudget = MAX_DIRTY_PER_ROUND;
        while (dirtyBudget > 0 && this.#dirtyThreads.size > 0 && !this.#stopped) {
          const tid = this.#dirtyThreads.values().next().value as number;
          this.#dirtyThreads.delete(tid);
          dirtyBudget -= 1;
          try {
            const step = await this.#processThreadId(tid, false);
            if (step === "more") {
              moreDirty.push(tid);
              didWork = true;
            } else if (step !== "deferred") {
              didWork = true;
            }
          } catch (err) {
            dbDeferredDirty.add(tid);
            localDbFailed = true;
            this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
            log.warn("garden-chat", "local store error during dirty sync; backing off", {
              threadId: tid,
              error: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }
        for (const tid of moreDirty) this.#dirtyThreads.add(tid);
        if (localDbFailed) break;

        // 2. Due retries across ALL active, unpaused targets (round-robin; never starved by another target's backfill).
        const bindingList = [...this.#bindings.values()];
        const nBind = bindingList.length;
        let ranRetry = false;
        for (let step = 0; step < nBind; step++) {
          const idx = (this.#retryRrIdx + step) % nBind;
          const b = bindingList[idx]!;
          if (this.#stopped || this.#isPaused(b, this.#clock.now())) continue;
          try {
            const dueTid = this.#store.dueRetryThreadId(b.targetKey, this.#clock.now());
            if (dueTid === null) continue;
            const res = await this.#processRetry(b, dueTid);
            this.#retryRrIdx = (idx + 1) % nBind;
            if (res !== "deferred") {
              didWork = true;
              ranRetry = true;
            }
            break;
          } catch (err) {
            localDbFailed = true;
            this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
            log.warn("garden-chat", "local store error during retry; backing off", {
              error: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }
        if (localDbFailed) break;

        // 3. O(N) primary-key backfill round-robin across active targets (1 thread per round), paused under memory pressure or full outbox.
        if (!ranRetry && this.#clock.now() >= this.#backfillPausedUntil && !this.#isMemoryPressed()) {
          let outboxFull = false;
          try {
            if (this.#store.outboxTotalBytes() >= this.#outboxMaxBytes) {
              this.#store.reclaimInactiveOutbox(this.#activeTargetKeys());
              outboxFull = this.#store.outboxTotalBytes() >= this.#outboxMaxBytes;
            }
          } catch (err) {
            this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
            log.warn("garden-chat", "local store error checking outbox; backing off", {
              error: err instanceof Error ? err.message : String(err),
            });
            break;
          }
          if (!outboxFull && nBind > 0) {
            for (let step = 0; step < nBind; step++) {
              const idx = (this.#backfillRrIdx + step) % nBind;
              const b = bindingList[idx]!;
              if (this.#stopped || this.#isPaused(b, this.#clock.now())) continue;
              try {
                const target = this.#store.getTarget(b.targetKey);
                if (!target || target.backfill_done !== 0) continue;
                const stepped = await this.#stepBackfill(b, target);
                this.#backfillRrIdx = (idx + 1) % nBind;
                if (stepped) didWork = true;
              } catch (err) {
                localDbFailed = true;
                this.#localDbBackoffUntil = this.#clock.now() + BASE_RETRY_MS;
                log.warn("garden-chat", "local store error during backfill; backing off", {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              break;
            }
            if (localDbFailed) break;
          }
        }

        if (!didWork && this.#dirtyThreads.size === 0 && this.#dirtySessions.size === 0) {
          break;
        }
      }
    } finally {
      for (const tid of dbDeferredDirty) this.#dirtyThreads.add(tid);
    }
  }

  async #processRetry(b: ActiveBinding, tid: number): Promise<SyncStep> {
    const thread = this.#store.readThread(this.#homeWs, tid);
    if (thread === null || isSkippedWorkspace(thread.ws) || thread.ws !== b.ws) {
      b.adoptSessions.delete(tid);
      this.#store.deleteCursor(b.targetKey, tid);
      return "settled";
    }
    if (thread.cloud_evicted_at !== null) {
      b.adoptSessions.delete(tid);
      const existing = this.#store.getCursor(b.targetKey, tid);
      if (existing !== null && existing.pending_key !== "") {
        this.#store.resetCursorForMove(b.targetKey, tid);
      } else {
        this.#store.clearRetry(b.targetKey, tid);
      }
      return "settled";
    }
    const step = await this.#syncThread(b, thread);
    if (step === "more" && this.#isStillBound(b)) this.#dirtyThreads.add(tid);
    return step;
  }

  async #processThreadId(tid: number, isRetry: boolean): Promise<SyncStep> {
    const thread = this.#store.readThread(this.#homeWs, tid);
    if (thread === null || isSkippedWorkspace(thread.ws)) {
      for (const b of this.#bindings.values()) b.adoptSessions.delete(tid);
      return "settled";
    }
    const b = this.#bindings.get(thread.ws);
    if (b === undefined) return "deferred";
    if (thread.cloud_evicted_at !== null) {
      b.adoptSessions.delete(tid);
      const existing = this.#store.getCursor(b.targetKey, tid);
      if (existing !== null && existing.pending_key !== "") {
        this.#store.resetCursorForMove(b.targetKey, tid);
      } else if (existing !== null && (existing.retries > 0 || existing.next_retry_at > 0)) {
        this.#store.clearRetry(b.targetKey, tid);
      }
      return "settled";
    }
    const now = this.#clock.now();
    if (this.#isPaused(b, now)) {
      // Persist wake marker so live dirty threads arriving during a target pause are never lost.
      if (!isRetry) {
        const cur = this.#store.getCursor(b.targetKey, thread.id) ?? emptyCursor(b.targetKey, thread.id, threadAddress(thread));
        if (cur.next_retry_at === 0) {
          cur.next_retry_at = Math.max(1, now);
          this.#store.saveCursor(cur);
        }
      }
      return "deferred";
    }
    return this.#syncThread(b, thread);
  }

  async #stepBackfill(b: ActiveBinding, target: TargetRow): Promise<boolean> {
    if (b.backfillBuf.length === 0) {
      const batch = this.#store.nextBackfillBatch(target.last_backfill_thread, BACKFILL_BATCH_SIZE);
      if (batch.length === 0) {
        this.#store.markBackfillDone(b.targetKey, this.#clock.now());
        return true;
      }
      b.backfillBuf = batch;
    }

    // Skip up to one cached batch of threads belonging to other/skipped/evicted workspaces
    // in a single step so target B is never starved behind target A's earlier thread IDs.
    let skippedTo: number | null = null;
    while (b.backfillBuf.length > 0) {
      const tid = b.backfillBuf[0]!;
      const thread = this.#store.readThread(this.#homeWs, tid);
      if (thread !== null && thread.cloud_evicted_at === null && !isSkippedWorkspace(thread.ws) && thread.ws === b.ws) {
        if (skippedTo !== null) {
          this.#store.markBackfillCursor(b.targetKey, skippedTo, this.#clock.now());
        }
        const step = await this.#syncThread(b, thread);
        if (step === "more") return true;
        const advance = !(
          step === "deferred" &&
          (!this.#isStillBound(b) || this.#isPaused(b, this.#clock.now()) || this.#clock.now() < this.#backfillPausedUntil)
        );
        if (advance) {
          b.backfillBuf.shift();
          this.#store.markBackfillCursor(b.targetKey, tid, this.#clock.now());
        }
        return advance;
      }
      b.backfillBuf.shift();
      skippedTo = tid;
    }
    if (skippedTo !== null) {
      this.#store.markBackfillCursor(b.targetKey, skippedTo, this.#clock.now());
      return true;
    }
    return false;
  }

  async #fetchGarden(b: ActiveBinding, path: string, init: RequestInit, timeoutMs = this.#requestTimeoutMs): Promise<Response> {
    const url = `${b.garden.origin}${path}`;
    const signal = AbortSignal.any([b.abort.signal, AbortSignal.timeout(timeoutMs)]);
    return this.#fetch(url, { ...init, signal });
  }

  /**
   * Gives the thread's Garden chat the files its synced rows say, one a round, so no chat's words wait behind another's
   * files. Garden is told of a file this station has no more, or one too large, so its readers are.
   */
  async #syncFiles(b: ActiveBinding, threadId: number): Promise<SyncStep> {
    const cursor = this.#store.getCursor(b.targetKey, threadId);
    if (cursor === null || cursor.garden_chat_id === "") return "settled";
    if (cursor.file_entry_n >= cursor.entry_n && cursor.file_letter_n >= cursor.letter_n) {
      b.files.delete(threadId);
      return "settled";
    }
    // (neither sent nor said missing, and the marks stay: they go once the workspace gives them)
    if (b.garden.files !== true) return "settled";
    let progress = b.files.get(threadId);
    if (progress === undefined || progress.chatId !== cursor.garden_chat_id) {
      progress = { chatId: cursor.garden_chat_id, told: new Set(), held: false };
      b.files.set(threadId, progress);
    }
    if (progress.held) return "settled";

    const next = this.#nextFile(cursor, progress.told);
    if (next.moved) this.#store.saveCursor(cursor);
    if (next.file === null) return "more";

    const failed = await this.#sendFile(b, cursor.garden_chat_id, next.file);
    if (!this.#isStillBound(b)) return "deferred";
    if (failed === "held") {
      progress.held = true;
      return "settled";
    }
    if (failed !== null) {
      this.#deferOnTargetError(b, cursor, failed.token, failed.status, failed.retryAfter);
      return "deferred";
    }
    this.#clearTargetPause(b);
    progress.told.add(chatFileUri(next.file.path));
    return "more";
  }

  /** The next file not told of, `cursor`'s file marks moved past the rows before it; null at the end of a page. */
  #nextFile(cursor: ThreadCursorRow, told: ReadonlySet<string>): { file: SaidFile | null; moved: boolean } {
    const [stream, mark, to] =
      cursor.file_entry_n < cursor.entry_n
        ? (["entries", "file_entry_n", cursor.entry_n] as const)
        : (["letters", "file_letter_n", cursor.letter_n] as const);
    const from = cursor[mark];
    const page = this.#store.queryFilesPage(stream, cursor.thread_id, from, to);
    for (const row of page.rows) {
      const file = saidFiles(row.attachments).find((f) => !told.has(chatFileUri(f.path)));
      if (file !== undefined) return { file, moved: cursor[mark] !== from };
      cursor[mark] = Number(row.n);
    }
    if (!page.truncated) cursor[mark] = to;
    return { file: null, moved: true };
  }

  /** Moves `cursor`'s file marks, its words just said, past the rows that say no file: a chat of words alone is written once. */
  #passFileless(cursor: ThreadCursorRow): void {
    const none = new Set<string>();
    while (cursor.file_entry_n < cursor.entry_n || cursor.file_letter_n < cursor.letter_n) {
      if (this.#nextFile(cursor, none).file !== null) return;
    }
  }

  /** Null once Garden has the file or knows why there is none; `held` where the thread's files are to be left alone. */
  async #sendFile(
    b: ActiveBinding,
    chatId: string,
    file: SaidFile,
  ): Promise<{ status: number | null; retryAfter: number; token: string } | "held" | null> {
    const token = b.garden.token;
    const base = `/api/v1/chats/${encodeURIComponent(chatId)}/files`;
    const uri = chatFileUri(file.path);
    const read = await readChatFile(this.#data, file);
    if (!this.#isStillBound(b)) return null;
    if (read === "unread") {
      log.warn("garden-chat", "could not read a chat file; the chat's files wait for the next start", { chatId });
      return "held";
    }
    const missing = (why: "gone" | "too_large"): Promise<Response> =>
      this.#fetchGarden(b, `${base}/missing`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ uri, missing: why }),
      });
    let res: Response;
    try {
      if (typeof read === "string") {
        res = await missing(read);
      } else {
        res = await this.#fetchGarden(
          b,
          `${base}?uri=${encodeURIComponent(uri)}&content_type=${encodeURIComponent(typeOf(file.name))}`,
          { method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" }, body: read.bytes },
          uploadTimeoutMs(this.#requestTimeoutMs, read.bytes.byteLength),
        );
        if (res.status === 413) {
          await res.body?.cancel();
          res = await missing("too_large");
        }
      }
      await res.body?.cancel();
    } catch {
      return { status: null, retryAfter: 0, token };
    }
    if (res.ok) return null;
    if (isTargetLevelStatus(res.status)) return { status: res.status, retryAfter: retryAfterMs(res), token };
    log.warn("garden-chat", "chat file rejected; the chat goes on without it", { status: res.status, chatId });
    return res.status === 404 ? "held" : null;
  }

  /** The files this station has are given anew to a chat it takes up: what the chat holds of them is not known. */
  #takeUpChat(cursor: ThreadCursorRow, chatId: string): void {
    cursor.garden_chat_id = chatId;
    cursor.file_entry_n = 0;
    cursor.file_letter_n = 0;
  }

  #deferOnTargetError(b: ActiveBinding, cursor: ThreadCursorRow, tokenUsed: string, status: number | null, retryAfter: number): void {
    this.#pauseTarget(b, tokenUsed, status, retryAfter);
    // Keep any existing pending_* verbatim; schedule immediate wake once target pause expires.
    cursor.next_retry_at = Math.max(1, this.#clock.now());
    this.#store.saveCursor(cursor);
  }

  #scheduleThreadError(cursor: ThreadCursorRow, resetChat: boolean, resetWatermarks: boolean, fixedDelayMs: number | null): void {
    if (resetChat) {
      cursor.garden_chat_id = "";
      cursor.visibility = "";
    }
    if (resetWatermarks) {
      cursor.entry_n = 0;
      cursor.letter_n = 0;
      cursor.turn_at = 0;
      cursor.turn_seq = 0;
      cursor.turn_hist_ceiling = 0;
      cursor.turn_hist_at = 0;
      cursor.turn_hist_id = "";
      cursor.meta_hash = "";
      cursor.links_hash = "";
      cursor.meta_seq = 0;
    }
    cursor.pending_key = "";
    cursor.pending_payload = "";
    cursor.pending_state = "";
    cursor.retries += 1;
    cursor.next_retry_at = this.#clock.now() + (fixedDelayMs ?? backoffMs(cursor.retries));
    this.#store.saveCursor(cursor);
  }

  async #readBoundedText(
    res: Response,
    maxBytes: number,
  ): Promise<{ ok: true; text: string } | { ok: false; oversized: boolean; timedOut: boolean }> {
    const body = res.body;
    if (body === null) {
      try {
        const text = await res.text();
        if (Buffer.byteLength(text, "utf8") > maxBytes) return { ok: false, oversized: true, timedOut: false };
        return { ok: true, text };
      } catch (err) {
        return { ok: false, oversized: false, timedOut: isAbortError(err) };
      }
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, oversized: true, timedOut: false };
          }
          chunks.push(value);
        }
      }
      return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
    } catch (err) {
      await reader.cancel().catch(() => {});
      return { ok: false, oversized: false, timedOut: isAbortError(err) };
    }
  }

  /**
   * Fetches AT MOST ONE paginated JSON `/raw` page for an in-progress adopt session so `#drainLoop`
   * interleaves live dirty / due retries / other targets between pages, and preserves progress across
   * transient 429 / 5xx / timeout pauses. Commits `turn_seq` via content-verified prefix matching
   * only on the final page.
   */
  async #stepAdoptPage(
    b: ActiveBinding,
    threadId: number,
    sess: AdoptSession,
    tokenUsed: string,
  ): Promise<
    | { kind: "more" }
    | { kind: "done"; state: CursorWatermark }
    | { kind: "err"; status: number | null; retryAfter: number }
  > {
    const stepVerify = (): { kind: "more" } | { kind: "done"; state: CursorWatermark } => {
      if (sess.acc.turn_sigs.size === 0) {
        b.adoptSessions.delete(threadId);
        b.adoptLimits.delete(threadId);
        const finalized = finalizeAdoptState(sess.acc, sess.segCount);
        finalized.turn_seq = sess.verifyMatchedSeq;
        return { kind: "done", state: finalized };
      }
      const step = this.#store.adoptTurnSeqStep(
        threadId,
        sess.verifyAfterSeq,
        sess.verifyMatchedSeq,
        sess.acc.turn_sigs,
        500,
      );
      sess.verifyAfterSeq = step.afterSeq;
      sess.verifyMatchedSeq = step.matchedSeq;
      if (!step.done) return { kind: "more" };
      b.adoptSessions.delete(threadId);
      b.adoptLimits.delete(threadId);
      const finalized = finalizeAdoptState(sess.acc, sess.segCount);
      finalized.turn_seq = step.matchedSeq;
      return { kind: "done", state: finalized };
    };
    if (sess.verifyingTurns) return stepVerify();
    const isFirst = sess.nextAfterSeq === 0;
    const query = isFirst ? "before_seq=2&limit=1" : `after_seq=${sess.nextAfterSeq}&limit=${sess.curLimit}`;
    let res: Response;
    try {
      res = await this.#fetchGarden(b, `/api/v1/chats/${encodeURIComponent(sess.chatId)}/raw?${query}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${tokenUsed}`, Accept: "application/json" },
      });
    } catch (err) {
      if (!this.#isStillBound(b) || (isAbortError(err) && b.abort.signal.aborted)) {
        b.adoptSessions.delete(threadId);
        return { kind: "err", status: null, retryAfter: 0 };
      }
      const timedOut = isAbortError(err) && !b.abort.signal.aborted;
      if (timedOut && !isFirst && sess.curLimit > 1) {
        sess.curLimit = sess.curLimit > 8 ? 8 : 1;
        b.adoptLimits.set(threadId, sess.curLimit);
      }
      return { kind: "err", status: null, retryAfter: 0 };
    }
    if (!res.ok) {
      if (!isTargetLevelStatus(res.status)) b.adoptSessions.delete(threadId);
      return { kind: "err", status: res.status, retryAfter: retryAfterMs(res) };
    }
    const bodyRes = await this.#readBoundedText(res, this.#rawAdoptMaxBytes);
    if (!bodyRes.ok) {
      if (bodyRes.oversized) {
        if (!isFirst && sess.curLimit > 1) {
          sess.curLimit = sess.curLimit > 8 ? 8 : 1;
          b.adoptLimits.set(threadId, sess.curLimit);
          return { kind: "more" };
        }
        b.adoptSessions.delete(threadId);
        b.adoptLimits.delete(threadId);
        return { kind: "err", status: 413, retryAfter: 0 };
      }
      if (bodyRes.timedOut && !b.abort.signal.aborted && !isFirst && sess.curLimit > 1) {
        sess.curLimit = sess.curLimit > 8 ? 8 : 1;
        b.adoptLimits.set(threadId, sess.curLimit);
      }
      return { kind: "err", status: null, retryAfter: 0 };
    }
    const page = parseRawPageJson(bodyRes.text);
    if (page === null) return { kind: "err", status: 502, retryAfter: 0 };

    foldAdoptNdjson(sess.acc, page.ndjson, page.lastSeq);
    const hasMore = isFirst
      ? (page.hasMore || sess.segCount > 1) && page.lastSeq > 0
      : page.hasMore && page.lastSeq > sess.nextAfterSeq;
    if (hasMore) {
      sess.nextAfterSeq = page.lastSeq;
      return { kind: "more" };
    }
    sess.verifyingTurns = true;
    return stepVerify();
  }

  /** A thread's words, then, with none left to say, its files. */
  async #syncThread(b: ActiveBinding, thread: ThreadRow): Promise<SyncStep> {
    const step = await this.#syncWords(b, thread);
    return step === "settled" && this.#isStillBound(b) ? this.#syncFiles(b, thread.id) : step;
  }

  async #syncWords(b: ActiveBinding, thread: ThreadRow): Promise<SyncStep> {
    if (!this.#isStillBound(b)) return "deferred";
    const now = this.#clock.now();
    const existing = this.#store.getCursor(b.targetKey, thread.id);

    // Live dirty (and premature retries) never bypass an active thread backoff window.
    if (existing !== null && existing.next_retry_at > now) {
      return "deferred";
    }

    const tokenUsed = b.garden.token;
    const computedAddr = threadAddress(thread);
    const cursor: ThreadCursorRow =
      existing !== null ? { ...existing } : emptyCursor(b.targetKey, thread.id, computedAddr);
    if (cursor.address === "") cursor.address = computedAddr;

    // 0. Resume an in-progress paginated `/raw` adopt (1 page per round; yields between pages).
    if (cursor.garden_chat_id === "") {
      const sess = b.adoptSessions.get(thread.id);
      if (sess !== undefined) {
        const step = await this.#stepAdoptPage(b, thread.id, sess, tokenUsed);
        if (step.kind === "more") {
          this.#clearTargetPause(b);
          return "more";
        }
        if (step.kind === "err") {
          if (!this.#isStillBound(b)) return "deferred";
          if (step.status === null || isTargetLevelStatus(step.status)) {
            this.#deferOnTargetError(b, cursor, tokenUsed, step.status, step.retryAfter);
          } else {
            log.warn("garden-chat", "adopt /raw rejected", { status: step.status, threadId: thread.id });
            this.#scheduleThreadError(cursor, true, false, step.status === 404 ? null : QUARANTINE_MS);
          }
          return "deferred";
        }
        this.#clearTargetPause(b);
        this.#takeUpChat(cursor, sess.chatId);
        cursor.visibility = sess.visibility;
        cursor.entry_n = step.state.entry_n;
        cursor.letter_n = step.state.letter_n;
        cursor.turn_at = step.state.turn_at;
        cursor.turn_seq = step.state.turn_seq;
        cursor.turn_hist_ceiling = step.state.turn_hist_ceiling;
        cursor.turn_hist_at = step.state.turn_hist_at;
        cursor.turn_hist_id = step.state.turn_hist_id;
        cursor.meta_hash = step.state.meta_hash;
        cursor.links_hash = step.state.links_hash;
        cursor.meta_seq = step.state.meta_seq;
        cursor.retries = 0;
        cursor.next_retry_at = 0;
        this.#store.saveCursor(cursor);
        return "more";
      }
    } else {
      b.adoptSessions.delete(thread.id);
    }

    // Empty threads wait until something is said.
    if (cursor.garden_chat_id === "" && cursor.pending_payload === "") {
      if (!this.#store.readSnapshot(() => this.#store.hasAnyContent(thread.id))) {
        if (existing !== null && (existing.retries > 0 || existing.next_retry_at > 0)) {
          this.#store.clearRetry(b.targetKey, thread.id);
        }
        return "settled";
      }
    }

    // 1. Ensure Garden chat exists (and start resumable 1-page-per-round adopt if segment_count > 0).
    if (cursor.garden_chat_id === "") {
      let res: Response;
      try {
        res = await this.#fetchGarden(b, "/api/v1/chats", {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenUsed}`, "Content-Type": "application/json" },
          body: JSON.stringify({ source: "monoid", external_chat_id: cursor.address }),
        });
      } catch (err) {
        if (!this.#isStillBound(b) || (isAbortError(err) && b.abort.signal.aborted)) return "deferred";
        this.#deferOnTargetError(b, cursor, tokenUsed, null, 0);
        return "deferred";
      }
      if (isTargetLevelStatus(res.status)) {
        this.#deferOnTargetError(b, cursor, tokenUsed, res.status, retryAfterMs(res));
        return "deferred";
      }
      if (res.status !== 200 && res.status !== 201) {
        log.warn("garden-chat", "POST /chats rejected", { status: res.status, threadId: thread.id });
        this.#scheduleThreadError(cursor, true, false, QUARANTINE_MS);
        return "deferred";
      }

      let data: { id?: unknown; visibility?: unknown; segment_count?: unknown };
      try {
        data = (await res.json()) as { id?: unknown; visibility?: unknown; segment_count?: unknown };
      } catch {
        this.#deferOnTargetError(b, cursor, tokenUsed, 502, 0);
        return "deferred";
      }
      if (typeof data.id !== "string" || data.id === "") {
        this.#deferOnTargetError(b, cursor, tokenUsed, 502, 0);
        return "deferred";
      }

      const chatId = data.id;
      const vis = typeof data.visibility === "string" ? data.visibility : "";
      const segCount =
        typeof data.segment_count === "number" && Number.isFinite(data.segment_count)
          ? Math.max(0, Math.trunc(data.segment_count))
          : 0;

      // Start resumable 1-page-per-round `/raw` adopt BEFORE writing garden_chat_id (atomic commit on final page).
      if (segCount > 0) {
        const sess: AdoptSession = {
          chatId,
          visibility: vis,
          segCount,
          acc: createAdoptState(),
          nextAfterSeq: 0,
          curLimit: b.adoptLimits.get(thread.id) ?? RAW_ADOPT_PAGE_LIMIT,
          verifyingTurns: false,
          verifyAfterSeq: 0,
          verifyMatchedSeq: 0,
        };
        b.adoptSessions.set(thread.id, sess);
        const step = await this.#stepAdoptPage(b, thread.id, sess, tokenUsed);
        if (step.kind === "more") {
          this.#clearTargetPause(b);
          return "more";
        }
        if (step.kind === "err") {
          if (!this.#isStillBound(b)) return "deferred";
          if (step.status === null || isTargetLevelStatus(step.status)) {
            this.#deferOnTargetError(b, cursor, tokenUsed, step.status, step.retryAfter);
          } else {
            log.warn("garden-chat", "adopt /raw rejected", { status: step.status, threadId: thread.id });
            this.#scheduleThreadError(cursor, true, false, step.status === 404 ? null : QUARANTINE_MS);
          }
          return "deferred";
        }
        this.#clearTargetPause(b);
        cursor.entry_n = step.state.entry_n;
        cursor.letter_n = step.state.letter_n;
        cursor.turn_at = step.state.turn_at;
        cursor.turn_seq = step.state.turn_seq;
        cursor.turn_hist_ceiling = step.state.turn_hist_ceiling;
        cursor.turn_hist_at = step.state.turn_hist_at;
        cursor.turn_hist_id = step.state.turn_hist_id;
        cursor.meta_hash = step.state.meta_hash;
        cursor.links_hash = step.state.links_hash;
        cursor.meta_seq = step.state.meta_seq;
        this.#takeUpChat(cursor, chatId);
        cursor.visibility = vis;
        cursor.retries = 0;
        cursor.next_retry_at = 0;
        this.#store.saveCursor(cursor);
        return "more";
      } else if (hasWatermarks(cursor)) {
        // Remote chat has 0 segments (e.g. recreated after wipe): reset local watermarks to empty.
        cursor.entry_n = 0;
        cursor.letter_n = 0;
        cursor.turn_at = 0;
        cursor.turn_seq = 0;
        cursor.turn_hist_ceiling = 0;
        cursor.turn_hist_at = 0;
        cursor.turn_hist_id = "";
        cursor.meta_hash = "";
        cursor.links_hash = "";
        cursor.meta_seq = 0;
      }

      this.#takeUpChat(cursor, chatId);
      cursor.visibility = vis;
      cursor.retries = 0;
      cursor.next_retry_at = 0;
      this.#store.saveCursor(cursor);
    }

    // 2. Ensure tenant visibility.
    if (cursor.visibility !== "tenant") {
      let res: Response;
      try {
        res = await this.#fetchGarden(b, `/api/v1/chats/${encodeURIComponent(cursor.garden_chat_id)}/visibility`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenUsed}`, "Content-Type": "application/json" },
          body: JSON.stringify({ visibility: "tenant" }),
        });
      } catch (err) {
        if (!this.#isStillBound(b) || (isAbortError(err) && b.abort.signal.aborted)) return "deferred";
        this.#deferOnTargetError(b, cursor, tokenUsed, null, 0);
        return "deferred";
      }
      if (isTargetLevelStatus(res.status)) {
        this.#deferOnTargetError(b, cursor, tokenUsed, res.status, retryAfterMs(res));
        return "deferred";
      }
      if (res.status === 404) {
        this.#scheduleThreadError(cursor, true, true, null);
        return "deferred";
      }
      if (!res.ok) {
        log.warn("garden-chat", "POST /visibility rejected", { status: res.status, threadId: thread.id });
        this.#scheduleThreadError(cursor, false, false, QUARANTINE_MS);
        return "deferred";
      }
      cursor.visibility = "tenant";
      cursor.retries = 0;
      cursor.next_retry_at = 0;
      this.#store.saveCursor(cursor);
    }

    // 3. Replay pending outbox entry verbatim OR build next 3-way monotonic delta inside one WAL read snapshot.
    let hasMore = false;
    if (cursor.pending_key === "" || cursor.pending_payload === "" || cursor.pending_state === "") {
      const built = this.#buildNextDelta(b, thread.id, cursor);
      if (built === null) {
        if (cursor.retries > 0 || cursor.next_retry_at > 0) {
          this.#store.clearRetry(b.targetKey, thread.id);
        }
        return "settled";
      }
      if (built.payload === "") {
        this.#clearTargetPause(b);
        cursor.entry_n = built.nextState.entry_n;
        cursor.letter_n = built.nextState.letter_n;
        cursor.turn_at = built.nextState.turn_at;
        cursor.turn_seq = built.nextState.turn_seq;
        cursor.turn_hist_ceiling = built.nextState.turn_hist_ceiling;
        cursor.turn_hist_at = built.nextState.turn_hist_at;
        cursor.turn_hist_id = built.nextState.turn_hist_id;
        cursor.meta_hash = built.nextState.meta_hash;
        cursor.links_hash = built.nextState.links_hash;
        cursor.meta_seq = built.nextState.meta_seq;
        cursor.retries = 0;
        cursor.next_retry_at = 0;
        this.#store.saveCursor(cursor);
        if (built.hasMore && this.#isStillBound(b)) {
          return "more";
        }
        return "settled";
      }
      const payloadBytes = Buffer.byteLength(built.payload, "utf8");
      if (this.#store.outboxTotalBytes() + payloadBytes > this.#outboxMaxBytes) {
        this.#store.reclaimInactiveOutbox(this.#activeTargetKeys());
        if (this.#store.outboxTotalBytes() + payloadBytes > this.#outboxMaxBytes) {
          const retryAt = this.#clock.now() + OUTBOX_FULL_RETRY_MS;
          this.#backfillPausedUntil = retryAt;
          cursor.next_retry_at = retryAt;
          this.#store.saveCursor(cursor);
          log.warn("garden-chat", "outbox cap reached; deferring new segment", {
            threadId: thread.id,
            payloadBytes,
            capBytes: this.#outboxMaxBytes,
          });
          return "deferred";
        }
      }
      hasMore = built.hasMore;
      cursor.pending_key = built.key;
      cursor.pending_payload = built.payload;
      cursor.pending_state = serializePendingState(built.nextState);
      // Crash-safe pre-I/O outbox: persist next_retry_at >= 1 alongside pending_* so restarts recover it.
      cursor.next_retry_at = Math.max(1, this.#clock.now());
      this.#store.saveCursor(cursor);
    } else {
      hasMore = true;
    }

    if (!this.#isStillBound(b)) return "deferred";

    // 4. POST /api/v1/chats/{id}/segments with exact saved Idempotency-Key & bytes.
    let res: Response;
    try {
      res = await this.#fetchGarden(b, `/api/v1/chats/${encodeURIComponent(cursor.garden_chat_id)}/segments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenUsed}`,
          "Content-Type": "application/x-ndjson",
          "Idempotency-Key": cursor.pending_key,
        },
        body: cursor.pending_payload,
      });
    } catch (err) {
      if (!this.#isStillBound(b) || (isAbortError(err) && b.abort.signal.aborted)) return "deferred";
      this.#deferOnTargetError(b, cursor, tokenUsed, null, 0);
      return "deferred";
    }

    if (res.status === 200 || res.status === 201) {
      this.#clearTargetPause(b);
      const next = parsePendingState(cursor.pending_state);
      if (next !== null) {
        cursor.entry_n = next.entry_n;
        cursor.letter_n = next.letter_n;
        cursor.turn_at = next.turn_at;
        cursor.turn_seq = next.turn_seq;
        cursor.turn_hist_ceiling = next.turn_hist_ceiling;
        cursor.turn_hist_at = next.turn_hist_at;
        cursor.turn_hist_id = next.turn_hist_id;
        cursor.meta_hash = next.meta_hash;
        cursor.links_hash = next.links_hash;
        cursor.meta_seq = next.meta_seq;
      }
      cursor.pending_key = "";
      cursor.pending_payload = "";
      cursor.pending_state = "";
      cursor.retries = 0;
      cursor.next_retry_at = 0;
      this.#passFileless(cursor);
      this.#store.saveCursor(cursor);
      if (hasMore && this.#isStillBound(b)) {
        return "more";
      }
      return "settled";
    }

    if (isTargetLevelStatus(res.status)) {
      this.#deferOnTargetError(b, cursor, tokenUsed, res.status, retryAfterMs(res));
      return "deferred";
    }

    if (res.status === 404) {
      // Remote chat vanished: reset garden_chat_id, visibility, ALL watermarks, and pending_* for full re-upload.
      this.#scheduleThreadError(cursor, true, true, null);
      return "deferred";
    }

    if (res.status === 409) {
      // Clear chat id + pending_* and let the next cycle run standard POST /chats + /raw adopt.
      this.#scheduleThreadError(cursor, true, false, null);
      return "deferred";
    }

    // Deterministic 4xx (400/413/422/etc.): clear pending_* and quarantine thread for 1 hour.
    log.warn("garden-chat", "POST /segments rejected deterministically; quarantining thread", {
      status: res.status,
      threadId: thread.id,
    });
    this.#scheduleThreadError(cursor, false, false, QUARANTINE_MS);
    return "deferred";
  }

  /**
   * Strict 3-way monotonic prefix merge over paged `entries`, `letters`, and `turn_sync_seq JOIN turns`
   * executed inside one consistent SQLite WAL read snapshot (`readSnapshot`).
   * Stops as soon as any truncated stream exhausts its fetched page so later-stream events never overtake unsent rows.
   */
  #buildNextDelta(
    b: ActiveBinding,
    threadId: number,
    cursor: ThreadCursorRow,
  ): { key: string; payload: string; nextState: CursorWatermark; hasMore: boolean } | null {
    return this.#store.readSnapshot(() => {
      const thread = this.#store.readThread(this.#homeWs, threadId);
      if (thread === null || thread.cloud_evicted_at !== null || isSkippedWorkspace(thread.ws) || thread.ws !== b.ws) {
        return null;
      }
      const runtimeCache = new Map<string, RuntimeRow[]>();
      const peerCache = new Map<string, string>();

      const entriesPage = this.#store.queryEntriesPage(thread.id, cursor.entry_n, STREAM_PAGE_LIMIT);
      const lettersPage = this.#store.queryLettersPage(thread.id, cursor.letter_n, STREAM_PAGE_LIMIT);

      // Separate initial chronological replay (`turn_seq === 0`, frozen `seq <= ceiling` ordered by
      // `(ended_at ASC, turn_id ASC)`) from incremental `turn_sync_seq` updates (`seq > turn_seq`).
      let effHistCeiling = 0;
      let effHistAt = 0;
      let effHistId = "";
      let baseTurnSeq = cursor.turn_seq;
      let turnsPage: { rows: ReturnType<GardenChatStore["queryTurnsPage"]>["rows"]; truncated: boolean };
      if (cursor.turn_seq === 0) {
        const ceiling = cursor.turn_hist_ceiling > 0 ? cursor.turn_hist_ceiling : this.#store.maxTurnSeq(thread.id);
        if (ceiling === 0) {
          turnsPage = { rows: [], truncated: false };
        } else {
          const hAt = cursor.turn_hist_ceiling > 0 ? cursor.turn_hist_at : 0;
          const hId = cursor.turn_hist_ceiling > 0 ? cursor.turn_hist_id : "";
          const histPage = this.#store.queryTurnsHistPage(thread.id, ceiling, hAt, hId, STREAM_PAGE_LIMIT);
          if (histPage.rows.length === 0 && !histPage.truncated) {
            baseTurnSeq = ceiling;
            turnsPage = this.#store.queryTurnsPage(thread.id, ceiling, STREAM_PAGE_LIMIT);
          } else {
            effHistCeiling = ceiling;
            effHistAt = hAt;
            effHistId = hId;
            turnsPage = histPage;
          }
        }
      } else {
        turnsPage = this.#store.queryTurnsPage(thread.id, cursor.turn_seq, STREAM_PAGE_LIMIT);
      }

      const parent = this.#store.parentOf(this.#homeWs, b.targetKey, thread);
      const watches = this.#store.activeWatchesFor(thread.id);
      const { line: metaLine, hash: metaHash } = monoidMetaWireAndHash(thread, parent, watches, this.#maxRecordBytes, b.pageBase);
      const metaChanged = metaHash !== cursor.meta_hash;

      const links = this.#store.linksFor(thread.id);
      const linksChanged = links.hash !== cursor.links_hash;

      if (
        entriesPage.rows.length === 0 &&
        lettersPage.rows.length === 0 &&
        turnsPage.rows.length === 0 &&
        !metaChanged &&
        !linksChanged &&
        baseTurnSeq === cursor.turn_seq
      ) {
        return null;
      }

      const eItems: TimedItem[] = [];
      const lItems: TimedItem[] = [];
      const tItems: TimedItem[] = [];

      let prevAt = 0;
      for (const row of entriesPage.rows) {
        const n = Number(row.n ?? 0);
        const rawAt = Number(row.at ?? 0);
        const effAt = Math.max(prevAt, rawAt);
        prevAt = effAt;
        const session =
          row.author_kind === "agent"
            ? this.#store.runtimeAt(runtimeCache, String(row.author ?? ""), rawAt)
            : null;
        eItems.push({
          effAt,
          rawAt,
          kind: "entry",
          n,
          turnSeq: 0,
          turnId: "",
          lines: monoidEntry(row as unknown as EntryLike, session),
        });
      }

      prevAt = 0;
      for (const row of lettersPage.rows) {
        const n = Number(row.n ?? 0);
        const rawAt = Number(row.at ?? 0);
        const effAt = Math.max(prevAt, rawAt);
        prevAt = effAt;
        let letterObj: { way?: unknown; link?: unknown } | null = null;
        try {
          const parsed = JSON.parse(String(row.letter ?? "")) as unknown;
          if (parsed !== null && typeof parsed === "object") letterObj = parsed as { way?: unknown; link?: unknown };
        } catch {
          letterObj = null;
        }
        let line = "";
        if (letterObj !== null) {
          const whose = letterObj.way === "in" ? String(row.recipient ?? "") : String(row.author ?? "");
          const linkStr = typeof letterObj.link === "string" ? letterObj.link : "";
          const peer = linkStr !== "" ? this.#store.peerAddress(this.#homeWs, peerCache, linkStr) : "";
          line = monoidLetter(row as unknown as LetterLike, this.#store.runtimeAt(runtimeCache, whose, rawAt), peer);
        }
        lItems.push({ effAt, rawAt, kind: "letter", n, turnSeq: 0, turnId: "", lines: line !== "" ? [line] : [] });
      }

      prevAt = 0;
      for (const row of turnsPage.rows) {
        const rawAt = Number(row.ended_at ?? 0);
        const effAt = Math.max(prevAt, rawAt);
        prevAt = effAt;
        const line = monoidTurn(row, this.#store.runtimeAt(runtimeCache, row.session_key, rawAt));
        tItems.push({
          effAt,
          rawAt,
          kind: "turn",
          n: 0,
          turnSeq: Number(row.sync_seq ?? 0),
          turnId: String(row.id ?? ""),
          lines: line !== "" ? [line] : [],
        });
      }

      const chosenLines: string[] = [];
      let bytes = 0;
      const pushLines = (lines: readonly string[]): boolean => {
        // (a record to be cut begins a segment: cut beside others it would not fit, and be cut again for the next one)
        if (chosenLines.length > 0 && lines.some((l) => Buffer.byteLength(l, "utf8") > this.#maxRecordBytes)) return false;
        const framed = frameSegments(lines, Number.MAX_SAFE_INTEGER, this.#maxRecordBytes);
        const chunk = framed[0] ?? "";
        if (chunk === "") return true;
        const chunkBytes = Buffer.byteLength(chunk, "utf8");
        if (chosenLines.length > 0 && bytes + chunkBytes > this.#segmentTargetBytes) return false;
        for (const l of chunk.split("\n")) {
          if (l !== "") chosenLines.push(l);
        }
        bytes += chunkBytes;
        return true;
      };

      const prefixLines: string[] = [];
      if (metaChanged) prefixLines.push(metaLine);
      if (linksChanged && links.text !== "") {
        for (const l of links.text.split("\n")) {
          if (l !== "") prefixLines.push(l);
        }
      }
      if (prefixLines.length > 0) pushLines(prefixLines);

      let newE = cursor.entry_n;
      let newL = cursor.letter_n;
      let newTurnAt = cursor.turn_at;
      let newTurnSeq = baseTurnSeq;
      let newHistAt = effHistAt;
      let newHistId = effHistId;
      let ei = 0;
      let li = 0;
      let ti = 0;
      let stoppedEarly = false;

      while (ei < eItems.length || li < lItems.length || ti < tItems.length) {
        if (
          (entriesPage.truncated && ei >= eItems.length) ||
          (lettersPage.truncated && li >= lItems.length) ||
          (turnsPage.truncated && ti >= tItems.length)
        ) {
          stoppedEarly = true;
          break;
        }
        let pick: TimedItem | null = null;
        if (ei < eItems.length) pick = eItems[ei]!;
        if (li < lItems.length && (pick === null || lItems[li]!.effAt < pick.effAt)) pick = lItems[li]!;
        if (ti < tItems.length && (pick === null || tItems[ti]!.effAt < pick.effAt)) pick = tItems[ti]!;
        if (pick === null) break;
        if (pick.lines.length > 0 && !pushLines(pick.lines)) {
          stoppedEarly = true;
          break;
        }
        if (pick.kind === "entry") {
          ei += 1;
          if (pick.n > newE) newE = pick.n;
        } else if (pick.kind === "letter") {
          li += 1;
          if (pick.n > newL) newL = pick.n;
        } else {
          ti += 1;
          if (pick.rawAt > newTurnAt) newTurnAt = pick.rawAt;
          if (effHistCeiling > 0) {
            newHistAt = pick.rawAt;
            newHistId = pick.turnId;
          } else if (pick.turnSeq > newTurnSeq) {
            newTurnSeq = pick.turnSeq;
          }
        }
      }

      let nextHistCeiling = 0;
      let nextHistAt = 0;
      let nextHistId = "";
      let postHistMore = false;
      if (effHistCeiling > 0) {
        if (!turnsPage.truncated && ti === tItems.length) {
          newTurnSeq = effHistCeiling;
          if (this.#store.queryTurnsPage(thread.id, effHistCeiling, 1).rows.length > 0) postHistMore = true;
        } else {
          nextHistCeiling = effHistCeiling;
          nextHistAt = newHistAt;
          nextHistId = newHistId;
        }
      }

      const nextMetaHash = metaChanged ? metaHash : cursor.meta_hash;
      const nextLinksHash = linksChanged ? links.hash : cursor.links_hash;
      const nextMetaSeq = chosenLines.length > 0 ? cursor.meta_seq + 1 : cursor.meta_seq;

      const hasMore = stoppedEarly || entriesPage.truncated || lettersPage.truncated || turnsPage.truncated || postHistMore;
      const nextState: CursorWatermark = {
        entry_n: newE,
        letter_n: newL,
        turn_at: newTurnAt,
        turn_seq: newTurnSeq,
        turn_hist_ceiling: nextHistCeiling,
        turn_hist_at: nextHistAt,
        turn_hist_id: nextHistId,
        meta_hash: nextMetaHash,
        links_hash: nextLinksHash,
        meta_seq: nextMetaSeq,
      };

      if (chosenLines.length === 0) {
        return { key: "", payload: "", nextState, hasMore };
      }

      const payload = `${chosenLines.join("\n")}\n`;
      const key = idempotencyKeyOf(cursor.address, payload, cursor.entry_n, newE, cursor.letter_n, newL, newTurnAt, nextMetaSeq);
      return { key, payload, nextState, hasMore };
    });
  }
}
