// Whose a plain library is. Its items, requests, grants and default (`vault_plain_lasts`) are kept under a name
// (`owner`), its person's email; an email may go to another account later, so which account a name belongs to is kept
// beside them by its id, and only that account is given what stands under it:
// - `vault_plain_owners`: name -> account, one library an account. `sub` "": kept for nobody (`email`: the address it
//   was saved under; `why`: "" more than one account used it, `WHY_LOST` the record of who did was damaged).
// - `vault_plain_emails`: the emails each account came with here. One seen before is a device whose credential is from
//   before a change of email: it never takes the name back.
// The name follows the account's email, so a station from before, which goes by the name alone, gives an account its
// own library and nobody else's. The Pion station keeps the same tables (host_vault `plain_accounts.pion`): forward only.
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { To } from "../api/events.ts";

export const PLAIN_ACCOUNTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS vault_plain_owners (ws TEXT NOT NULL,owner TEXT NOT NULL,sub TEXT NOT NULL,email TEXT NOT NULL,why TEXT NOT NULL DEFAULT '',PRIMARY KEY(ws,owner));
CREATE UNIQUE INDEX IF NOT EXISTS vault_plain_owners_by_sub ON vault_plain_owners (ws,sub) WHERE sub<>'';
CREATE TABLE IF NOT EXISTS vault_plain_emails (ws TEXT NOT NULL,email TEXT NOT NULL,sub TEXT NOT NULL,PRIMARY KEY(ws,email,sub));
CREATE INDEX IF NOT EXISTS vault_plain_emails_by_sub ON vault_plain_emails (ws,sub,email);
CREATE TABLE IF NOT EXISTS vault_request_emails (ws TEXT NOT NULL,sub TEXT NOT NULL,email TEXT NOT NULL,PRIMARY KEY(ws,sub,email)) WITHOUT ROWID;
`;

/// An account the station once saw with an email (mesh/seen-devices.ts `accounts`), `at` unix seconds.
export type SeenAccount = { ws: string; sub: string; email: string; at: number };
/// Those seen; null: what is kept of them could not be read, which is never taken for nobody. `lost`: it was damaged once,
/// so one missing from `rows` may still have come.
export type SeenAccounts = () => { rows: SeenAccount[]; lost: boolean } | null;
/// Whose what stands under an email no account has is, by what the station knows; `subs`: those known, none: nobody.
export type Whose = { is: "one" | "several" | "lost" | "unsaid"; subs: string[] };
const WHY_LOST = "seen_lost";

const NOBODY_HAS = "@account.invalid";
const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
/// The name of a library whose account's email is not known now: an address nobody has.
export const parkedName = (sub: string) => `account-${short(sub)}${NOBODY_HAS}`;
/// The name of what is kept for nobody: saved under `email`, which more than one account used.
const heldName = (email: string) => `held-${short(email)}${NOBODY_HAS}`;
const isEmailName = (name: string) => !name.endsWith(NOBODY_HAS);
/// Whether `owner` is a library kept for nobody.
export const isHeldName = (owner: string) => owner.startsWith("held-") && !isEmailName(owner);
/// The person a card for library `name` is for: none named while its account's email is not known.
export const libraryPerson = (name: string | undefined): string | undefined => (name !== undefined && isEmailName(name) ? name : undefined);

export const LIBRARY_BUSY = "the station's store is busy: try again in a moment";
const SEEN_UNREAD = "this station could not read which accounts came to it: open the app again in a moment, then try again";

export const LIBRARY_CHANGED = "whose library this is changed meanwhile: try again";

/// What to do where a chat does not say which of an email's accounts it is of.
export const WHOSE_UNKNOWN_NEXT = ", and this chat does not say which of them started it: start a new chat from the app and ask there.";
/// The most emails of one account its requests are looked for under.
const ACCOUNT_EMAILS_MOST = 20;

/// Why a library is not given now, and what to do.
export class LibraryRefused extends Error {
  readonly status: 403 | 409 | 503;
  constructor(message: string, status: 403 | 409 | 503 = 403) {
    super(message);
    this.status = status;
  }
}

/// The account the name `owner` belongs to in the store `db` ("": kept for nobody); null: no account's yet.
export function nameAccount(db: DatabaseSync, ws: string, owner: string): string | null {
  const row = db.prepare("SELECT sub FROM vault_plain_owners WHERE ws=? AND owner=?").get(ws, owner.toLowerCase()) as { sub: string } | undefined;
  return row?.sub ?? null;
}

export class PlainAccounts {
  readonly #db: DatabaseSync;
  readonly #changed: (ws: string) => void;
  readonly #moved = new Set<(ws: string, from: string, to: string) => void>();
  #moving: [ws: string, from: string, to: string][] = [];
  /// The accounts this station saw, with their emails (mesh/seen-devices.ts); given by whoever knows them.
  seen: SeenAccounts = () => ({ rows: [], lost: false });
  /// Whether `settle` was asked and could not be done yet.
  #due = false;

  /// `changed`: a workspace's items or defaults stand under another name now.
  constructor(db: DatabaseSync, changed: (ws: string) => void) {
    this.#db = db;
    this.#changed = changed;
    db.exec(PLAIN_ACCOUNTS_SCHEMA);
  }

  /// `f` is told, once it is kept, that all under `from` stands under `to`: what is held in memory goes along.
  onMoved(f: (ws: string, from: string, to: string) => void): () => void {
    this.#moved.add(f);
    return () => this.#moved.delete(f);
  }

  #get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.#db.prepare(sql).get(...args) as T | undefined;
  }
  #all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }
  #run(sql: string, ...args: SQLInputValue[]) {
    this.#db.prepare(sql).run(...args);
  }

  #seenNow(): { rows: SeenAccount[]; lost: boolean } {
    const seen = this.seen();
    if (seen === null) throw new LibraryRefused(SEEN_UNREAD, 503);
    return seen;
  }

  /// `f` in one transaction, what it moved told after it is kept.
  #tx<T>(f: () => T): T {
    this.#moving = [];
    let out: T;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      out = f();
      this.#db.exec("COMMIT");
    } catch (e) {
      this.#moving = [];
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw e;
    }
    const moved = this.#moving;
    this.#moving = [];
    for (const m of moved) for (const g of [...this.#moved]) g(...m);
    for (const ws of new Set(moved.map((m) => m[0]))) this.#changed(ws);
    return out;
  }

  /// As `nameAccount`.
  account(ws: string, owner: string): string | null {
    return nameAccount(this.#db, ws, owner);
  }

  /// The name account `sub`'s library is kept under; null: it has none yet.
  #library(ws: string, sub: string): string | null {
    return this.#get<{ owner: string }>("SELECT owner FROM vault_plain_owners WHERE ws=? AND sub=? AND sub<>''", ws, sub)?.owner ?? null;
  }

  /// Up to two accounts that came with `email` here: two are already more than one.
  #emailAccounts(ws: string, email: string): string[] {
    return this.#all<{ sub: string }>("SELECT sub FROM vault_plain_emails WHERE ws=? AND email=? LIMIT 2", ws, email).map((r) => r.sub);
  }

  #note(ws: string, email: string, sub: string) {
    this.#run("INSERT OR IGNORE INTO vault_plain_emails(ws,email,sub) VALUES(?,?,?)", ws, email, sub);
  }

  /// Whether an item or a default stands under `name`.
  #kept(ws: string, name: string): boolean {
    return this.#get("SELECT 1 FROM vault_plain WHERE ws=? AND lower(owner)=? LIMIT 1", ws, name) !== undefined
      || this.#get("SELECT 1 FROM vault_plain_lasts WHERE ws=? AND owner=? LIMIT 1", ws, name) !== undefined;
  }

  #has(table: string): boolean {
    return this.#get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table) !== undefined;
  }

  /// The accounts that started chats of `ws` with `email` (`session_creators`). A creator kept with an address for its
  /// id (one given the chats of the app beside the station) names no account.
  #chatAccounts(ws: string, email: string): string[] {
    if (!this.#has("session_creators") || !this.#has("sessions")) return [];
    const home = this.#has("station_home_ws") ? (this.#get<{ home: string | null }>("SELECT home FROM station_home_ws WHERE id=1")?.home ?? "") : "";
    return this.#all<{ sub: string }>("SELECT DISTINCT c.sub AS sub FROM session_creators c WHERE c.email_lower=? AND EXISTS(SELECT 1 FROM sessions s WHERE s.key=c.session_key AND COALESCE(s.ws,?)=?) LIMIT 50", email, home, ws)
      .map((r) => r.sub.trim()).filter((s) => s !== "" && !s.includes("@"));
  }

  /// Every account this station knows had `email` in `ws`.
  #known(ws: string, email: string, seen: SeenAccount[]): string[] {
    return [...new Set([...this.#chatAccounts(ws, email), ...seen.filter((s) => s.ws === ws && s.email === email).map((s) => s.sub), ...this.#emailAccounts(ws, email)])];
  }

  /// The accounts known with an email in `ws`, asked by email (lower case); null: that cannot be said, what is kept of the
  /// devices damaged or not to be read now. Nothing is written, and no name of a library asked.
  seenBy(ws: string): ((email: string) => string[]) | null {
    const seen = this.seen();
    return seen === null || seen.lost ? null : (email) => this.#known(ws, email, seen.rows);
  }

  /// Whose what stands under `email` (lower case), which no account has, is by all this station knows.
  whose(ws: string, email: string): Whose {
    const { rows, lost } = this.#seenNow();
    const subs = this.#known(ws, email, rows);
    // (the chats are the store's own record: one account by them, and none other by anything, is still an answer)
    if (lost && !(subs.length === 1 && this.#chatAccounts(ws, email).includes(subs[0]!))) return { is: "lost", subs };
    return { is: subs.length === 0 ? "unsaid" : subs.length === 1 ? "one" : "several", subs };
  }

  /// All that is kept under `from` goes under `to`: the items and their bodies, the default (the one said later stands)
  /// and the requests and grants of the plain library. An encrypted vault's are not its.
  #move(ws: string, from: string, to: string) {
    if (from === to) return;
    this.#run("UPDATE vault_plain SET owner=?3,body=CASE WHEN json_valid(body) THEN json_set(body,'$.owner',?3) ELSE body END WHERE ws=?1 AND lower(owner)=?2", ws, from, to);
    this.#run("INSERT INTO vault_plain_lasts(ws,owner,lasts,at) SELECT ws,?3,lasts,at FROM vault_plain_lasts WHERE ws=?1 AND owner=?2 ON CONFLICT(ws,owner) DO UPDATE SET lasts=excluded.lasts,at=excluded.at WHERE excluded.at>vault_plain_lasts.at", ws, from, to);
    this.#run("DELETE FROM vault_plain_lasts WHERE ws=? AND owner=?", ws, from);
    if (this.#has("vault_requests")) this.#run("UPDATE vault_requests SET body=json_set(body,'$.owner',?3) WHERE ws=?1 AND CASE WHEN json_valid(body) THEN json_extract(body,'$.vault')='plain' AND lower(json_extract(body,'$.owner'))=?2 ELSE 0 END", ws, from, to);
    if (this.#has("vault_grants")) this.#run("UPDATE vault_grants SET body=json_set(body,'$.request.owner',?3) WHERE ws=?1 AND CASE WHEN json_valid(body) THEN json_extract(body,'$.request.vault')='plain' AND lower(json_extract(body,'$.request.owner'))=?2 ELSE 0 END", ws, from, to);
    // (the owners kept for chats that moved away: their way back would else name the library of whoever has `from` next)
    if (this.#get("SELECT 1 FROM pragma_table_info('handed_over') WHERE name='vault_owners'") !== undefined && this.#has("station_home_ws")) this.#run("UPDATE handed_over SET vault_owners=(SELECT json_group_array(v) FROM (SELECT DISTINCT CASE WHEN lower(value)=?2 THEN ?3 ELSE value END AS v FROM json_each(handed_over.vault_owners))) WHERE COALESCE(ws,(SELECT home FROM station_home_ws WHERE id=1))=?1 AND CASE WHEN json_valid(vault_owners) THEN EXISTS(SELECT 1 FROM json_each(handed_over.vault_owners) WHERE lower(value)=?2) ELSE 0 END", ws, from, to);
    this.#moving.push([ws, from, to]);
  }

  /// Name `name`, no account's yet, is `sub`'s: joined to the library it has, kept under the name `prefer` where that is
  /// this one.
  #give(ws: string, name: string, sub: string, prefer: string) {
    const has = this.#library(ws, sub);
    if (has === null) {
      this.#run("INSERT INTO vault_plain_owners(ws,owner,sub,email) VALUES(?,?,?,?)", ws, name, sub, isEmailName(name) ? name : "");
    } else if (name !== prefer) {
      this.#move(ws, name, has);
    } else {
      this.#move(ws, has, name);
      this.#run("UPDATE vault_plain_owners SET owner=?3,email=?3 WHERE ws=?1 AND owner=?2", ws, has, name);
    }
    if (isEmailName(name)) this.#note(ws, name, sub);
  }

  /// The name what was saved under `email` is kept under for nobody, `why` once.
  #holdRow(ws: string, email: string, why = ""): string {
    const held = heldName(email);
    this.#run("INSERT OR IGNORE INTO vault_plain_owners(ws,owner,sub,email,why) VALUES(?,?,'',?,?)", ws, held, email, why);
    return held;
  }

  /// What stands under `email` is kept for nobody: no record says which of those known, if any, saved it.
  #hold(ws: string, email: string, { is, subs }: Whose) {
    this.#move(ws, email, this.#holdRow(ws, email, is === "lost" ? WHY_LOST : ""));
    for (const s of subs) this.#note(ws, email, s);
  }

  /// The name goes to nobody: its library is kept for its own account, under an address nobody has.
  #park(ws: string, name: string, sub: string) {
    const parked = parkedName(sub);
    this.#move(ws, name, parked);
    this.#run("UPDATE vault_plain_owners SET owner=?3,email='' WHERE ws=?1 AND owner=?2", ws, name, parked);
  }

  /// The names no account has yet that something stands under, of every workspace.
  #unsettled(): { ws: string; owner: string }[] {
    return this.#all("SELECT n.ws AS ws,n.owner AS owner FROM (SELECT DISTINCT ws,lower(owner) AS owner FROM vault_plain UNION SELECT ws,owner FROM vault_plain_lasts) n WHERE n.owner<>'' AND NOT EXISTS(SELECT 1 FROM vault_plain_owners o WHERE o.ws=n.ws AND o.owner=n.owner) ORDER BY n.ws,n.owner");
  }

  /// Gives each library kept from before to its account, once, as the station starts: later its records say less (a
  /// device's row goes after a month). One account known with the email: its. Several, or the record of them damaged: kept
  /// for nobody. None: left for the first account that comes with it. A second start changes nothing; one that could not
  /// be done is tried again as a library is next asked for.
  settle(): void {
    this.#due = true;
    if (this.#unsettled().length > 0) {
      const rows = this.#seenNow().rows;
      this.#tx(() => {
        for (const { ws, owner: name } of this.#unsettled()) {
          const by = this.whose(ws, name);
          if (by.is === "one") {
            const latest = rows.filter((s) => s.ws === ws && s.sub === by.subs[0]).reduce<SeenAccount | null>((a, s) => (a === null || s.at > a.at ? s : a), null);
            this.#give(ws, name, by.subs[0]!, latest?.email ?? "");
          } else if (by.is !== "unsaid") this.#hold(ws, name, by);
        }
      });
    }
    this.#due = false;
  }

  /// The name `sub`'s library stands under as it is kept now, nothing settled or written; "": none that is known theirs.
  now(ws: string, sub: string, email: string): string {
    const name = email.trim().toLowerCase();
    return (sub === "" ? null : this.#library(ws, sub)) ?? (this.account(ws, name) === null ? name : "");
  }

  /// The name member `sub`, here with `email`, has their plain library under. An email this account came with for the
  /// first time takes the library along; whoever had that name keeps theirs under another.
  libraryOf(ws: string, sub: string, email: string): string {
    if (this.#due) try { this.settle(); } catch {} // (each library asked for is settled below by itself, or said why not)
    const name = email.trim().toLowerCase();
    if (sub === "") {
      if (this.account(ws, name) === null) return name;
      throw new LibraryRefused("this device does not say which account it is: sign in to the app again");
    }
    const quick = (): string | null => {
      const has = this.#library(ws, sub);
      if (has === null) return null;
      return name === "" || this.#get("SELECT 1 FROM vault_plain_emails WHERE ws=? AND email=? AND sub=?", ws, name, sub) !== undefined ? has : null;
    };
    const has = quick();
    if (has !== null) return has;
    if (name === "") throw new LibraryRefused("this device does not say its account's email: sign in to the app again");
    return this.#tx(() => {
      const has = quick();
      if (has !== null) return has;
      if (this.account(ws, name) === null && this.#kept(ws, name)) {
        // (this very device was noted with the email as it came in: it says nothing of who saved these)
        const by = this.whose(ws, name);
        if (by.is === "one") { if (by.subs[0] !== sub) this.#give(ws, name, by.subs[0]!, name); }
        else if (by.is !== "unsaid") this.#hold(ws, name, by);
      }
      const now = this.account(ws, name);
      if (now !== null && now !== sub) this.#park(ws, name, now);
      if (this.account(ws, name) === null) this.#give(ws, name, sub, name);
      else this.#note(ws, name, sub);
      return name;
    });
  }

  /// The account that started `session` as `name`, a lower-case email; "" where the station does not say which.
  creator(session: string, name: string): string {
    if (!this.#has("session_creators")) return "";
    const sub = this.#get<{ sub: string }>("SELECT sub FROM session_creators WHERE session_key=? AND email_lower=?", session, name)?.sub.trim() ?? "";
    return sub.includes("@") ? "" : sub;
  }

  /// The emails account `sub` came with here, and those its requests were kept under (`noteRequest`).
  emailsOf(ws: string, sub: string): string[] {
    return ["vault_plain_emails", "vault_request_emails"].flatMap((table) =>
      this.#all<{ email: string }>(`SELECT email FROM ${table} WHERE ws=? AND sub=? ORDER BY email LIMIT ?`, ws, sub, ACCOUNT_EMAILS_MOST).map((r) => r.email));
  }

  /// A request that says its account `sub` is kept under `email`, so it is found whatever email the account comes with
  /// later. Not in `vault_plain_emails`: a row there says the account came here with the email itself, which its plain
  /// library is settled by.
  noteRequest(ws: string, sub: string, email: string): void {
    const name = email.trim().toLowerCase();
    if (name !== "") this.#run("INSERT OR IGNORE INTO vault_request_emails (ws, sub, email) VALUES (?, ?, ?)", ws, sub, name);
  }

  /// The name of the plain library a chat's asks for `email` go to. The account that started the chat is its creator's;
  /// anyone else is known by their email alone, which must have been one account's only.
  asked(ws: string, session: string, email: string): string {
    const name = email.toLowerCase();
    if (!name.includes("@") || name.includes(":")) return name;
    const from = this.creator(session, name);
    const own = from === "" ? null : this.#library(ws, from);
    if (own !== null) return own;
    const several = () => new LibraryRefused(`More than one account has used ${name} here${WHOSE_UNKNOWN_NEXT}`);
    const free = this.account(ws, name) === null;
    // (what stands under an email no account has is settled by all the station knows, as for a member)
    const by = free && this.#kept(ws, name) ? this.whose(ws, name) : null;
    if (from === "" && by?.is === "lost") throw new LibraryRefused(`This station's record of who used ${name} was damaged${WHOSE_UNKNOWN_NEXT}`);
    const known = from !== "" ? [from] : (by?.subs ?? this.#known(ws, name, []));
    if (known.length > 1) throw several();
    if (known.length === 0) {
      if (free) return name;
      throw several();
    }
    const has = this.#library(ws, known[0]!);
    if (has !== null) return has;
    // (an account that never opened its library here: what stands under its email is its, unless another's or in doubt)
    const mine = by !== null ? by.is === "unsaid" || (by.is === "one" && by.subs[0] === known[0]) : free && this.#chatAccounts(ws, name).every((s) => s === known[0]);
    return mine ? name : parkedName(known[0]!);
  }

  /// Whether the library `name` is account `sub`'s as the store is now. No `sub`: a caller that knows no account, for
  /// which only a name no account has will do.
  holds(ws: string, name: string, sub: string): boolean {
    const is = name === "" ? "" : this.account(ws, name);
    return is === null ? sub === "" : sub !== "" && is === sub;
  }

  /// The one check of every member's step that writes to a plain library, in the transaction that writes: `name` is still
  /// account `sub`'s. It was taken at the entrance, and may have gone to another account since.
  check(ws: string, name: string, sub: string): void {
    if (!this.holds(ws, name, sub)) throw new LibraryRefused(LIBRARY_CHANGED, 409);
  }

  /// `write` in one transaction in which the library is still account `sub`'s (`check`).
  write<T>(ws: string, name: string, sub: string, write: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.check(ws, name, sub);
      const out = write();
      this.#db.exec("COMMIT");
      return out;
    } catch (e) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  /// `read` of a member's plain library under its name, again where that went to another account while it was read (one
  /// that waits, for an index among others). `library`: its name now; "": none that can be said, with none of it read.
  async read<T>(ws: string, sub: string, library: () => string, read: (name: string) => T | Promise<T>): Promise<T> {
    for (let i = 0; i < 3; i++) {
      const name = library();
      const answer = await read(name);
      if (name === "" || this.holds(ws, name, sub)) return answer;
    }
    throw new LibraryRefused(LIBRARY_CHANGED, 409);
  }

  /// How many items saved under `email` are kept for nobody (0: none).
  #heldCount(ws: string, email: string): number {
    return this.#get<{ n: number }>("SELECT count(*) AS n FROM vault_plain WHERE ws=? AND lower(owner)=? AND CASE WHEN json_valid(body) THEN COALESCE(json_extract(body,'$.deleted'),0)=0 ELSE 1 END", ws, heldName(email))?.n ?? 0;
  }

  /// What is kept for nobody of what was saved under `email`, in words; null: nothing.
  heldOf(ws: string, email: string): { count: number; why: string } | null {
    const n = this.#heldCount(ws, email.toLowerCase());
    if (n === 0) return null;
    const lost = this.#get<{ why: string }>("SELECT why FROM vault_plain_owners WHERE ws=? AND owner=?", ws, heldName(email.toLowerCase()))?.why === WHY_LOST;
    const because = lost ? "this station's record of which accounts used that email was damaged" : "more than one account used that email";
    return { count: n, why: `${n} saved under ${email.toLowerCase()} cannot be given to anyone: ${because}, and nothing says whose they are. Whoever needs them: save them again. The old ones are kept on the station, given to nobody.` };
  }

  /// What is kept for nobody of what account `sub` may have saved; null: nothing.
  heldFor(ws: string, sub: string): { count: number; why: string } | null {
    const all = this.#all<{ email: string }>("SELECT o.email AS email FROM vault_plain_owners o JOIN vault_plain_emails e ON e.ws=o.ws AND e.email=o.email AND e.sub=? WHERE o.ws=? AND o.sub='' LIMIT 20", sub, ws)
      .flatMap(({ email }) => this.heldOf(ws, email) ?? []);
    return all.length === 0 ? null : { count: all.reduce((n, h) => n + h.count, 0), why: all.map((h) => h.why).join(" ") };
  }

  /// Whom a change of what stands under `owner` is told: its account's devices, whatever email they came with.
  to(ws: string, owner: string): To {
    const sub = this.account(ws, owner);
    return sub !== null && sub !== "" ? { workspace: ws, subs: [sub] } : { workspace: ws, email: owner };
  }

  /// What a move says of the library `owner` beside its items: its account, the address of one kept for nobody and why, or
  /// that no account has it yet. A station from before reads none of it.
  said(ws: string, owner: string): { plainSub?: string; plainHeld?: string; plainHeldWhy?: string; plainNone?: true } {
    const r = this.#get<{ sub: string; email: string; why: string }>("SELECT sub,email,why FROM vault_plain_owners WHERE ws=? AND owner=?", ws, owner.toLowerCase());
    return r === undefined ? { plainNone: true } : r.sub !== "" ? { plainSub: r.sub } : { plainHeld: r.email, plainHeldWhy: r.why };
  }

  /// The name a library another station moves here (`owner` there) is kept under, as `move` says of it (`said`): its
  /// account's here; for nobody, one kept for nobody there; and one no account had there is settled as one kept here from
  /// before. A station from before says none of these: refused, never guessed.
  arrived(ws: string, owner: string, move: { plainSub?: unknown; plainHeld?: unknown; plainHeldWhy?: unknown; plainNone?: unknown }): string {
    const name = owner.toLowerCase();
    const word = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const sub = word(move.plainSub), held = word(move.plainHeld);
    if (held === "" && sub === "" && move.plainNone !== true) throw new LibraryRefused("the station these secrets come from is of a version that does not say whose they are: update that station, then move them again");
    return this.#tx(() => {
      if (held !== "") return this.#holdRow(ws, held.toLowerCase(), word(move.plainHeldWhy));
      const free = this.account(ws, name) === null;
      if (sub !== "") {
        const has = this.#library(ws, sub);
        if (has !== null) return has;
        const to = free && !this.#kept(ws, name) ? name : parkedName(sub);
        this.#give(ws, to, sub, to);
        return to;
      }
      const by = this.whose(ws, name);
      if (by.is === "one") {
        const has = this.#library(ws, by.subs[0]!);
        if (has !== null) return has;
        if (free) this.#give(ws, name, by.subs[0]!, name);
      }
      return free && (by.is === "one" || by.is === "unsaid") ? name : this.#holdRow(ws, name, by.is === "lost" ? WHY_LOST : "");
    });
  }
}
