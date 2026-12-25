// A person's own marks (what they read, pinned, hid …) are kept by email, and an email changes or goes to another
// account (Pion host_sessions `account_marks.pion`, the same statements). As `account_emails` first says so, in its
// transaction, they are given to who made them: never as they are read, and never without a sign they are another's.
//
// - An account comes with a new email: its marks are copied there, the old ones left.
// - An email comes to another account: what the one before left under it goes to that account's email of now, else is
//   put by under `PARKED` + its id until it comes with one.
// - Whose they are cannot be told: they are put by under `UNCLAIMED` + the email, nobody's, and not deleted.
//
// Marks are read by the email in the very case a member's credential says it (`shown`), so that is where they go.
import type { DatabaseSync } from "node:sqlite";

/// Among the emails to tell: everyone, as what the station says of who wrote and began what changed.
export const EVERYONE = "*";
const PARKED = "account:";
const UNCLAIMED = "unclaimed:";
/// A use is written down at most this often, so an email's last one may be this much later than the station says.
const AGAIN_MS = 3_600_000;
/// The app beside the station's workspace (Pion host_mesh `LOCAL_WORKSPACE`), of no account.
export const LOCAL_WORKSPACE = "00000000000000000000000000";

/// A table of marks: its statement copying what ?1 has to ?2, a row there already keeping (`{of}`: `ROW` or none), and
/// whether a row says when it was made. In this order: a mention is not brought to one who read past it.
type MarkTable = { name: string; copy: string; timed?: true; /** Kept by the email in lower case, whatever case the member's comes in. */ lower?: true };

const TABLES: MarkTable[] = [
  { name: "reads", timed: true, copy: "INSERT INTO reads(viewer,thread,n,at) SELECT ?2,thread,n,at FROM reads m WHERE m.viewer=?1{of} ON CONFLICT(viewer,thread) DO UPDATE SET n=MAX(n,excluded.n),at=MAX(at,excluded.at)" },
  { name: "pins", timed: true, copy: "INSERT OR IGNORE INTO pins(viewer,session,at,folder) SELECT ?2,session,at,folder FROM pins m WHERE m.viewer=?1{of}" },
  // (what was hidden and what is shown are one choice: the one made with the new email stands)
  { name: "hidden_chats", copy: "INSERT OR IGNORE INTO hidden_chats(viewer,thread) SELECT ?2,thread FROM hidden_chats m WHERE m.viewer=?1{of} AND NOT EXISTS(SELECT 1 FROM shown_chats o WHERE o.viewer=?2 AND o.thread=m.thread)" },
  { name: "shown_chats", copy: "INSERT OR IGNORE INTO shown_chats(viewer,thread) SELECT ?2,thread FROM shown_chats m WHERE m.viewer=?1{of} AND NOT EXISTS(SELECT 1 FROM hidden_chats o WHERE o.viewer=?2 AND o.thread=m.thread)" },
  { name: "muted_chats", lower: true, copy: "INSERT OR IGNORE INTO muted_chats(viewer,thread) SELECT ?2,thread FROM muted_chats m WHERE m.viewer=?1{of}" },
  { name: "kept_chats", copy: "INSERT OR IGNORE INTO kept_chats(viewer,thread) SELECT ?2,thread FROM kept_chats m WHERE m.viewer=?1{of}" },
  { name: "dismissed", timed: true, copy: "INSERT OR IGNORE INTO dismissed(viewer,thread,n,at) SELECT ?2,thread,n,at FROM dismissed m WHERE m.viewer=?1{of}" },
  { name: "thread_mentions", timed: true, lower: true, copy: "INSERT INTO thread_mentions(viewer,thread,n,at) SELECT ?2,thread,n,at FROM thread_mentions m WHERE m.viewer=?1{of} AND NOT EXISTS(SELECT 1 FROM reads r WHERE r.viewer IN (?2,?3) AND r.thread=m.thread AND r.n>=m.n) ON CONFLICT(viewer,thread) DO UPDATE SET n=MAX(n,excluded.n),at=MAX(at,excluded.at)" },
  { name: "identities", timed: true, copy: "INSERT OR IGNORE INTO identities(viewer,slack_user,at) SELECT ?2,slack_user,at FROM identities m WHERE m.viewer=?1{of}" },
];

/// The names `email` is kept by in `table`, in whatever case its member's came: by a seek a viewer, never every row.
function namesOf(db: DatabaseSync, table: string, email: string): string[] {
  if (email.startsWith(PARKED)) return db.prepare(`SELECT 1 FROM ${table} WHERE viewer=?1 LIMIT 1`).get(email) === undefined ? [] : [email];
  return db.prepare(`WITH RECURSIVE v(viewer) AS (SELECT (SELECT viewer FROM ${table} ORDER BY viewer LIMIT 1) UNION ALL SELECT (SELECT viewer FROM ${table} WHERE viewer>v.viewer ORDER BY viewer LIMIT 1) FROM v WHERE v.viewer IS NOT NULL) SELECT viewer FROM v WHERE lower(trim(viewer))=?1`)
    .all(email).map((r) => r.viewer as string);
}

/// An account with an email, in every workspace here (an account is one in all of them). `shown`: the email as the
/// newest credential with it says it ("": none did).
type Pair = { sub: string; email: string; first: number; last: number; iat: number; settled: boolean; shown: string; shownBy: [number, number] };
type Row = { sub: string; email: string; first_at: number; last_at: number; cred_iat: number; settled: number; shown: string };

/// Whether an account came with an email later than with another (or than another account came with it): by when its
/// newest credential was issued (`iat`, unix seconds), else (0: not said) by when it was last seen (unix ms). A device
/// keeps a credential from before a change for weeks: seen today, it says nothing newer than its issue (Pion
/// readops_core `account_newer`).
const newer = (a: Pair, b: Pair) => {
  const [at, than] = [a, b].map((p) => (p.iat > 0 ? p.iat * 1000 : p.last)) as [number, number];
  return at > than || (at === than && a.last > b.last);
};
const newest = (ps: Pair[]): Pair | undefined => ps.reduce<Pair | undefined>((best, p) => (best === undefined || newer(p, best) ? p : best), undefined);

class Pairs {
  /// By account, then email.
  readonly all: Pair[];
  readonly #holds = new Map<string, Pair>();
  readonly #now = new Map<string, Pair>();
  constructor(all: Pair[]) {
    this.all = all;
    for (const p of all) {
      for (const [of, key] of [[this.#holds, p.email], [this.#now, p.sub]] as const) {
        const best = of.get(key);
        if (best === undefined || newer(p, best)) of.set(key, p);
      }
    }
  }
  static read(db: DatabaseSync): Pairs {
    const by = new Map<string, Pair>();
    for (const r of db.prepare("SELECT sub,email,first_at,last_at,cred_iat,settled,shown FROM account_emails ORDER BY sub,email").all() as Row[]) {
      const key = `${r.sub}\0${r.email}`;
      const p = by.get(key) ?? { sub: r.sub, email: r.email, first: r.first_at, last: r.last_at, iat: r.cred_iat, settled: false, shown: "", shownBy: [0, 0] };
      by.set(key, p);
      if (r.first_at > 0 && (p.first <= 0 || r.first_at < p.first)) p.first = r.first_at;
      p.last = Math.max(p.last, r.last_at);
      p.iat = Math.max(p.iat, r.cred_iat);
      p.settled ||= r.settled !== 0;
      if (r.shown !== "" && (p.shown === "" || r.cred_iat > p.shownBy[0] || (r.cred_iat === p.shownBy[0] && r.last_at > p.shownBy[1]))) {
        p.shown = r.shown;
        p.shownBy = [r.cred_iat, r.last_at];
      }
    }
    return new Pairs([...by.values()]);
  }
  /// As it is once `sub` comes with `email` by a credential issued at `iat`.
  with(sub: string, email: string, iat: number, now: number): Pairs {
    const come: Pair = { sub, email, first: now, last: now, iat, settled: true, shown: "", shownBy: [0, 0] };
    const there = this.all.find((p) => p.sub === sub && p.email === email);
    if (there === undefined) return new Pairs([...this.all, come]);
    return new Pairs(this.all.map((p) => (p === there ? { ...p, last: Math.max(p.last, now), iat: Math.max(p.iat, iat) } : p)));
  }
  of(email: string): Pair[] {
    return this.all.filter((p) => p.email === email);
  }
  /// The account `email` is of now.
  holder(email: string): string {
    return this.#holds.get(email)?.sub ?? "";
  }
  /// The email account `sub` has now ("": none known).
  current(sub: string): string {
    return this.#now.get(sub)?.email ?? "";
  }
  /// Where the marks of account `sub` go: by its email of now while that is its own, else put by.
  place(sub: string): string {
    const p = this.#now.get(sub);
    return p !== undefined && this.holder(p.email) === sub ? p.shown || p.email : PARKED + sub;
  }
  /// The case the marks of `sub` by its `email` are kept in, as its newest credential says it ("": not said).
  shown(sub: string, email: string): string {
    return this.all.find((p) => p.sub === sub && p.email === email)?.shown ?? "";
  }
  /// The account the marks under `email` were of before `next` came with it; null where it cannot be told among several.
  leftBy(email: string, next: string): string | null {
    const others = this.of(email).filter((p) => p.sub !== next);
    if (others.length === 1) return others[0]!.sub;
    const top = newest(others);
    // (one had it, and nothing says when: it may be the last)
    if (top === undefined || others.some((p) => (p.iat <= 0 && p.last <= 0) || (p !== top && !newer(top, p)))) return null;
    return top.sub;
  }
  /// Who the station says rows are by, as far as an email alone does not: changed, every list says them anew.
  naming(): string {
    const had = new Map<string, number>();
    for (const p of this.all) had.set(p.email, (had.get(p.email) ?? 0) + 1);
    return JSON.stringify(this.all.filter((p) => had.get(p.email)! > 1 || this.current(p.sub) !== p.email).map((p) => [p.sub, p.email, this.holder(p.email), this.place(p.sub).toLowerCase()]));
  }
}

const isEmail = (name: string) => name.includes("@") && !name.includes(":");

/// What moves marks in one transaction, and whom to tell of it.
class Mover {
  readonly told: string[] = [];
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  tell(name: string): void {
    if ((name === EVERYONE || isEmail(name)) && !this.told.some((t) => t.toLowerCase() === name.toLowerCase())) this.told.push(name);
  }

  /// Brings the marks kept by the very name `name` to `to`, `row` alone where one is named; `leave`: those stay there too.
  bringName(t: MarkTable, name: string, to: string, leave: boolean, row?: number): void {
    const dest = t.lower && !to.startsWith(PARKED) ? to.toLowerCase() : to;
    if (name === dest) return;
    const by = row === undefined ? [] : [row];
    // (?3 is named in every statement so each takes the same list)
    const into = this.db.prepare(t.copy.replace("{of}", `${row === undefined ? "" : " AND m.rowid=?4"} AND ?3=?3`)).run(name, dest, to, ...by);
    if (Number(into.changes) > 0) this.tell(to);
    if (leave) return;
    this.db.prepare(`DELETE FROM ${t.name} WHERE viewer=?1${row === undefined ? "" : " AND rowid=?2"}`).run(name, ...by);
    this.tell(name);
  }

  /// Brings all the marks of `from`, in whatever case they are kept, to `to`.
  bring(from: string, to: string, leave: boolean): void {
    for (const t of TABLES) for (const name of namesOf(this.db, t.name, from)) this.bringName(t, name, to, leave);
  }

  /// Two accounts had `email` before the station told their marks apart: those that say when they were made go by when
  /// each had it, the others to nobody.
  split(pairs: Pairs, email: string): void {
    const holder = pairs.holder(email);
    const uses = pairs.of(email).map((p) => ({ ...p, has: p.sub === holder }));
    for (const t of TABLES) {
      for (const name of namesOf(this.db, t.name, email)) {
        if (!t.timed) {
          this.bringName(t, name, UNCLAIMED + email, false);
          continue;
        }
        for (const r of this.db.prepare(`SELECT rowid AS id,at FROM ${t.name} WHERE viewer=?1`).all(name) as { id: number; at: number }[]) {
          const sub = accountAt(uses, r.at);
          if (sub !== holder) this.bringName(t, name, sub === null ? UNCLAIMED + email : pairs.place(sub), false, r.id);
        }
      }
    }
  }

  /// What was noted before it was dealt with (by a station from before, or by the mesh): an email two had is split, and
  /// an account's marks under its emails of before are copied to its email of now.
  settleNoted(home: string): void {
    const open = Pairs.read(this.db).all.filter((p) => !p.settled);
    if (open.length === 0) return;
    const emails = new Set(open.map((p) => p.email));
    for (const e of emails) noteCreators(this.db, e, "", home);
    const pairs = Pairs.read(this.db);
    for (const e of emails) if (pairs.of(e).length > 1) this.split(pairs, e);
    for (const sub of new Set(open.map((p) => p.sub))) {
      const to = pairs.current(sub);
      if (pairs.holder(to) !== sub) continue;
      // (the newest first: a mark there already stays)
      let left = pairs.all.filter((p) => p.sub === sub && p.email !== to && pairs.holder(p.email) === sub);
      for (let p = newest(left); p !== undefined; p = newest(left)) {
        this.bring(p.email, pairs.place(sub), true);
        left = left.filter((o) => o !== p);
      }
    }
    this.db.exec("UPDATE account_emails SET settled=1 WHERE settled=0");
  }

  /// The marks that go to another as `sub` came with `email`.
  handOver(was: Pairs, pairs: Pairs, sub: string, email: string): void {
    const [before, holder] = [was.holder(email), pairs.holder(email)];
    if (before !== "" && before !== holder) {
      // (one known to have it already, who has it now only as the other's credential proved older: both kept marks by it)
      if (holder !== sub) this.split(pairs, email);
      else {
        const left = was.leftBy(email, sub);
        this.bring(email, left === null ? UNCLAIMED + email : pairs.place(left), false);
      }
    }
    const now = pairs.current(sub);
    if (pairs.holder(now) !== sub) return;
    const to = pairs.place(sub);
    if (now === email && was.shown(sub, email) !== to) this.bring(email, to, false);
    this.bring(PARKED + sub, to, false);
    const from = was.current(sub);
    if (from !== "" && from !== now && pairs.holder(from) === sub) this.bring(from, to, true);
  }
}

/// Which of the accounts that had an email it was at `at` (Pion readops_core `account_at`); null where two had it then,
/// none had, or when one had it is not known.
/// `has`: the email is that account's now, so it has it still.
export function accountAt(uses: { sub: string; first: number; last: number; has: boolean }[], at: number): string | null {
  if (uses.length === 1) return uses[0]!.sub;
  if (at <= 0 || uses.some((u) => u.first <= 0 || u.last <= 0)) return null;
  // (the first to have it had it before the station kept when)
  const then = uses.filter((u) => (at >= u.first || uses.every((o) => o === u || o.first > u.first)) && (u.has || at <= u.last + AGAIN_MS));
  return then.length === 1 ? then[0]!.sub : null;
}

/// The accounts that began chats with `email` (`session_creators`) had it at least as those chats began: noted as if
/// seen then and dealt with, but for `next`'s own, which `settleNoted` deals with. One known already keeps its last time:
/// a chat begun on a device with a credential from before says nothing newer.
function noteCreators(db: DatabaseSync, email: string, next: string, home: string): void {
  db.prepare(`INSERT INTO account_emails(ws,sub,email,first_at,last_at,cred_iat,settled)
    SELECT COALESCE(NULLIF(s.ws,''),?3),c.sub,c.email_lower,MIN(s.created_at),MAX(s.created_at),0,c.sub<>?2 FROM session_creators c JOIN sessions s ON s.key=c.session_key
    WHERE c.email_lower=?1 AND c.sub<>'' AND instr(c.sub,'@')=0 AND COALESCE(NULLIF(s.ws,''),?3) NOT IN ('',?4) GROUP BY 1,2
    ON CONFLICT(ws,sub,email) DO UPDATE SET first_at=CASE WHEN first_at=0 THEN excluded.first_at ELSE MIN(first_at,excluded.first_at) END,last_at=CASE WHEN last_at=0 THEN excluded.last_at ELSE last_at END`)
    .run(email, next, home, LOCAL_WORKSPACE);
}

/// Account `sub` came to `ws` with `email` (`shown`: as its member's credential says it) by a credential issued at `iat`:
/// kept by `keep`, and the marks of whoever it changes for given to them. In the caller's transaction. Whom to tell: the
/// emails whose marks changed, and `EVERYONE` where who rows are by did.
export function settleAccount(db: DatabaseSync, who: { ws: string; sub: string; email: string }, now: number, iat: number, home: string, keep: (at: number, live: boolean) => void): string[] {
  const { ws, sub, email } = who;
  const mover = new Mover(db);
  const naming = Pairs.read(db).naming();
  if (db.prepare("SELECT 1 FROM account_emails WHERE ws=?1 AND sub=?2 AND email=?3 AND settled=1").get(ws, sub, email) === undefined) noteCreators(db, email, sub, home);
  mover.settleNoted(home);
  const was = Pairs.read(db);
  // (a credential from before a change says no use of now: the next to have the email has it from then on)
  const next = was.with(sub, email, iat, now);
  const live = next.holder(email) === sub && next.current(sub) === email;
  keep(live || iat <= 0 ? now : Math.min(now, iat * 1000), live);
  const pairs = Pairs.read(db);
  mover.handOver(was, pairs, sub, email);
  if (pairs.naming() !== naming) mover.tell(EVERYONE);
  return mover.told;
}

const namesAnAccount = (sub: string | null): sub is string => sub !== null && sub !== "" && !sub.includes("@");

/// Who an email kept with a row at `at` is, by the email they have now (Pion readops_core `Accounts::name`): itself
/// where nothing says otherwise, null where its accounts cannot be told apart, or who it was has none known now. `sub`:
/// the account it was kept with.
export function nameNow(db: DatabaseSync, email: string, at: number, sub: string | null): string | null {
  if (!isEmail(email)) return email;
  const pairs = Pairs.read(db);
  const asked = email.toLowerCase();
  const holder = pairs.holder(asked);
  const uses = pairs.of(asked).map((p) => ({ ...p, has: p.sub === holder }));
  if (uses.length === 0 || (uses.length === 1 && pairs.current(uses[0]!.sub) === asked)) return email;
  const who = namesAnAccount(sub) ? sub : accountAt(uses, at);
  const now = who === null ? "" : pairs.current(who);
  if (now === "" || pairs.holder(now) !== who) return null;
  return now === asked ? email : now;
}

/// The email the rows of a member are said by (Pion readops_core `Accounts::viewer`): their account's of now, though the
/// device that asks came with a credential from before it changed. "": their email is another account's now, and theirs
/// is not known.
export function viewerNow(db: DatabaseSync, email: string, sub: string): string {
  const own = sub.trim();
  if (!namesAnAccount(own)) return email;
  const pairs = Pairs.read(db);
  const asked = email.trim().toLowerCase();
  const now = pairs.current(own);
  if (now === "") return pairs.holder(asked) === "" ? email : "";
  if (pairs.holder(now) !== own) return "";
  return now === asked ? email : now;
}

/// Whether `user` may be bound to a member as a platform's user: an email is none, nor a name marks are put by under.
export const namesPlatformUser = (user: string): boolean => !user.includes("@") && !user.startsWith(PARKED) && !user.startsWith(UNCLAIMED);
