// The emails each account came with here (`account_emails`, Pion host_sessions `account_emails.pion`): kept though the
// account's email changes, so what is kept by an email alone can be told whose it was. Only kept: nothing reads it yet.
// The vault's `vault_plain_emails` is another record: there an email not seen before is what takes an account's library
// along, so noting one as a member merely connects would leave the library behind; nor does it say when.
import type { DatabaseSync } from "node:sqlite";
import { wall } from "../ops/fibers.ts";

/// A pair seen again within this long is not written again.
const AGAIN_MS = 3_600_000;
/// One that could not be written is tried again after this long, with the member's next request.
const RETRY_MS = 60_000;

/// (a time of 0 is one not known, as the mesh keeps an email an account had before: it takes the place of none)
const KEEP = `INSERT INTO account_emails(ws,sub,email,first_at,last_at) VALUES(?1,?2,?3,?4,?4)
  ON CONFLICT(ws,sub,email) DO UPDATE SET first_at=CASE WHEN first_at=0 OR excluded.first_at=0 THEN first_at ELSE MIN(first_at,excluded.first_at) END,last_at=MAX(last_at,excluded.last_at)`;

/// An account the mesh saw with an email (mesh/seen-devices.ts `accounts`), `at` unix seconds.
type Seen = { ws: string; sub: string; email: string; at: number };

/// Whether `sub` names an account: an address is no account's id.
const namesAccount = (ws: string, sub: string, email: string) => ws !== "" && sub !== "" && !sub.includes("@") && email !== "";

export class AccountEmails {
  readonly #db: DatabaseSync;
  /// What the mesh saw before (it lets go of a device after a month); null while it cannot be read.
  readonly #seen: () => { rows: Seen[] } | null;
  /// When each (workspace, account, email) is written next.
  readonly #next = new Map<string, number>();
  #taken = false;

  constructor(db: DatabaseSync, seen: () => { rows: Seen[] } | null = () => ({ rows: [] })) {
    this.#db = db;
    this.#seen = seen;
  }

  #keep(ws: string, sub: string, email: string, at: number): void {
    this.#db.prepare(KEEP).run(ws, sub, email, at);
  }

  /// Takes what the mesh saw before, once a process; what cannot be read or written now is tried again as a member
  /// comes with an email not kept yet.
  takeSeen(): void {
    if (this.#taken) return;
    const seen = this.#seen();
    if (seen === null) return;
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      for (const r of seen.rows) if (namesAccount(r.ws, r.sub, r.email)) this.#keep(r.ws, r.sub, r.email, r.at * 1000);
      this.#db.exec("COMMIT");
      this.#taken = true;
    } catch {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
    }
  }

  /// Member `who` asks something, by a way whose credential was checked (straight or through a hub). Never throws.
  /// `now`: the machine's time, as the mesh's own record of devices is stamped (never the admin API's clock, whose
  /// reads a request without a key must not add to).
  came(who: { workspace: string; sub: string; email: string }, now: number = wall.now()): void {
    const email = who.email.trim().toLowerCase();
    if (!namesAccount(who.workspace, who.sub, email)) return;
    const key = `${who.workspace}\0${who.sub}\0${email}`;
    if (now < (this.#next.get(key) ?? -Infinity)) return;
    this.takeSeen();
    let after = AGAIN_MS;
    try {
      this.#keep(who.workspace, who.sub, email, now);
    } catch {
      after = RETRY_MS;
    }
    this.#next.set(key, now + after);
  }
}
