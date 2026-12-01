// The person's Git commit identity (`user.name` and `user.email`): one setting of theirs, kept on this device across
// every workspace they reach, and carried to every station of their workspaces via the station's `/git-identities`
// routes (station/src/git-identity/module.ts).
//
// Sync rule:
// - Stations hold the truth; the device holds only its own unconfirmed edit (`pending` + per-station `owed`),
//   plus per-station `held` (stations this device has seen hold a non-empty value) and `met` (stations synced).
// - A device pushes `pending` (`PUT` or `DELETE`) only to stations in `owed`, reading back the station's returned
//   `updatedAt` (never the device's local clock). Once every station has confirmed, `pending` is cleared.
// - An empty station is treated as "cleared elsewhere" ONLY if that station is in `held` (it previously held a value
//   this device saw): in that case we adopt empty and propagate a clear (with `baseUpdatedAt`) to remaining stations so
//   a partial clear across online/offline stations never flip-flops.
// - An empty station NOT in `held` (a newly joined station, or one just upgraded from 404) receives `confirmed` via
//   `PUT` and joins `held`. A 404 marks `outdated` only — never `held` and never `met`.
// - Between stations holding non-empty values, the newest station `updatedAt` wins and converges older stations.
// - Runs only on explicit edits/retry, station link open (`also.read`), `resumed` (only for stations that are `owed`,
//   not yet `met`, or errored), and first show of the person's Settings page (`firstShow`). Never on a timer.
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

/// Station-confirmed identity, ordered strictly by the station's own `updatedAt` (never the device's local clock).
export type ConfirmedIdentity = {
  gitName: string;
  gitEmail: string;
  updatedAt: number;
};

/// This device's own unconfirmed edit (`set` or `clear`), kept until every station in `owed` has confirmed it.
export type PendingEdit = {
  kind: "set" | "clear";
  gitName: string;
  gitEmail: string;
  /// Station `updatedAt` already observed before this edit (null if none); if a station has moved strictly past this
  /// while we were offline, that station's newer write wins instead of being overwritten by a stale offline edit.
  baseUpdatedAt: number | null;
};

/// What the device keeps in a workspace for person `sub`.
export type Held = {
  sub: string;
  confirmed: ConfirmedIdentity | null;
  pending: PendingEdit | null;
  owed: string[];
  met: string[];
  /// Stations that have held a non-empty value this device observed (via GET or PUT); only stations in `held`
  /// treat a subsequent empty GET as "cleared elsewhere". A 404 never enters `held` or `met`.
  held: string[];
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

const confirmedOf = (raw: unknown): ConfirmedIdentity | null => {
  if (!isObject(raw)) return null;
  const gitName = typeof raw.gitName === "string" ? raw.gitName.trim() : "";
  const gitEmail = typeof raw.gitEmail === "string" ? raw.gitEmail.trim() : "";
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  if (gitName === "" && gitEmail === "") return null;
  return { gitName, gitEmail, updatedAt };
};

const pendingOf = (raw: unknown): PendingEdit | null => {
  if (!isObject(raw)) return null;
  if (raw.kind !== "set" && raw.kind !== "clear") return null;
  const gitName = typeof raw.gitName === "string" ? raw.gitName.trim() : "";
  const gitEmail = typeof raw.gitEmail === "string" ? raw.gitEmail.trim() : "";
  const baseUpdatedAt = typeof raw.baseUpdatedAt === "number" && Number.isFinite(raw.baseUpdatedAt) ? raw.baseUpdatedAt : null;
  return { kind: raw.kind, gitName, gitEmail, baseUpdatedAt };
};

const isUnsupported = (err: CoreError): boolean =>
  fromBeforeRoute(err) || err.status === 404 || err.code === "http_404" || err.code === "not_found";

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

const sameConfirmed = (a: ConfirmedIdentity | null, b: ConfirmedIdentity | null): boolean =>
  a === b || (a !== null && b !== null && a.gitName === b.gitName && a.gitEmail === b.gitEmail && a.updatedAt === b.updatedAt);

const samePending = (a: PendingEdit | null, b: PendingEdit | null): boolean =>
  a === b || (a !== null && b !== null && a.kind === b.kind && a.gitName === b.gitName && a.gitEmail === b.gitEmail && a.baseUpdatedAt === b.baseUpdatedAt);

const sameHeld = (a: Held, b: Held): boolean =>
  a.sub === b.sub &&
  sameConfirmed(a.confirmed, b.confirmed) &&
  samePending(a.pending, b.pending) &&
  sameList(a.owed, b.owed) &&
  sameList(a.met, b.met) &&
  sameList(a.held, b.held) &&
  sameList(a.outdated, b.outdated);

const setFlag = (list: string[], id: string, on: boolean): string[] => {
  const has = list.includes(id);
  if (has === on) return list;
  return on ? [...list, id] : list.filter((x) => x !== id);
};

/// What is kept of workspace `ws` for person `sub`: another account's that reached it before is not theirs.
export function heldOf(data: { record(table: string, key: string): unknown }, ws: string, sub: string): Held {
  const raw = data.record(TABLE, ws);
  if (!isObject(raw) || raw.sub !== sub) {
    return { sub, confirmed: null, pending: null, owed: [], met: [], held: [], outdated: [] };
  }
  return {
    sub,
    confirmed: confirmedOf(raw.confirmed),
    pending: pendingOf(raw.pending),
    owed: ids(raw.owed),
    met: ids(raw.met),
    held: ids(raw.held),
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
  /// Fallback kept in memory when the signed-in account has no workspaces yet.
  readonly #mem = new Map<string, { confirmed: ConfirmedIdentity | null; pending: PendingEdit | null }>();
  readonly #errors = new Map<string, string>();
  readonly #shownOnce = new Set<string>();
  #seq = 1;

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  /// What the person's own settings page shows for account `sub`.
  shown(sub: string): GitIdentityShown {
    this.#marks.read();
    const pending = this.#pendingOf(sub);
    const confirmed = this.#confirmedOf(sub);
    let gitName = "";
    let gitEmail = "";
    if (pending !== null) {
      gitName = pending.kind === "set" ? pending.gitName : "";
      gitEmail = pending.kind === "set" ? pending.gitEmail : "";
    } else if (confirmed !== null) {
      gitName = confirmed.gitName;
      gitEmail = confirmed.gitEmail;
    }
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
    return { gitName, gitEmail, outdated, error, seq: this.#seq };
  }

  #workspaces(sub: string): string[] {
    return this.#inner.workspaces.owned().flatMap(([ws, owner]) => (owner === sub ? [ws] : []));
  }

  /// Newest station-confirmed identity across all workspaces of `sub` (by station `updatedAt`).
  #confirmedOf(sub: string): ConfirmedIdentity | null {
    let best: ConfirmedIdentity | null = this.#mem.get(sub)?.confirmed ?? null;
    for (const ws of this.#workspaces(sub)) {
      const c = heldOf(this.#inner.data, ws, sub).confirmed;
      if (c !== null && (best === null || c.updatedAt > best.updatedAt)) {
        best = c;
      }
    }
    return best;
  }

  /// This device's own unconfirmed edit for `sub`, if any station still owes confirmation.
  #pendingOf(sub: string): PendingEdit | null {
    const workspaces = this.#workspaces(sub);
    if (workspaces.length === 0) return this.#mem.get(sub)?.pending ?? null;
    for (const ws of workspaces) {
      const h = heldOf(this.#inner.data, ws, sub);
      if (h.pending !== null && h.owed.length > 0) return h.pending;
    }
    return null;
  }

  /// Put a workspace record only when it actually changed; caller calls `this.#marks.touch()` once after batching.
  #putIfChanged(ws: string, prev: Held, next: Held): boolean {
    if (sameHeld(prev, next)) return false;
    this.#inner.data.put(TABLE, ws, next);
    return true;
  }

  /// Update `#errors` without touching `#marks`; returns true if the error map changed.
  #updateError(address: string, message: string): boolean {
    if (message === "") return this.#errors.delete(address);
    if (this.#errors.get(address) === message) return false;
    this.#errors.set(address, message);
    return true;
  }

  /// Clear `pending` across all workspaces of `sub` once no station in any workspace remains in `owed`.
  #clearPendingIfDone(sub: string): boolean {
    const workspaces = this.#workspaces(sub);
    for (const ws of workspaces) {
      if (heldOf(this.#inner.data, ws, sub).owed.length > 0) return false;
    }
    let changed = false;
    for (const ws of workspaces) {
      const prev = heldOf(this.#inner.data, ws, sub);
      if (prev.pending !== null) {
        if (this.#putIfChanged(ws, prev, { ...prev, pending: null })) changed = true;
      }
    }
    const mem = this.#mem.get(sub);
    if (mem && mem.pending !== null) {
      this.#mem.set(sub, { ...mem, pending: null });
      changed = true;
    }
    return changed;
  }

  /// Record a station-confirmed identity across all workspaces of `sub` (batched, touching `#marks` at most once),
  /// and enqueue reads on other reachable stations so any station holding an older non-empty value converges.
  /// Never sets `pending` and never marks stations `owed` so a newer station is never overwritten by an older one.
  #adoptConfirmed(sub: string, confirmed: ConfirmedIdentity | null, cancelPending: boolean, besides: string | null, carryOthers: boolean): boolean {
    let changed = false;
    const workspaces = this.#workspaces(sub);
    const toEnqueue: string[] = [];
    for (const ws of workspaces) {
      const prev = heldOf(this.#inner.data, ws, sub);
      const next: Held = {
        ...prev,
        confirmed,
        pending: cancelPending ? null : prev.pending,
        owed: cancelPending ? [] : prev.owed,
      };
      if (this.#putIfChanged(ws, prev, next)) changed = true;
      if (carryOthers && confirmed !== null) {
        for (const s of stationsOf(this.#inner, ws)) {
          if (s.address === besides) continue;
          if (!prev.outdated.includes(s.id) && reached(this.#inner, s.address)) {
            toEnqueue.push(s.address);
          }
        }
      }
    }
    const prevMem = this.#mem.get(sub);
    const nextPending = cancelPending ? null : prevMem?.pending ?? null;
    if (!prevMem || !sameConfirmed(prevMem.confirmed, confirmed) || !samePending(prevMem.pending, nextPending)) {
      this.#mem.set(sub, { confirmed, pending: nextPending });
      changed = true;
    }
    if (changed) this.#seq += 1;
    for (const addr of toEnqueue) this.enqueue(addr);
    return changed;
  }

  /// Propagate an observed clear from `clearedAddress` (which was previously in `held` and is now empty):
  /// clear `confirmed` everywhere, mark any other non-outdated station that still holds (or has not yet been met)
  /// as `owed` with a `clear` pending edit anchored at `baseUpdatedAt` so a partial clear across online/offline
  /// stations converges cleanly without flip-flopping.
  #propagateObservedClear(sub: string, baseUpdatedAt: number, clearedAddress: string): boolean {
    let changed = false;
    const workspaces = this.#workspaces(sub);
    const clearEdit: PendingEdit = { kind: "clear", gitName: "", gitEmail: "", baseUpdatedAt };
    const perWsOwed = new Map<string, string[]>();
    const toEnqueue: string[] = [];
    let anyOwed = false;
    for (const ws of workspaces) {
      const prev = heldOf(this.#inner.data, ws, sub);
      const owed: string[] = [];
      for (const s of stationsOf(this.#inner, ws)) {
        if (s.address === clearedAddress) continue;
        if (prev.outdated.includes(s.id)) continue;
        if (prev.held.includes(s.id) || !prev.met.includes(s.id)) {
          owed.push(s.id);
          if (reached(this.#inner, s.address)) toEnqueue.push(s.address);
        }
      }
      perWsOwed.set(ws, owed);
      if (owed.length > 0) anyOwed = true;
    }
    const nextPending = anyOwed ? clearEdit : null;
    for (const ws of workspaces) {
      const prev = heldOf(this.#inner.data, ws, sub);
      const owed = perWsOwed.get(ws) ?? [];
      const next: Held = {
        ...prev,
        confirmed: null,
        pending: owed.length > 0 ? clearEdit : null,
        owed,
      };
      if (this.#putIfChanged(ws, prev, next)) changed = true;
    }
    const prevMem = this.#mem.get(sub);
    if (!prevMem || prevMem.confirmed !== null || !samePending(prevMem.pending, nextPending)) {
      this.#mem.set(sub, { confirmed: null, pending: nextPending });
      changed = true;
    }
    if (changed) this.#seq += 1;
    for (const addr of toEnqueue) this.enqueue(addr);
    return changed;
  }

  enqueue(address: string): void {
    this.#inner.scheduler.enqueue(address, `gitIdentity/${address}`, Priority.background, Effect.ignore(this.carry(address)));
  }

  /// On `resumed`, only re-read stations that are `owed`, not yet `met`, or errored — never every station on reconnect.
  shouldCarryOnResume(address: string): boolean {
    const ws = ofAddress(address);
    const who = whoIn(this.#inner, ws);
    if (who === null) return false;
    const held = heldOf(this.#inner.data, ws, who.sub);
    const id = stationId(address);
    if (held.outdated.includes(id) && !held.owed.includes(id)) return false;
    return held.owed.includes(id) || !held.met.includes(id) || this.#errors.has(address);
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
          (!held.met.includes(s.id) && !held.outdated.includes(s.id)) ||
          this.#errors.has(s.address)
        ) {
          this.#shownOnce.add(s.address);
          this.enqueue(s.address);
        }
      }
    }
  }

  /// Push `value` (`PUT /git-identities`) to `address`, recording `held=true, met=true` on success and keeping
  /// the station's returned `updatedAt`.
  #pushConfirmed(
    ws: string,
    sub: string,
    id: string,
    address: string,
    value: ConfirmedIdentity,
  ): Effect.Effect<boolean, never> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      let dirty = false;
      const write = yield* Effect.result(
        ask(inner, address, "PUT", "/git-identities", {
          gitName: value.gitName === "" ? null : value.gitName,
          gitEmail: value.gitEmail === "" ? null : value.gitEmail,
        }),
      );
      const curPrev = heldOf(inner.data, ws, sub);
      if (write._tag === "Failure") {
        if (isUnsupported(write.failure)) {
          dirty = self.#updateError(address, "") || dirty;
          const next: Held = {
            ...curPrev,
            met: setFlag(curPrev.met, id, false),
            held: setFlag(curPrev.held, id, false),
            outdated: setFlag(curPrev.outdated, id, true),
            owed: setFlag(curPrev.owed, id, false),
          };
          dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
        } else if (write.failure.status === 403) {
          dirty = self.#updateError(address, "") || dirty;
          const next: Held = {
            ...curPrev,
            met: setFlag(curPrev.met, id, true),
            held: setFlag(curPrev.held, id, false),
            outdated: setFlag(curPrev.outdated, id, false),
            owed: setFlag(curPrev.owed, id, false),
          };
          dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
        } else {
          dirty = self.#updateError(address, write.failure.message || String(write.failure)) || dirty;
        }
        return dirty;
      }

      dirty = self.#updateError(address, "") || dirty;
      const member = get(write.success, "member");
      const savedAtRaw = get(member, "updatedAt");
      const savedAt = typeof savedAtRaw === "number" && Number.isFinite(savedAtRaw) ? savedAtRaw : value.updatedAt;
      const next: Held = {
        ...curPrev,
        met: setFlag(curPrev.met, id, true),
        held: setFlag(curPrev.held, id, true),
        outdated: setFlag(curPrev.outdated, id, false),
        owed: setFlag(curPrev.owed, id, false),
      };
      dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
      const best = self.#confirmedOf(sub);
      if (best === null || savedAt > best.updatedAt) {
        dirty = self.#adoptConfirmed(sub, { gitName: value.gitName, gitEmail: value.gitEmail, updatedAt: savedAt }, false, address, false) || dirty;
      }
      return dirty;
    });
  }

  /// Sync this person's Git commit identity with station `address`:
  /// - If this device has a `pending` local edit owed to `address`, push it (`PUT` / `DELETE`) unless the station
  ///   already moved strictly past `pending.baseUpdatedAt` while we were offline (in which case adopt the station's newer value).
  /// - If the station is empty:
  ///   - Only when the station was in `held` (previously held a value this device saw) treat empty as "cleared elsewhere"
  ///     and propagate the clear to remaining stations so partial clears never flip-flop.
  ///   - Otherwise (a brand-new station or one upgraded from 404) push `confirmed` if present.
  /// - If the station holds a non-empty value: newest station `updatedAt` wins and converges older stations.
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
        let dirty = false;
        const prev = heldOf(inner.data, ws, who.sub);
        if (isUnsupported(got.failure)) {
          dirty = self.#updateError(address, "") || dirty;
          // A 404 marks `outdated` only — never `held` and never `met` — so upgrading later delivers `confirmed`.
          const next: Held = {
            ...prev,
            met: setFlag(prev.met, id, false),
            held: setFlag(prev.held, id, false),
            outdated: setFlag(prev.outdated, id, true),
            owed: setFlag(prev.owed, id, false),
          };
          dirty = self.#putIfChanged(ws, prev, next) || dirty;
          dirty = self.#clearPendingIfDone(who.sub) || dirty;
        } else if (got.failure.status === 403) {
          dirty = self.#updateError(address, "") || dirty;
          const next: Held = {
            ...prev,
            met: setFlag(prev.met, id, true),
            held: setFlag(prev.held, id, false),
            outdated: setFlag(prev.outdated, id, false),
            owed: setFlag(prev.owed, id, false),
          };
          dirty = self.#putIfChanged(ws, prev, next) || dirty;
          dirty = self.#clearPendingIfDone(who.sub) || dirty;
        } else {
          dirty = self.#updateError(address, got.failure.message || String(got.failure)) || dirty;
        }
        if (dirty) self.#marks.touch();
        return;
      }

      const me = get(got.success, "me");
      const thereName = typeof get(me, "gitName") === "string" ? (get(me, "gitName") as string).trim() : "";
      const thereEmail = typeof get(me, "gitEmail") === "string" ? (get(me, "gitEmail") as string).trim() : "";
      const rawAt = get(me, "updatedAt");
      const thereUpdatedAt = typeof rawAt === "number" && Number.isFinite(rawAt) ? rawAt : 0;
      const thereEmpty = thereName === "" && thereEmail === "";

      let dirty = self.#updateError(address, "");
      const prev = heldOf(inner.data, ws, who.sub);
      const wasHeld = prev.held.includes(id);
      const isOwed = prev.owed.includes(id);
      const pending = self.#pendingOf(who.sub);

      // 1. This device has an unconfirmed local edit owed to this station (or a pending clear meeting a stale value).
      if (pending !== null && (isOwed || (pending.kind === "clear" && !thereEmpty))) {
        // If this station already moved strictly past the station timestamp we edited from while offline,
        // another device's newer station write wins: adopt it and cancel our stale offline edit.
        if (!thereEmpty && pending.baseUpdatedAt !== null && thereUpdatedAt > pending.baseUpdatedAt) {
          const nextWs: Held = {
            ...prev,
            met: setFlag(prev.met, id, true),
            held: setFlag(prev.held, id, true),
            outdated: setFlag(prev.outdated, id, false),
            owed: setFlag(prev.owed, id, false),
          };
          dirty = self.#putIfChanged(ws, prev, nextWs) || dirty;
          dirty = self.#adoptConfirmed(who.sub, { gitName: thereName, gitEmail: thereEmail, updatedAt: thereUpdatedAt }, true, address, true) || dirty;
          if (dirty) self.#marks.touch();
          return;
        }

        // Check if station already matches our pending edit.
        const alreadyMatches =
          pending.kind === "clear" ? thereEmpty : thereName === pending.gitName && thereEmail === pending.gitEmail;
        if (alreadyMatches) {
          const confirmed = thereEmpty ? null : { gitName: thereName, gitEmail: thereEmail, updatedAt: thereUpdatedAt };
          const nextWs: Held = {
            ...prev,
            confirmed: confirmed ?? (pending.kind === "clear" ? null : prev.confirmed),
            met: setFlag(prev.met, id, true),
            held: setFlag(prev.held, id, !thereEmpty),
            outdated: setFlag(prev.outdated, id, false),
            owed: setFlag(prev.owed, id, false),
          };
          dirty = self.#putIfChanged(ws, prev, nextWs) || dirty;
          if (confirmed !== null) {
            const best = self.#confirmedOf(who.sub);
            if (best === null || confirmed.updatedAt > best.updatedAt) {
              dirty = self.#adoptConfirmed(who.sub, confirmed, false, address, false) || dirty;
            }
          }
          dirty = self.#clearPendingIfDone(who.sub) || dirty;
          if (dirty) self.#marks.touch();
          return;
        }

        // Push this device's pending edit (no `email` field -> station writes viewer's own record only).
        const write =
          pending.kind === "set"
            ? yield* Effect.result(
                ask(inner, address, "PUT", "/git-identities", {
                  gitName: pending.gitName === "" ? null : pending.gitName,
                  gitEmail: pending.gitEmail === "" ? null : pending.gitEmail,
                }),
              )
            : yield* Effect.result(ask(inner, address, "DELETE", "/git-identities"));

        const curPrev = heldOf(inner.data, ws, who.sub);
        if (write._tag === "Failure") {
          if (isUnsupported(write.failure)) {
            dirty = self.#updateError(address, "") || dirty;
            const next: Held = {
              ...curPrev,
              met: setFlag(curPrev.met, id, false),
              held: setFlag(curPrev.held, id, false),
              outdated: setFlag(curPrev.outdated, id, true),
              owed: setFlag(curPrev.owed, id, false),
            };
            dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
            dirty = self.#clearPendingIfDone(who.sub) || dirty;
          } else if (write.failure.status === 403) {
            dirty = self.#updateError(address, "") || dirty;
            const next: Held = {
              ...curPrev,
              met: setFlag(curPrev.met, id, true),
              held: setFlag(curPrev.held, id, false),
              outdated: setFlag(curPrev.outdated, id, false),
              owed: setFlag(curPrev.owed, id, false),
            };
            dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
            dirty = self.#clearPendingIfDone(who.sub) || dirty;
          } else {
            dirty = self.#updateError(address, write.failure.message || String(write.failure)) || dirty;
            const next: Held = {
              ...curPrev,
              met: setFlag(curPrev.met, id, true),
              outdated: setFlag(curPrev.outdated, id, false),
            };
            dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
          }
          if (dirty) self.#marks.touch();
          return;
        }

        // Confirmed! Keep the station's returned `updatedAt` (never local clock).
        let returnedConfirmed: ConfirmedIdentity | null = null;
        if (pending.kind === "set") {
          const member = get(write.success, "member");
          const savedName = typeof get(member, "gitName") === "string" ? (get(member, "gitName") as string).trim() : pending.gitName;
          const savedEmail = typeof get(member, "gitEmail") === "string" ? (get(member, "gitEmail") as string).trim() : pending.gitEmail;
          const savedAtRaw = get(member, "updatedAt");
          const savedAt = typeof savedAtRaw === "number" && Number.isFinite(savedAtRaw) ? savedAtRaw : 0;
          if (savedName !== "" || savedEmail !== "") {
            returnedConfirmed = { gitName: savedName, gitEmail: savedEmail, updatedAt: savedAt };
          }
        }
        const nextWs: Held = {
          ...curPrev,
          confirmed: pending.kind === "clear" ? null : returnedConfirmed ?? curPrev.confirmed,
          met: setFlag(curPrev.met, id, true),
          held: setFlag(curPrev.held, id, pending.kind === "set" && returnedConfirmed !== null),
          outdated: setFlag(curPrev.outdated, id, false),
          owed: setFlag(curPrev.owed, id, false),
        };
        dirty = self.#putIfChanged(ws, curPrev, nextWs) || dirty;
        if (returnedConfirmed !== null) {
          const best = self.#confirmedOf(who.sub);
          if (best === null || returnedConfirmed.updatedAt > best.updatedAt) {
            dirty = self.#adoptConfirmed(who.sub, returnedConfirmed, false, address, false) || dirty;
          }
        }
        dirty = self.#clearPendingIfDone(who.sub) || dirty;
        if (dirty) self.#marks.touch();
        return;
      }

      // 2. Nothing pending for this station.
      const baseNext: Held = {
        ...prev,
        met: setFlag(prev.met, id, true),
        held: setFlag(prev.held, id, !thereEmpty),
        outdated: setFlag(prev.outdated, id, false),
        owed: setFlag(prev.owed, id, false),
      };
      dirty = self.#putIfChanged(ws, prev, baseNext) || dirty;

      const best = self.#confirmedOf(who.sub);

      if (thereEmpty) {
        if (wasHeld) {
          // This station previously held a value we saw and is now empty -> cleared elsewhere.
          if (best !== null && pending === null) {
            dirty = self.#propagateObservedClear(who.sub, best.updatedAt, address) || dirty;
          }
        } else if (best !== null && pending === null) {
          // Station has never held a value we saw (new station, or just upgraded from 404) -> deliver confirmed identity.
          dirty = (yield* self.#pushConfirmed(ws, who.sub, id, address, best)) || dirty;
        }
        if (dirty) self.#marks.touch();
        return;
      }

      // Station holds a non-empty value (`thereName`, `thereEmail`, `thereUpdatedAt`).
      if (best === null || thereUpdatedAt > best.updatedAt) {
        // Strictly newer station value wins -> adopt across workspaces and trigger convergence on other stations.
        dirty = self.#adoptConfirmed(who.sub, { gitName: thereName, gitEmail: thereEmail, updatedAt: thereUpdatedAt }, false, address, true) || dirty;
        if (dirty) self.#marks.touch();
        return;
      }

      // Between stations, the newest station `updatedAt` wins: if this station holds a strictly older non-empty value
      // than another station's confirmed record, bring this station up to `best`.
      if (thereUpdatedAt < best.updatedAt && (thereName !== best.gitName || thereEmail !== best.gitEmail)) {
        dirty = (yield* self.#pushConfirmed(ws, who.sub, id, address, best)) || dirty;
      }

      if (dirty) self.#marks.touch();
    });
  }

  /// Record this device's own edit (`set` or `clear`) in a single batched write per workspace and one `#marks.touch()`,
  /// then enqueue sync to every reachable station across all workspaces of `sub`.
  #beginEdit(sub: string, edit: PendingEdit): number {
    this.#seq += 1;
    const workspaces = this.#workspaces(sub);
    const toEnqueue: string[] = [];
    const nextConfirmed = edit.kind === "clear" ? null : this.#confirmedOf(sub);
    for (const ws of workspaces) {
      const prev = heldOf(this.#inner.data, ws, sub);
      const stations = stationsOf(this.#inner, ws);
      const owed: string[] = [];
      for (const s of stations) {
        this.#updateError(s.address, "");
        if (!prev.outdated.includes(s.id)) {
          owed.push(s.id);
          if (reached(this.#inner, s.address)) toEnqueue.push(s.address);
        }
      }
      const next: Held = {
        ...prev,
        confirmed: edit.kind === "clear" ? null : prev.confirmed,
        pending: owed.length > 0 ? edit : null,
        owed,
      };
      this.#putIfChanged(ws, prev, next);
    }
    this.#mem.set(sub, { confirmed: nextConfirmed, pending: workspaces.length === 0 ? edit : toEnqueue.length > 0 || workspaces.some((ws) => heldOf(this.#inner.data, ws, sub).owed.length > 0) ? edit : null });
    this.#marks.touch();
    for (const addr of toEnqueue) this.enqueue(addr);
    return this.#seq;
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
    const baseUpdatedAt = this.#confirmedOf(sub)?.updatedAt ?? null;
    return this.#beginEdit(sub, { kind: "set", gitName, gitEmail, baseUpdatedAt });
  }

  /// Clear the signed-in person's own Git commit identity on this device and across all stations of their workspaces.
  clearMine(sub: string): number {
    if (!this.#inner.accounts.list().some((a) => a.sub === sub)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    const baseUpdatedAt = this.#confirmedOf(sub)?.updatedAt ?? null;
    return this.#beginEdit(sub, { kind: "clear", gitName: "", gitEmail: "", baseUpdatedAt });
  }

  /// Explicitly retry syncing across all reachable stations of person `sub` (clears prior errors and re-checks outdated too).
  retry(sub: string): number {
    if (!this.#inner.accounts.list().some((a) => a.sub === sub)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    let dirty = false;
    const toEnqueue: string[] = [];
    for (const ws of this.#workspaces(sub)) {
      for (const s of stationsOf(this.#inner, ws)) {
        if (this.#updateError(s.address, "")) dirty = true;
        if (reached(this.#inner, s.address)) toEnqueue.push(s.address);
      }
    }
    if (dirty) this.#marks.touch();
    for (const addr of toEnqueue) this.enqueue(addr);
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
