// The person's Git commit identity (`user.name` and `user.email`): one setting of theirs, kept on this device across
// every workspace they reach, and carried to every station of their workspaces via the station's `/git-identities`
// routes (station/src/git-identity/module.ts). Written immediately on change (`gitIdentity.setMine` /
// `gitIdentity.clearMine`), carried on station link open (`also.read`), on reconnect (`also.resumed`), on first show
// of the person's settings page (`firstShow`), and on explicit retry (`gitIdentity.retry`). Never on a timer.
// Older stations returning 404 are skipped and surfaced by name in `outdated`.
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import type { Call } from "../core/calls.ts";
import { handlers } from "../core/execute.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr, get, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import { fromBeforeRoute, whoIn } from "./presets.ts";

type Of = Extract<Call, { kind: "gitIdentity" }>;

export const TABLE = "gitIdentityPrefs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FIELD_LEN = 256;

/// Kept Git commit identity for one account (`gitName == "" && gitEmail == ""` with `rev > 0` means explicitly cleared).
export type GitIdentityPref = {
  gitName: string;
  gitEmail: string;
  rev: number;
  at: number;
};

/// What the device keeps in a workspace for person `sub`: their identity (null = never set/adopted), station ids owed
/// a write, station ids read at least once (`met`), and station ids from before that returned 404 (`outdated`).
export type Held = {
  sub: string;
  identity: GitIdentityPref | null;
  owed: string[];
  met: string[];
  outdated: string[];
};

/// What the `accounts` topic exposes per signed-in account.
export type GitIdentityShown = {
  gitName: string;
  gitEmail: string;
  outdated: string[];
  error: string;
  seq: number;
};

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const isSingleLine = (s: string): boolean => s.length <= MAX_FIELD_LEN && !/[\r\n\0]/.test(s);

const isValidEmail = (s: string): boolean => s.length > 0 && s.length <= MAX_FIELD_LEN && !s.includes("\0") && EMAIL_RE.test(s);

const prefOf = (raw: unknown): GitIdentityPref | null => {
  if (!isObject(raw)) return null;
  const gitName = typeof raw.gitName === "string" ? raw.gitName.trim() : "";
  const gitEmail = typeof raw.gitEmail === "string" ? raw.gitEmail.trim() : "";
  const rev = typeof raw.rev === "number" && Number.isFinite(raw.rev) ? raw.rev : 0;
  const at = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0;
  if (rev <= 0 && gitName === "" && gitEmail === "") return null;
  return { gitName, gitEmail, rev, at };
};

const newerPref = (a: GitIdentityPref, b: GitIdentityPref): GitIdentityPref => {
  if (b.rev !== a.rev) return b.rev > a.rev ? b : a;
  if (b.at !== a.at) return b.at > a.at ? b : a;
  return a;
};

const isUnsupported = (err: CoreError): boolean =>
  fromBeforeRoute(err) || err.status === 404 || err.code === "http_404" || err.code === "not_found";

/// What is kept of workspace `ws` for person `sub`: another account's that reached it before is not theirs.
export function heldOf(data: { record(table: string, key: string): unknown }, ws: string, sub: string): Held {
  const raw = data.record(TABLE, ws);
  if (!isObject(raw) || raw.sub !== sub) return { sub, identity: null, owed: [], met: [], outdated: [] };
  return {
    sub,
    identity: prefOf(raw.identity),
    owed: ids(raw.owed),
    met: ids(raw.met),
    outdated: ids(raw.outdated),
  };
}

const stationId = (address: string) => address.slice(address.lastIndexOf("/") + 1);

function stationsOf(inner: Inner, ws: string): { id: string; name: string; address: string }[] {
  return (arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")) ?? []).flatMap((s) => {
    const id = get(s, "id");
    const name = get(s, "name");
    return typeof id === "string" ? [{ id, name: typeof name === "string" && name !== "" ? name : id, address: `${ws}/${id}` }] : [];
  });
}

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), method, path, body, { quiet: true });

const reached = (inner: Inner, address: string) =>
  inner.provider.kind === "stillfail" && inner.stations.link(address) !== undefined && inner.stations.reachable(address);

export class GitIdentityViews {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  readonly #mem = new Map<string, GitIdentityPref>();
  readonly #errors = new Map<string, string>();
  readonly #shownOnce = new Set<string>();
  #seq = 1;

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  /// What the person's own settings page shows for account `sub`.
  shown(sub: string): GitIdentityShown {
    this.#marks.read();
    const pref = this.#of(sub);
    const outdated: string[] = [];
    const seenOutdated = new Set<string>();
    let error = "";
    for (const ws of this.#workspaces(sub)) {
      const held = heldOf(this.#inner.data, ws, sub);
      for (const s of stationsOf(this.#inner, ws)) {
        if (held.outdated.includes(s.id) && !seenOutdated.has(s.name)) {
          seenOutdated.add(s.name);
          outdated.push(s.name);
        }
        if (error === "") {
          const e = this.#errors.get(s.address);
          if (e) error = e;
        }
      }
    }
    return {
      gitName: pref?.gitName ?? "",
      gitEmail: pref?.gitEmail ?? "",
      outdated,
      error,
      seq: this.#seq,
    };
  }

  #workspaces(sub: string): string[] {
    return this.#inner.workspaces.owned().flatMap(([ws, owner]) => (owner === sub ? [ws] : []));
  }

  /// The newest identity kept for person `sub` across their workspaces (or in-memory if no workspace yet).
  #of(sub: string): GitIdentityPref | null {
    let out: GitIdentityPref | null = this.#mem.get(sub) ?? null;
    for (const ws of this.#workspaces(sub)) {
      const p = heldOf(this.#inner.data, ws, sub).identity;
      if (p !== null) out = out === null ? p : newerPref(out, p);
    }
    return out;
  }

  #write(ws: string, held: Held): void {
    this.#inner.data.put(TABLE, ws, held);
    this.#marks.touch();
  }

  #mark(ws: string, sub: string, key: "owed" | "met" | "outdated", id: string, on: boolean): void {
    const held = heldOf(this.#inner.data, ws, sub);
    if (held[key].includes(id) === on) return;
    this.#write(ws, { ...held, [key]: on ? [...held[key], id] : held[key].filter((x) => x !== id) });
  }

  #setError(address: string, message: string): void {
    if (message === "") {
      if (this.#errors.delete(address)) this.#marks.touch();
    } else if (this.#errors.get(address) !== message) {
      this.#errors.set(address, message);
      this.#marks.touch();
    }
  }

  /// Keep `given` across every workspace of person `sub`, and carry it to every station of theirs (except `besides`).
  #take(sub: string, given: GitIdentityPref, besides: string | null): void {
    const was = this.#of(sub);
    if (was !== null && newerPref(was, given) === was && (was.rev > given.rev || (was.rev === given.rev && was.at >= given.at))) {
      return;
    }
    this.#seq += 1;
    this.#mem.set(sub, given);
    const workspaces = this.#workspaces(sub);
    for (const ws of workspaces) {
      this.#write(ws, { ...heldOf(this.#inner.data, ws, sub), identity: given });
    }
    if (workspaces.length === 0) this.#marks.touch();
    for (const ws of workspaces) {
      for (const s of stationsOf(this.#inner, ws)) {
        if (s.address === besides) continue;
        this.#setError(s.address, "");
        if (!reached(this.#inner, s.address)) {
          this.#mark(ws, sub, "owed", s.id, true);
        } else {
          this.#mark(ws, sub, "owed", s.id, true);
          this.enqueue(s.address);
        }
      }
    }
  }

  enqueue(address: string): void {
    this.#inner.scheduler.enqueue(address, `gitIdentity/${address}`, Priority.background, Effect.ignore(this.carry(address)));
  }

  /// Whether a resumed stream on `address` should re-check and carry the person's identity.
  shouldCarryOnResume(address: string): boolean {
    const ws = ofAddress(address);
    const who = whoIn(this.#inner, ws);
    if (who === null) return false;
    const held = heldOf(this.#inner.data, ws, who.sub);
    const id = stationId(address);
    if (held.outdated.includes(id) && !held.owed.includes(id)) return false;
    return (
      held.owed.includes(id) ||
      !held.met.includes(id) ||
      this.#errors.has(address) ||
      this.#of(who.sub) !== null
    );
  }

  /// Called when the person's own settings page opens (`loginSessions` starts): sync reachable stations once without a timer.
  firstShow(sub: string): void {
    for (const ws of this.#workspaces(sub)) {
      const held = heldOf(this.#inner.data, ws, sub);
      for (const s of stationsOf(this.#inner, ws)) {
        if (!reached(this.#inner, s.address)) continue;
        if (
          !this.#shownOnce.has(s.address) ||
          held.owed.includes(s.id) ||
          !held.met.includes(s.id) ||
          this.#errors.has(s.address)
        ) {
          this.#shownOnce.add(s.address);
          this.enqueue(s.address);
        }
      }
    }
  }

  /// Sync this person's Git commit identity with station `address`: adopt if newer/absent locally, or push kept state.
  carry(address: string): Effect.Effect<void, CoreError> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      if (!reached(inner, address)) return;
      const ws = ofAddress(address);
      const who = whoIn(inner, ws);
      if (who === null) return;
      const id = stationId(address);
      const got = yield* Effect.result(ask(inner, address, "GET", "/git-identities"));
      if (got._tag === "Failure") {
        if (isUnsupported(got.failure)) {
          self.#setError(address, "");
          self.#mark(ws, who.sub, "met", id, true);
          self.#mark(ws, who.sub, "outdated", id, true);
          self.#mark(ws, who.sub, "owed", id, false);
          return;
        }
        if (got.failure.status === 403) {
          self.#setError(address, "");
          self.#mark(ws, who.sub, "met", id, true);
          self.#mark(ws, who.sub, "outdated", id, false);
          self.#mark(ws, who.sub, "owed", id, false);
          return;
        }
        self.#setError(address, got.failure.message || String(got.failure));
        if (self.#of(who.sub) !== null) self.#mark(ws, who.sub, "owed", id, true);
        return;
      }

      self.#setError(address, "");
      self.#mark(ws, who.sub, "met", id, true);
      self.#mark(ws, who.sub, "outdated", id, false);

      const me = get(got.success, "me");
      const thereName = typeof get(me, "gitName") === "string" ? (get(me, "gitName") as string).trim() : "";
      const thereEmail = typeof get(me, "gitEmail") === "string" ? (get(me, "gitEmail") as string).trim() : "";
      const rawAt = get(me, "updatedAt");
      const thereUpdatedAt = typeof rawAt === "number" && Number.isFinite(rawAt) ? rawAt : 0;

      const held = heldOf(inner.data, ws, who.sub);
      const now = self.#of(who.sub);

      if (now === null) {
        if (thereName !== "" || thereEmail !== "") {
          const at = thereUpdatedAt || inner.host.nowMs();
          self.#take(who.sub, { gitName: thereName, gitEmail: thereEmail, rev: Math.max(1, at), at }, address);
        }
        self.#mark(ws, who.sub, "owed", id, false);
        return;
      }

      if (thereName === now.gitName && thereEmail === now.gitEmail) {
        self.#mark(ws, who.sub, "owed", id, false);
        return;
      }

      // If this station wasn't owed a local write and has a strictly newer change from another device, adopt it.
      if (!held.owed.includes(id) && thereUpdatedAt > now.at && (thereName !== "" || thereEmail !== "")) {
        self.#take(
          who.sub,
          { gitName: thereName, gitEmail: thereEmail, rev: Math.max(now.rev + 1, thereUpdatedAt), at: thereUpdatedAt },
          address,
        );
        self.#mark(ws, who.sub, "owed", id, false);
        return;
      }

      // Push our kept identity (or clear) to this station for the signed-in person only (no `email` override).
      const write =
        now.gitName !== "" || now.gitEmail !== ""
          ? yield* Effect.result(
              ask(inner, address, "PUT", "/git-identities", {
                gitName: now.gitName === "" ? null : now.gitName,
                gitEmail: now.gitEmail === "" ? null : now.gitEmail,
              }),
            )
          : yield* Effect.result(ask(inner, address, "DELETE", "/git-identities"));

      if (write._tag === "Failure") {
        if (isUnsupported(write.failure)) {
          self.#setError(address, "");
          self.#mark(ws, who.sub, "outdated", id, true);
          self.#mark(ws, who.sub, "owed", id, false);
          return;
        }
        if (write.failure.status === 403) {
          self.#setError(address, "");
          self.#mark(ws, who.sub, "owed", id, false);
          return;
        }
        self.#setError(address, write.failure.message || String(write.failure));
        self.#mark(ws, who.sub, "owed", id, true);
        return;
      }

      self.#setError(address, "");
      self.#mark(ws, who.sub, "owed", id, false);
    });
  }

  /// Set the signed-in person's own Git commit identity on this device and carry it to every station of their workspaces.
  setMine(sub: string, params: Record<string, unknown>): number {
    if (!this.#inner.accounts.list().some((a) => a.sub === sub)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    const rawName = params.gitName;
    const rawEmail = params.gitEmail;
    const gitName = typeof rawName === "string" ? rawName.trim() : "";
    const gitEmail = typeof rawEmail === "string" ? rawEmail.trim() : "";
    if (gitName === "" && gitEmail === "") {
      throw CoreError.invalid(t("core-misc.gitIdentity.valueRequired"));
    }
    if (!isSingleLine(gitName)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.nameInvalid"));
    }
    if (gitEmail !== "" && !isValidEmail(gitEmail)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.emailInvalid"));
    }
    const was = this.#of(sub);
    const at = this.#inner.host.nowMs();
    const now: GitIdentityPref = {
      gitName,
      gitEmail,
      rev: Math.max((was?.rev ?? 0) + 1, at),
      at,
    };
    this.#take(sub, now, null);
    return this.#seq;
  }

  /// Clear the signed-in person's own Git commit identity on this device and across all stations of their workspaces.
  clearMine(sub: string): number {
    if (!this.#inner.accounts.list().some((a) => a.sub === sub)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    const was = this.#of(sub);
    const at = this.#inner.host.nowMs();
    const cleared: GitIdentityPref = {
      gitName: "",
      gitEmail: "",
      rev: Math.max((was?.rev ?? 0) + 1, at),
      at,
    };
    this.#take(sub, cleared, null);
    return this.#seq;
  }

  /// Explicitly retry syncing across all reachable stations of person `sub` (clears prior errors and re-checks outdated too).
  retry(sub: string): number {
    if (!this.#inner.accounts.list().some((a) => a.sub === sub)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    for (const ws of this.#workspaces(sub)) {
      for (const s of stationsOf(this.#inner, ws)) {
        this.#setError(s.address, "");
        if (reached(this.#inner, s.address)) {
          this.enqueue(s.address);
        }
      }
    }
    return this.#seq;
  }
}

export function install(inner: Inner): GitIdentityViews {
  const views = new GitIdentityViews(inner);
  handlers.gitIdentity = (core, call) =>
    Effect.try({
      try: () => {
        const c = call as Of;
        const seq =
          c.action === "setMine"
            ? core.gitIdentity.setMine(c.account, c.params)
            : c.action === "clearMine"
              ? core.gitIdentity.clearMine(c.account)
              : core.gitIdentity.retry(c.account);
        return { ok: true, seq };
      },
      catch: (e) => (e instanceof CoreError ? e : CoreError.invalid(String(e))),
    });
  inner.stations.also.push({
    read: (address) => Effect.ignore(views.carry(address)),
    event: () => {},
    resumed: (address) =>
      Effect.suspend(() => (views.shouldCarryOnResume(address) ? Effect.ignore(views.carry(address)) : Effect.void)),
  });
  return views;
}
