// Whose a request of an encrypted vault is that no vault says yet or alone: to keep a secret, to list or to use those of
// other workspaces. `owner` is the email its chat's person has there, for people to read; the lock's roster keeps the
// email of the day each person joined, and a credential the one of now, so the three may differ for one person, and be
// the same for two (an email given to another account later). `ownerSub` is the account, and where it is said it alone
// decides. The Pion station's twin: host_vault `request_accounts.pion`.
import { type LockState, membersWithEmail } from "../../../shared/lock.ts";
import type { Request } from "./crypto.ts";
import { LibraryRefused, type PlainAccounts, WHOSE_UNKNOWN_NEXT, type Whose } from "./plain-accounts.ts";

/// What is said of a request here.
type Kept = Pick<Request, "ws" | "owner" | "ownerSub">;

const nameOf = (owner: unknown): string => (typeof owner === "string" ? owner.trim().toLowerCase() : "");

/// Whose the requests of `ws` are, for one step: the one answer to it, that every step takes. One that says its account is
/// that account's. One that does not (a station's from before, `owner` alone) is the one account's that ever had that
/// email, by every record here and the roster together; where there is none, another, or a record that is damaged or cannot
/// be read, it is nobody's. It only reads, and never asks `vault_plain_owners`: a name there goes to whoever comes with the
/// email next, and what stood under it in the plain library is moved out of their way first, which a request of an
/// encrypted vault is not.
export class RequestOwners {
  readonly #accounts: Pick<PlainAccounts, "seenBy">;
  readonly #ws: string;
  readonly #lock: LockState | null;
  /// Every account that had an email; null: that cannot be said. The record of the devices is read once, and only where a
  /// request says no account.
  readonly #known = new Map<string, readonly string[] | null>();
  #by: ((email: string) => string[]) | null | undefined;

  constructor(accounts: Pick<PlainAccounts, "seenBy">, ws: string, lock: LockState | null) {
    this.#accounts = accounts;
    this.#ws = ws;
    this.#lock = lock;
  }

  #had(email: string): readonly string[] | null {
    const kept = this.#known.get(email);
    if (kept !== undefined) return kept;
    if (this.#by === undefined) this.#by = this.#accounts.seenBy(this.#ws);
    const by = this.#by;
    const known = by === null ? null : [...new Set([...by(email), ...(this.#lock === null ? [] : membersWithEmail(this.#lock, email).map((m) => m.sub))])];
    this.#known.set(email, known);
    return known;
  }

  /// The one account that ever had the email `owner`; "": none, more than one, or it cannot be said.
  byEmail(owner: unknown): string {
    const email = nameOf(owner);
    const subs = email === "" ? null : this.#had(email);
    return subs?.length === 1 ? subs[0]! : "";
  }

  /// The account request `r` is kept for; "" where it is nobody's.
  account(r: Kept): string {
    return r.ownerSub || this.byEmail(r.owner);
  }

  /// Whether request `r` is account `sub`'s to decide.
  owns(r: Kept, sub: string): boolean {
    return sub !== "" && this.account(r) === sub;
  }

  /// The member of the lock request `r` is kept for; null where none is.
  member(r: Kept): string | null {
    const sub = this.account(r);
    return this.#lock?.members.has(sub) ? sub : null;
  }

  /// Whether `sub`, whose own lock is not heard here yet and whose credential says `email`, may turn down `r` (nothing is
  /// read or given by it): theirs, or kept for that very email, which nothing here or in the roster says another had.
  mayRefuse(r: Kept, sub: string, email: string): boolean {
    if (this.owns(r, sub)) return true;
    const owner = nameOf(r.owner);
    return sub !== "" && !r.ownerSub && owner !== "" && owner === nameOf(email) && this.#had(owner)?.length === 0;
  }
}

export class RequestAccounts {
  readonly #accounts: PlainAccounts;
  constructor(accounts: PlainAccounts) { this.#accounts = accounts; }

  /// The account `session`'s asks for `email` are for: its creator's, else the only one known with that email, here or by
  /// the roster. "": none is known. More than one is: why, in words.
  asked(lock: LockState | null, ws: string, session: string, email: string): { sub: string } | { unknown: string } {
    const name = email.trim().toLowerCase();
    if (!name.includes("@") || name.includes(":")) return { sub: "" };
    const creator = this.#accounts.creator(session, name);
    if (creator !== "") return { sub: creator };
    let by: Whose;
    try { by = this.#accounts.whose(ws, name); } catch (e) {
      if (!(e instanceof LibraryRefused)) throw e;
      return { unknown: e.message };
    }
    if (by.is === "lost") return { unknown: `This station's record of who used ${name} was damaged${WHOSE_UNKNOWN_NEXT}` };
    const known = new Set([...by.subs, ...(lock === null ? [] : membersWithEmail(lock, name).map((m) => m.sub))]);
    if (known.size > 1) return { unknown: `More than one account has used ${name} here${WHOSE_UNKNOWN_NEXT}` };
    return { sub: [...known][0] ?? "" };
  }

  /// Whose the requests of `ws` are, for one step.
  of(ws: string, lock: LockState | null): RequestOwners {
    return new RequestOwners(this.#accounts, ws, lock);
  }

  /// The emails requests of account `sub` may be found under: the one it comes with, its library's name, the roster's
  /// and those it came with before. A name found says nothing of whose a request is (`RequestOwners`).
  emails(ws: string, sub: string, email: string, library: string, lock: LockState | null): string[] {
    return [...new Set([email, library, lock?.members.get(sub)?.email ?? "", ...(sub === "" ? [] : this.#accounts.emailsOf(ws, sub))]
      .map((e) => e.trim().toLowerCase()).filter((e) => e !== ""))];
  }
}
