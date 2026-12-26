import type { DirectoryDb } from "./db";
import type { OutboxKind, Row } from "./types";

export type Target = { kind: OutboxKind; key: string; ids: number[] };

const BIND_LIMIT = 100;
const byId = (n: number) => n === 1 ? "id = ?" : `id IN (${Array(n).fill("?").join(",")})`;

function ensureId(ids: number[], id: number): void {
  let lo = 0, hi = ids.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ids[mid]! < id) lo = mid + 1;
    else hi = mid;
  }
  if (ids[lo] !== id) ids.splice(lo, 0, id);
}

/**
 * Only the ids are kept here. The outbox is durable, including the payload, retry count and deadline.
 * No persistent target index: it would cost another write on both insertion and deletion of every delivery.
 */
export class DirectoryOutbox {
  readonly #db: DirectoryDb;
  readonly #targets = new Map<string, Target>();
  #through: number | undefined;
  #lastFlush: number | undefined;
  #fresh = new Map<Target, number>();
  #restored = new Map<string, Target>();

  constructor(db: DirectoryDb) {
    this.#db = db;
  }

  // After the step, never in deliver's transaction: a rolled-back AUTOINCREMENT id may be used again.
  // The first read includes everything a restart interrupted. Later reads only visit new rows.
  #collect(): void {
    const rows = this.#db.rows("SELECT id, kind, key, tries FROM outbox WHERE id > ? ORDER BY id", this.#through ?? 0);
    this.#through ??= 0;
    for (const row of rows) {
      const id = row.id as number, kind = row.kind as Target["kind"], key = row.key as string;
      const k = `${kind} ${key}`;
      let target = this.#targets.get(k);
      if (!target) this.#targets.set(k, target = { kind, key, ids: [] });
      target.ids.push(id);
      if (row.tries === 0 && !this.#fresh.has(target)) this.#fresh.set(target, id);
      this.#through = id;
    }
  }

  next(): number | null {
    if (this.#through === undefined) this.#collect();
    if (!this.#targets.size) return null;
    if (this.#fresh.size) return 0;
    if (this.#restored.size) {
      if (this.#lastFlush === undefined) return 0;
      // Restored after a failed write: the sender already requested a backoff for those targets.
      // Keep any other target's already-due retry (e.g. after a clock step-back), else the earliest later retry.
      const overdue = this.#db.rows(
        "SELECT kind, key, next_at FROM outbox INDEXED BY outbox_retry WHERE tries > 0 AND next_at <= ? ORDER BY next_at",
        this.#lastFlush,
      );
      for (const row of overdue) {
        if (!this.#restored.has(`${row.kind} ${row.key}`)) return row.next_at as number;
      }
      return this.#db.one(
        "SELECT MIN(next_at) AS at FROM outbox INDEXED BY outbox_retry WHERE tries > 0 AND next_at > ?",
        this.#lastFlush,
      )!.at as number | null;
    }
    return this.#db.one("SELECT MIN(next_at) AS at FROM outbox WHERE tries > 0")!.at as number | null;
  }

  due(now: number): Iterable<Target> {
    this.#collect();
    if (!this.#targets.size) return [];
    const retries = this.#db.rows("SELECT id, kind, key FROM outbox INDEXED BY outbox_retry WHERE tries > 0 AND next_at <= ?", now);
    this.#lastFlush = now;
    const ready = this.#fresh;
    this.#fresh = new Map();
    for (const target of this.#restored.values()) {
      if (target.ids.length) ready.set(target, Math.min(ready.get(target) ?? Infinity, target.ids[0]!));
    }
    this.#restored.clear();
    // A retry can precede a fresh row for the same target. Dispatch by first due id, not by deadline.
    for (const row of retries) {
      const id = row.id as number, kind = row.kind as Target["kind"], key = row.key as string;
      const k = `${kind} ${key}`;
      let target = this.#targets.get(k);
      if (!target) this.#targets.set(k, target = { kind, key, ids: [id] });
      else ensureId(target.ids, id);
      ready.set(target, Math.min(ready.get(target) ?? Infinity, id));
    }
    if (ready.size <= 1) return ready.keys();
    return [...ready.keys()].sort((a, b) => ready.get(a)! - ready.get(b)!);
  }

  // Snapshot only this target's prefix. A later flush may append ids while the send is in flight.
  read(ids: number[]): Row[] {
    if (!ids.length) return [];
    if (ids.length === 1) return this.#db.rows("SELECT id, body, tries FROM outbox WHERE id = ?", ids[0]!);
    const rows: Row[] = [];
    for (let i = 0; i < ids.length; i += BIND_LIMIT) {
      const part = ids.slice(i, i + BIND_LIMIT);
      rows.push(...this.#db.rows(`SELECT id, body, tries FROM outbox WHERE ${byId(part.length)} ORDER BY id`, ...part));
    }
    return rows;
  }

  #write(ids: number[], sql: string, ...values: number[]): void {
    if (!ids.length) return;
    const limit = BIND_LIMIT - values.length;
    if (ids.length <= limit) return this.#db.run(sql + byId(ids.length), ...values, ...ids);
    this.#db.ctx.storage.transactionSync(() => {
      for (let i = 0; i < ids.length; i += limit) {
        const part = ids.slice(i, i + limit);
        this.#db.run(sql + byId(part.length), ...values, ...part);
      }
    });
  }

  sent(target: Target, ids: number[]): void {
    if (!ids.length) return;
    this.#write(ids, "DELETE FROM outbox WHERE ");
    const isPrefix = ids.length <= target.ids.length && ids.every((id, i) => target.ids[i] === id);
    if (isPrefix) {
      target.ids.splice(0, ids.length);
    } else {
      const done = new Set(ids);
      let w = 0;
      for (const id of target.ids) if (!done.has(id)) target.ids[w++] = id;
      target.ids.length = w;
    }
    const k = `${target.kind} ${target.key}`;
    if (!target.ids.length) {
      if (this.#targets.get(k) === target) this.#targets.delete(k);
      this.#fresh.delete(target);
      if (this.#restored.get(k) === target) this.#restored.delete(k);
    } else if (this.#fresh.has(target)) {
      const first = this.#fresh.get(target)!;
      if (first < target.ids[0]!) this.#fresh.set(target, target.ids[0]!);
    }
  }

  // A payload read may have failed partway through. Keep the backoff of every row in the snapshot.
  maxTries(ids: number[]): number {
    if (!ids.length) return 0;
    let max = 0;
    for (let i = 0; i < ids.length; i += BIND_LIMIT) {
      const part = ids.slice(i, i + BIND_LIMIT);
      const row = this.#db.one(`SELECT MAX(tries) AS n FROM outbox WHERE ${byId(part.length)}`, ...part);
      max = Math.max(max, typeof row?.n === "number" ? row.n : 0);
    }
    return max;
  }

  retry(ids: number[], tries: number, at: number): void {
    this.#write(ids, "UPDATE outbox SET tries = ?, next_at = ? WHERE ", tries, at);
  }

  // A failed storage transaction left the snapshot intact and may have left fresh ids below #through.
  restore(target: Target): void {
    const k = `${target.kind} ${target.key}`;
    if (!target.ids.length) {
      this.#fresh.delete(target);
      if (this.#restored.get(k) === target) this.#restored.delete(k);
      return;
    }
    if (!this.#targets.has(k)) this.#targets.set(k, target);
    this.#restored.set(k, this.#targets.get(k)!);
  }
}
