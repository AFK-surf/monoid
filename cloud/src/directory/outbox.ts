import type { DirectorySql } from "./db";
import type { OutboxKind, Row } from "./types";

/** A delivery's kind and key with its outbox ids; `K` the kinds the Directory keeps (this cloud's `OutboxKind`). */
export type Target<K extends string = OutboxKind> = { kind: K; key: string; ids: number[] };

const BIND_LIMIT = 100;
const byId = (n: number) => n === 1 ? "id = ?" : `id IN (${Array(n).fill("?").join(",")})`;

/**
 * Only the ids are kept here. The outbox is durable, including the payload, retry count and deadline.
 * No persistent target index: it would cost another write on both insertion and deletion of every delivery.
 */
export class DirectoryOutbox<K extends string = OutboxKind> {
  readonly #db: DirectorySql;
  readonly #targets = new Map<string, Target<K>>();
  #through: number | undefined;
  #lastFlush: number | undefined;
  #fresh = new Map<Target<K>, number>();

  constructor(db: DirectorySql) {
    this.#db = db;
  }

  // After the step, never in deliver's transaction: a rolled-back AUTOINCREMENT id may be used again.
  // The first read includes everything a restart interrupted. Later reads only visit new rows.
  #collect(): void {
    const rows = this.#db.rows("SELECT id, kind, key, tries FROM outbox WHERE id > ? ORDER BY id", this.#through ?? 0);
    this.#through ??= 0;
    for (const row of rows) {
      const id = row.id as number, kind = row.kind as Target<K>["kind"], key = row.key as string;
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
    if (this.#fresh.size) {
      if (this.#lastFlush === undefined) return 0;
      // Restored after a failed write: the sender already requested a backoff. Do not replace it with
      // an immediate alarm for those same rows. Keep the earliest retry that was not due in that flush.
      return this.#db.one("SELECT MIN(next_at) AS at FROM outbox WHERE tries > 0 AND next_at > ?", this.#lastFlush)!.at as number | null;
    }
    return this.#db.one("SELECT MIN(next_at) AS at FROM outbox WHERE tries > 0")!.at as number | null;
  }

  due(now: number): Iterable<Target<K>> {
    this.#collect();
    if (!this.#targets.size) return [];
    const retries = this.#db.rows("SELECT id, kind, key FROM outbox INDEXED BY outbox_retry WHERE tries > 0 AND next_at <= ?", now);
    this.#lastFlush = now;
    const ready = this.#fresh;
    this.#fresh = new Map();
    // A retry or restored target can precede a fresh row. Dispatch by first due id, not insertion or deadline order.
    for (const row of retries) {
      const target = this.#targets.get(`${row.kind} ${row.key}`)!;
      ready.set(target, Math.min(ready.get(target) ?? Infinity, row.id as number));
    }
    if (ready.size <= 1) return ready.keys();
    return [...ready.keys()].sort((a, b) => ready.get(a)! - ready.get(b)!);
  }

  // Snapshot only this target's prefix. A later flush may append ids while the send is in flight.
  read(ids: number[]): Row[] {
    if (ids.length === 1) return this.#db.rows("SELECT id, body, tries FROM outbox WHERE id = ?", ids[0]!);
    const rows: Row[] = [];
    for (let i = 0; i < ids.length; i += BIND_LIMIT) {
      const part = ids.slice(i, i + BIND_LIMIT);
      rows.push(...this.#db.rows(`SELECT id, body, tries FROM outbox WHERE ${byId(part.length)} ORDER BY id`, ...part));
    }
    return rows;
  }

  #write(ids: number[], sql: string, ...values: number[]): void {
    const limit = BIND_LIMIT - values.length;
    if (ids.length <= limit) return this.#db.run(sql + byId(ids.length), ...values, ...ids);
    this.#db.ctx.storage.transactionSync(() => {
      for (let i = 0; i < ids.length; i += limit) {
        const part = ids.slice(i, i + limit);
        this.#db.run(sql + byId(part.length), ...values, ...part);
      }
    });
  }

  sent(target: Target<K>, ids: number[]): void {
    this.#write(ids, "DELETE FROM outbox WHERE ");
    target.ids.splice(0, ids.length);
    if (!target.ids.length) this.#targets.delete(`${target.kind} ${target.key}`);
  }

  // A payload read may have failed partway through. Keep the backoff of every row in the snapshot.
  maxTries(ids: number[]): number {
    let max = 0;
    for (let i = 0; i < ids.length; i += BIND_LIMIT) {
      const part = ids.slice(i, i + BIND_LIMIT);
      const row = this.#db.one(`SELECT MAX(tries) AS n FROM outbox WHERE ${byId(part.length)}`, ...part);
      max = Math.max(max, row!.n as number);
    }
    return max;
  }

  retry(ids: number[], tries: number, at: number): void {
    this.#write(ids, "UPDATE outbox SET tries = ?, next_at = ? WHERE ", tries, at);
  }

  // A failed storage transaction left the snapshot intact and may have left fresh ids below #through.
  restore(target: Target<K>): void {
    this.#fresh.set(target, target.ids[0]!);
  }
}
