// Durable Station-A queue for pushing owner-signed rig revocations to the rig's Cloud Station DO mailbox
// (`rig_revoke.put` -> `rig_revoke.put.ack`). Kept in its own SQLite table (`rig_cloud_revokes`) independent of
// `rig_outbox` so direct mesh delivery and `rigFirst` gating remain untouched.
import type { DatabaseSync } from "node:sqlite";
import { TIMEOUT_MAX, type RevokeBody, type Signed } from "../../../shared/rig-form.ts";
import { log } from "../ops/log.ts";
import type { Json } from "../store/store.ts";
import { CARRY_RETRY_MS } from "./carry.ts";

const RIG_CLOUD_REVOKES_SCHEMA = `CREATE TABLE IF NOT EXISTS rig_cloud_revokes (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  ws TEXT NOT NULL,
  rig TEXT NOT NULL,
  request TEXT NOT NULL,
  body TEXT NOT NULL,
  UNIQUE(ws, rig, request)
);`;

const RIG_REVOKE_SKEW_SEC = 3600;
const ACK_TIMEOUT_MS = 15_000;

export type CloudRevokeDeps = {
  db: DatabaseSync;
  after: (ms: number, f: () => void) => () => void;
  now: () => number;
  /** Called whenever a `rig_revoke.put.ack` returns a positive mailbox sequence `seq` for `(ws, rig)`. */
  onSeq?: (ws: string, rig: string, seq: number) => void;
};

type RetryState = {
  step: number;
  cancel: (() => void) | null;
};

type Row = { n: number; ws: string; rig: string; request: string; body: string };

/**
 * Persists unacknowledged `rig_revoke.put` messages on Station A and retries them over the still.fail cloud
 * presence WebSocket until `rig_revoke.put.ack` reports permanent completion (`ok: true` or `retryable: false`).
 * Survives station restarts, presence reconnects, and transient `mailbox_full` / `internal_error` responses.
 */
export class RigCloudRevokes {
  readonly #db: DatabaseSync;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #now: () => number;
  readonly #onSeq?: (ws: string, rig: string, seq: number) => void;
  #send: ((frame: unknown) => boolean) | null = null;
  readonly #inflight = new Map<string, () => void>();
  readonly #retries = new Map<string, RetryState>();
  #closed = false;

  constructor(deps: CloudRevokeDeps) {
    this.#db = deps.db;
    this.#after = deps.after;
    this.#now = deps.now;
    this.#onSeq = deps.onSeq;
    this.#db.exec(RIG_CLOUD_REVOKES_SCHEMA);
  }

  static key(ws: string, rig: string, request: string): string {
    return `${ws}\0${rig}\0${request}`;
  }

  /** Persist a signed revoke for cloud mailbox delivery and send immediately if the presence socket is open. */
  queue(ws: string, rig: string, request: string, signed: Signed<RevokeBody>, chain: unknown[] | null = null): void {
    const body = JSON.stringify({ signed, ...(Array.isArray(chain) && chain.length > 0 ? { chain } : {}) });
    this.#db
      .prepare("INSERT OR REPLACE INTO rig_cloud_revokes (ws, rig, request, body) VALUES (?, ?, ?, ?)")
      .run(ws, rig, request, body);
    const k = RigCloudRevokes.key(ws, rig, request);
    this.#clearRetry(k);
    this.#pump();
  }

  /** Number of pending unacknowledged cloud revocations persisted in SQLite. */
  pendingCount(): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS n FROM rig_cloud_revokes").get() as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** Presence socket opened (still.fail cloud only): reset in-flight/backoff state and replay all pending rows. */
  onOpen(send: (frame: unknown) => boolean): void {
    if (this.#closed) return;
    this.#send = send;
    this.#clearAllTimers();
    this.#pump();
  }

  /** Presence socket closed: stop sending and cancel pending retry/timeout timers until next reconnect. */
  onClose(): void {
    this.#send = null;
    this.#clearAllTimers();
  }

  /** Handle an incoming `rig_revoke.put.ack` frame from the cloud. */
  onAck(frame: Json): void {
    if (this.#closed || frame === null || typeof frame !== "object") return;
    const ws = typeof frame.workspace === "string" ? frame.workspace : "";
    const rig = typeof frame.rig === "string" ? frame.rig : "";
    const request = typeof frame.request === "string" ? frame.request : "";
    if (!ws || !rig || !request) return;
    const k = RigCloudRevokes.key(ws, rig, request);
    this.#clearInflight(k);
    if (frame.ok === true || frame.retryable === false) {
      this.#db.prepare("DELETE FROM rig_cloud_revokes WHERE ws = ? AND rig = ? AND request = ?").run(ws, rig, request);
      this.#clearRetry(k);
      if (frame.ok === true && typeof frame.seq === "number" && Number.isSafeInteger(frame.seq) && frame.seq > 0) {
        this.#onSeq?.(ws, rig, frame.seq);
      } else if (frame.ok !== true) {
        log.warn("rigs", "cloud revocation mailbox refused revoke permanently", {
          rig: rig.slice(0, 12),
          request,
          error: typeof frame.error === "string" ? frame.error : "refused",
        });
      }
      return;
    }
    this.#scheduleRetry(k);
  }

  close(): void {
    this.#closed = true;
    this.#send = null;
    this.#clearAllTimers();
  }

  #pruneExpired(): void {
    const nowSec = Math.floor(this.#now() / 1000);
    const rows = this.#db.prepare("SELECT n, ws, rig, request, body FROM rig_cloud_revokes").all() as Row[];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.body) as { signed?: { body?: { at?: unknown } } };
        const at = parsed?.signed?.body?.at;
        if (typeof at === "number" && Number.isSafeInteger(at) && at + TIMEOUT_MAX + RIG_REVOKE_SKEW_SEC <= nowSec) {
          this.#db.prepare("DELETE FROM rig_cloud_revokes WHERE n = ?").run(row.n);
          const k = RigCloudRevokes.key(row.ws, row.rig, row.request);
          this.#clearInflight(k);
          this.#clearRetry(k);
        }
      } catch {
        this.#db.prepare("DELETE FROM rig_cloud_revokes WHERE n = ?").run(row.n);
      }
    }
  }

  #pump(): void {
    if (this.#closed || this.#send === null) return;
    this.#pruneExpired();
    const rows = this.#db.prepare("SELECT n, ws, rig, request, body FROM rig_cloud_revokes ORDER BY n ASC").all() as Row[];
    for (const row of rows) {
      if (this.#send === null) break;
      const k = RigCloudRevokes.key(row.ws, row.rig, row.request);
      if (this.#inflight.has(k)) continue;
      const retry = this.#retries.get(k);
      if (retry && retry.cancel !== null) continue;
      let parsed: { signed?: unknown; chain?: unknown };
      try {
        parsed = JSON.parse(row.body) as { signed?: unknown; chain?: unknown };
      } catch {
        this.#db.prepare("DELETE FROM rig_cloud_revokes WHERE n = ?").run(row.n);
        continue;
      }
      const sent = this.#send({
        type: "rig_revoke.put",
        id: row.request,
        workspace: row.ws,
        rig: row.rig,
        signed: parsed.signed,
        ...(Array.isArray(parsed.chain) && parsed.chain.length > 0 ? { chain: parsed.chain } : {}),
      });
      if (!sent) {
        this.#scheduleRetry(k);
        break;
      }
      // timer: bound wait for `rig_revoke.put.ack` on an open socket before backing off
      const cancelTimeout = this.#after(ACK_TIMEOUT_MS, () => {
        this.#inflight.delete(k);
        this.#scheduleRetry(k);
      });
      this.#inflight.set(k, cancelTimeout);
    }
  }

  #scheduleRetry(k: string): void {
    if (this.#closed || this.#send === null) return;
    let r = this.#retries.get(k);
    if (r?.cancel != null) return;
    if (r === undefined) {
      r = { step: 0, cancel: null };
      this.#retries.set(k, r);
    }
    const delay = CARRY_RETRY_MS[Math.min(r.step, CARRY_RETRY_MS.length - 1)]!;
    if (r.step < CARRY_RETRY_MS.length - 1) r.step++;
    const armed = r;
    // timer: bounded exponential retry (capped at 60s) until terminal ack or expiry pruning
    armed.cancel = this.#after(delay, () => {
      armed.cancel = null;
      this.#pump();
    });
  }

  #clearInflight(k: string): void {
    this.#inflight.get(k)?.();
    this.#inflight.delete(k);
  }

  #clearRetry(k: string): void {
    this.#retries.get(k)?.cancel?.();
    this.#retries.delete(k);
  }

  #clearAllTimers(): void {
    for (const cancel of this.#inflight.values()) cancel();
    this.#inflight.clear();
    for (const r of this.#retries.values()) r.cancel?.();
    this.#retries.clear();
  }
}
