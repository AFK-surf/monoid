// The emails each account came with here (`account_emails`, Pion host_sessions `account_emails.pion`): kept though the
// account's email changes, so what is kept by an email alone can be told whose it was: a row's author as
// it is read (Pion readops_core `accounts.pion`), a person's own marks as it is first kept (account-marks.ts).
// The vault's `vault_plain_emails` is another record: there an email not seen before is what takes an account's library
// along, so noting one as a member merely connects would leave the library behind; nor does it say when.
import type { DatabaseSync } from "node:sqlite";
import { wall } from "../ops/fibers.ts";
import { LOCAL_WORKSPACE, settleAccount } from "./account-marks.ts";

/// A pair seen again within this long is not written again.
const AGAIN_MS = 3_600_000;
/// One that could not be written is tried again after this long, with the member's next request.
const RETRY_MS = 60_000;

/// `cred_iat`: when its credential was issued, unix seconds (0: not said); `settled`: whether the marks kept by it are
/// dealt with; `shown`: the email in the case the credential says it. ?8: it is a use of ?4, not only a word that there was
/// one.
/// (a time of 0 is one not known, as the mesh keeps an email an account had before: it takes the place of none)
const KEEP = `INSERT INTO account_emails(ws,sub,email,first_at,last_at,cred_iat,settled,shown) VALUES(?1,?2,?3,?4,?4,?5,?6,?7)
  ON CONFLICT(ws,sub,email) DO UPDATE SET first_at=CASE WHEN first_at=0 OR excluded.first_at=0 THEN first_at ELSE MIN(first_at,excluded.first_at) END,
    last_at=CASE WHEN ?8 OR last_at=0 THEN MAX(last_at,excluded.last_at) ELSE last_at END,
    shown=CASE WHEN excluded.shown<>'' AND (shown='' OR excluded.cred_iat>=cred_iat) THEN excluded.shown ELSE shown END,
    cred_iat=MAX(cred_iat,excluded.cred_iat),settled=MAX(settled,excluded.settled)`;

/// An account the mesh saw with an email (mesh/seen-devices.ts `accounts`), `at` unix seconds.
type Seen = { ws: string; sub: string; email: string; at: number };

/// Whether `sub` in `ws` names an account: the app beside the station signs in to none, and an address is no account's id.
const namesAccount = (ws: string, sub: string, email: string) => ws !== "" && ws !== LOCAL_WORKSPACE && sub !== "" && !sub.includes("@") && email !== "";

export class AccountEmails {
  readonly #db: DatabaseSync;
  /// What the mesh saw before (it lets go of a device after a month); null while it cannot be read.
  readonly #seen: () => { rows: Seen[] } | null;
  /// The station's home workspace ("": none).
  readonly #home: () => string;
  /// When each (workspace, account, email) is written next, and the newest credential it was written with
  /// (null after a failed write so retry backoff is never bypassed by a newer credential).
  readonly #next = new Map<string, { at: number; iat: number | null }>();
  #taken = false;

  constructor(db: DatabaseSync, seen: () => { rows: Seen[] } | null = () => ({ rows: [] }), home: () => string = () => "") {
    this.#db = db;
    this.#home = home;
    this.#seen = seen;
  }

  #keep(ws: string, sub: string, email: string, at: number, iat = 0, settled = 0, shown = "", live = false): void {
    this.#db.prepare(KEEP).run(ws, sub, email, at, iat, settled, shown, live ? 1 : 0);
  }

  /// Takes what the mesh saw before, once a process; what cannot be read or written now is tried again as a member
  /// comes with an email not kept yet. A device is seen though its credential is from before a change: an email kept
  /// already keeps its last time.
  takeSeen(): void {
    if (this.#taken) return;
    const seen = this.#seen();
    if (seen === null) return;
    // (one account on several devices: the last of them says the last time)
    const rows = seen.rows.filter((r) => namesAccount(r.ws, r.sub, r.email)).sort((a, b) => b.at - a.at);
    if (rows.length === 0) {
      this.#taken = true;
      return;
    }
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      for (const r of rows) this.#keep(r.ws, r.sub, r.email, r.at * 1000);
      this.#db.exec("COMMIT");
      this.#taken = true;
    } catch {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
    }
  }

  /// Member `who` asks something, by a way whose credential was checked (straight or through a hub), the newest of theirs
  /// issued at `iat`. Whom to tell: the emails whose marks changed by it, `EVERYONE` where who rows are by did. Never
  /// throws.
  /// `now`: the machine's time, as the mesh's own record of devices is stamped (never the admin API's clock, whose
  /// reads a request without a key must not add to).
  came(who: { workspace: string; sub: string; email: string }, now: number = wall.now(), iat = 0): Iterable<string> {
    const email = who.email.trim().toLowerCase();
    if (!namesAccount(who.workspace, who.sub, email)) return [];
    const key = `${who.workspace}\0${who.sub}\0${email}`;
    const next = this.#next.get(key);
    if (next !== undefined && now < next.at && (next.iat === null || iat <= next.iat)) return [];
    this.takeSeen();
    let after = AGAIN_MS;
    let savedIat: number | null = iat;
    let told: Iterable<string> = [];
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      told = settleAccount(this.#db, { ws: who.workspace, sub: who.sub, email }, now, iat, this.#home(), (at, live) => this.#keep(who.workspace, who.sub, email, at, iat, 1, who.email.trim(), live));
      this.#db.exec("COMMIT");
    } catch {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      told = [];
      after = RETRY_MS;
      savedIat = null;
    }
    this.#next.set(key, { at: now + after, iat: savedIat });
    return told;
  }
}
