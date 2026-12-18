// One enterprise org's audit log, on an object of its own (named by the org's id), off the Directory's storage: what
// grows with every change an org's people make never holds the Directory's answers behind its output gate. The
// Directory writes each event into its outbox in the same transaction as the change it records (directory/orgs.ts
// `#audit`), and delivers it here as it delivers to accounts and stations (in order, again until it gets there): an
// event is kept once by its id however often it comes.
import { DurableObject } from "cloudflare:workers";
import type { Delivery } from "./directory/types";
import type { Env } from "./env";
import type { OrgAuditEvent } from "./types";

/** What a read of the log asks: newest first, from `cursor` (the last page's `next_cursor`), of an action, an actor (sub
 * or email), a target (id), and a time range (`from` and `to`, seconds, both inclusive). */
export type OrgAuditQuery = { cursor?: string | null; limit?: number; action?: string | null; actor?: string | null; target?: string | null; from?: number | null; to?: number | null };

/** The most a page holds, and the most one export holds. */
export const AUDIT_PAGE_MOST = 200;
export const AUDIT_EXPORT_MOST = 10_000;

/** What only the operator does to an org (directory/orgs.ts `adminCreateOrg`, `adminUpdateOrg`). */
const OPERATOR_ACTIONS = ["org.create", "org.suspend", "org.resume"] as const;

const COLUMNS = ["id", "created_at", "actor_sub", "actor_email", "action", "target_kind", "target_id", "target_label", "detail"] as const;

export class OrgAudit extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, actor_sub TEXT NOT NULL, actor_email TEXT NOT NULL, action TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, target_label TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_events_by_time ON audit_events (created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS audit_events_by_action ON audit_events (action, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS audit_events_by_actor ON audit_events (actor_email, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS audit_events_by_actor_sub ON audit_events (actor_sub, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS audit_events_by_target ON audit_events (target_id, created_at DESC, id DESC);
    `);
  }

  /** What the Directory's outbox brings (`audit`), each event kept once (`INSERT OR IGNORE` by id). */
  deliver(_org: string, body: Delivery): { live: boolean } {
    const events = body.audit ?? [];
    if (events.length > 0) {
      this.ctx.storage.transactionSync(() => {
        for (const e of events) {
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO audit_events (${COLUMNS.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            e.id, e.created_at, e.actor_sub, e.actor_email, e.action, e.target_kind, e.target_id, e.target_label, e.detail,
          );
        }
      });
    }
    // (nothing holds a socket here: `live` only says to the outbox that nothing is to be forgotten)
    return { live: true };
  }

  /** A page of the log, newest first, and the cursor of the next (null: none). */
  list(query: OrgAuditQuery): { events: OrgAuditEvent[]; next_cursor: string | null } {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50) || 50, 1), AUDIT_PAGE_MOST);
    const rows = this.#read(query, limit + 1);
    const more = rows.length > limit;
    const events = more ? rows.slice(0, limit) : rows;
    const last = events.at(-1);
    return { events, next_cursor: more && last ? `${last.created_at}.${last.id}` : null };
  }

  /** The log as a file: JSON lines or CSV (RFC 4180), newest first, from `cursor` like a page, at most `most` events
   * (AUDIT_EXPORT_MOST); `truncated` where it held more, and `next_cursor` where the next batch begins (org-api.ts says
   * them in `x-truncated` and `x-next-cursor`), so a log of any size is exported batch by batch, each event once. */
  exportEvents(query: OrgAuditQuery, format: "jsonl" | "csv", most: number = AUDIT_EXPORT_MOST): { body: string; truncated: boolean; next_cursor: string | null } {
    const limit = Math.min(Math.max(Math.trunc(most) || AUDIT_EXPORT_MOST, 1), AUDIT_EXPORT_MOST);
    const read = this.#read(query, limit + 1);
    const truncated = read.length > limit;
    const rows = truncated ? read.slice(0, limit) : read;
    const last = rows.at(-1);
    return { body: this.#file(rows, format), truncated, next_cursor: truncated && last ? `${last.created_at}.${last.id}` : null };
  }

  #file(rows: OrgAuditEvent[], format: "jsonl" | "csv"): string {
    if (format === "jsonl") return rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
    const cell = (v: unknown) => {
      const text = typeof v === "string" && /^ *[=+@\t\r\n-]/.test(v) ? "'" + v : String(v);
      return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    return [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
  }

  #read(query: OrgAuditQuery, limit: number): OrgAuditEvent[] {
    // (the operator's acts written here before they were kept in the platform's `admin_audit` alone, never shown)
    const where: string[] = [`action NOT IN (${OPERATOR_ACTIONS.map(() => "?").join(", ")})`];
    const args: SqlStorageValue[] = [...OPERATOR_ACTIONS];
    if (query.cursor) {
      const match = /^(\d+)\.([0-9A-Za-z_-]{1,64})$/.exec(query.cursor);
      if (!match) throw new Error("invalid_cursor");
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      args.push(Number(match[1]), Number(match[1]), match[2]!);
    }
    if (query.action) {
      where.push("action = ?");
      args.push(query.action);
    }
    if (query.actor) {
      where.push("(actor_sub = ? OR actor_email = ?)");
      args.push(query.actor, query.actor.toLowerCase());
    }
    if (query.target) {
      where.push("target_id = ?");
      args.push(query.target);
    }
    if (typeof query.from === "number") {
      where.push("created_at >= ?");
      args.push(query.from);
    }
    if (typeof query.to === "number") {
      where.push("created_at <= ?");
      args.push(query.to);
    }
    return this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT ${COLUMNS.join(", ")} FROM audit_events WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...args, limit,
    ).toArray() as unknown as OrgAuditEvent[];
  }
}
