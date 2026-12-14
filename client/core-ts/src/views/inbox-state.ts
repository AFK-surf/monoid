// Per-person inbox triage state (dismissed alerts/failures, snoozed items and chats kept read) carried across a workspace's stations
// (inbox-state.ts, station/src/api/routes/inbox-state.ts), following the same pattern as views/progress.ts.
// Local changes apply at once, carry on link open, `inboxState` events, resumed streams when owed, and local edits.
// A single deadline timer wakes the earliest snoozed item; never polls.
import { Effect, Fiber } from "effect";
import type { Inner } from "../core.ts";
import type { Call } from "../core/calls.ts";
import { handlers } from "../core/execute.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import {
  INBOX_ACTOR_MOST,
  INBOX_STATE_ENTRIES_MOST,
  type InboxKept,
  keptOfDots,
  type InboxState,
  canonicalInboxState,
  emptyInboxState,
  inboxStateOf,
  mergeInboxState,
} from "../inbox-state.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr, get, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import { fromBeforeRoute, whoIn } from "./presets.ts";

type Of = Extract<Call, { kind: "inboxState" }>;

export const TABLE = "inboxState";

/// What this device keeps of a person's inbox state in a workspace: the state, the stations owed it and met, and the
/// actor its keeping is dotted by where the device has no id (made once, at random, kept here alone).
export type Held = { sub: string; state: InboxState | null; owed: string[]; met: string[]; actor?: string };

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const said = (raw: unknown): InboxState | null => {
  try {
    return raw === null || raw === undefined ? null : inboxStateOf(raw);
  } catch {
    return null;
  }
};

export function heldOf(data: { record(table: string, key: string): unknown }, ws: string, sub: string): Held {
  const raw = data.record(TABLE, ws);
  if (!isObject(raw) || raw.sub !== sub) return { sub, state: null, owed: [], met: [] };
  const held: Held = { sub, state: said(raw.state), owed: ids(raw.owed), met: ids(raw.met) };
  if (typeof raw.actor === "string" && raw.actor !== "" && raw.actor.length <= INBOX_ACTOR_MOST) held.actor = raw.actor;
  return held;
}

const stationId = (address: string) => address.slice(address.lastIndexOf("/") + 1);

function stationsOf(inner: Inner, ws: string): { id: string; address: string }[] {
  return (arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")) ?? []).flatMap((s) => {
    const id = get(s, "id");
    return typeof id === "string" ? [{ id, address: `${ws}/${id}` }] : [];
  });
}

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), method, path, body, { quiet: true });

const reached = (inner: Inner, address: string) =>
  inner.provider.kind === "stillfail" && inner.stations.link(address) !== undefined && inner.stations.reachable(address);

export class InboxStateViews {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  #wakeFiber: Fiber.Fiber<void, never> | null = null;
  #wakeAt: number | null = null;
  readonly #shown = new Map<string, { raw: unknown; sub: string | null; prefs: unknown; state: InboxState }>();

  /// Chats newly put aside here or on another device (`chat:<ws>/<station>/<session>` keys dismissed or snoozed): their
  /// notifications to be taken off (attention.ts gives it `Attend.withdrew`), by their base tag.
  aside: (tag: string) => void = () => {};

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  /// Current merged inbox state for workspace `ws` (folds legacy `prefs.failsGone[ws]` on read without writing).
  shown(ws: string): InboxState {
    this.#marks.read();
    const who = whoIn(this.#inner, ws);
    const sub = who === null ? null : who.sub;
    const raw = sub === null ? undefined : this.#inner.data.record(TABLE, ws);
    const prefs = this.#inner.data.shared({ topic: "prefs" });
    // (the same object while its record, its person and the prefs are: the Pion core's `InboxShownHeld`)
    const was = this.#shown.get(ws);
    if (was !== undefined && was.raw === raw && was.sub === sub && was.prefs === prefs) return was.state;
    const held = sub === null ? null : heldOf(this.#inner.data, ws, sub).state;
    const state = withLegacyGone(held ?? emptyInboxState(), prefs, ws);
    this.#shown.set(ws, { raw, sub, prefs, state });
    return state;
  }

  /// Whether `key` is currently dismissed in `state`.
  isDismissed(state: InboxState, key: string): boolean {
    const e = state.dismissed[key];
    return e !== undefined && e.deleted !== true;
  }

  /// Active snooze deadline (`> now`) for `key`, or `null` if not snoozed / expired / woken by `seq > wakeSeq`.
  snoozedUntil(state: InboxState, key: string, now: number, currentSeq?: number): number | null {
    const e = state.snoozed[key];
    if (e === undefined || e.until <= now) return null;
    if (e.wakeSeq !== undefined && currentSeq !== undefined && currentSeq > e.wakeSeq) return null;
    return e.until;
  }

  #write(ws: string, held: Held): void {
    const was = heldOf(this.#inner.data, ws, held.sub).state;
    this.#inner.data.put(TABLE, ws, held);
    if (held.state !== null) for (const key of newlyAsideKeys(was, held.state, this.#inner.host.nowMs())) this.aside(key.slice("chat:".length));
    this.#marks.touch();
    this.#armWake();
  }

  #mark(ws: string, sub: string, key: "owed" | "met", id: string, on: boolean): void {
    const held = heldOf(this.#inner.data, ws, sub);
    if (held[key].includes(id) === on) return;
    this.#inner.data.put(TABLE, ws, { ...held, [key]: on ? [...held[key], id] : held[key].filter((x) => x !== id) });
  }

  #take(ws: string, sub: string, given: InboxState, besides: string | null): void {
    const held = heldOf(this.#inner.data, ws, sub);
    const now = this.#inner.host.nowMs();
    const merged = held.state === null ? mergeInboxState(given, given, now) : mergeInboxState(held.state, given, now);
    if (held.state !== null && canonicalInboxState(merged) === canonicalInboxState(held.state)) return;
    this.#write(ws, { ...held, state: merged });
    for (const s of stationsOf(this.#inner, ws)) {
      if (s.address === besides) continue;
      if (!reached(this.#inner, s.address)) this.#mark(ws, sub, "owed", s.id, true);
      else this.enqueue(s.address);
    }
  }

  /// Single deadline timer pointing at `min(snoozed.until > now)` across owned workspaces (zero polling).
  #armWake(): void {
    const now = this.#inner.host.nowMs();
    let earliest: number | null = null;
    for (const [ws, sub] of this.#inner.workspaces.owned()) {
      const st = heldOf(this.#inner.data, ws, sub).state;
      if (st === null) continue;
      for (const e of Object.values(st.snoozed)) {
        if (e.until > now && (earliest === null || e.until < earliest)) earliest = e.until;
      }
    }
    if (earliest === this.#wakeAt) return;
    if (this.#wakeFiber !== null) {
      this.#inner.runner.fork(Fiber.interrupt(this.#wakeFiber));
      this.#wakeFiber = null;
    }
    this.#wakeAt = earliest;
    if (earliest === null) return;
    const delay = Math.max(1, earliest - now);
    // timer: deadline to wake earliest snoozed inbox item
    this.#wakeFiber = this.#inner.runner.fork(
      Effect.andThen(Effect.sleep(delay), () =>
        Effect.sync(() => {
          this.#wakeFiber = null;
          this.#wakeAt = null;
          this.#marks.touch();
          this.#armWake();
        }),
      ),
    );
  }

  /// Re-checks snoozed deadlines on foreground (`attend.inView(true)` -> `views.checkMoments()`).
  checkMoments(): void {
    const now = this.#inner.host.nowMs();
    let expired = false;
    for (const [ws, sub] of this.#inner.workspaces.owned()) {
      const st = heldOf(this.#inner.data, ws, sub).state;
      if (st === null) continue;
      for (const e of Object.values(st.snoozed)) {
        if (e.until > 0 && e.until <= now) {
          expired = true;
          break;
        }
      }
      if (expired) break;
    }
    if (expired) this.#marks.touch();
    this.#armWake();
  }

  enqueue(address: string): void {
    this.#inner.scheduler.enqueue(address, `inboxState/${address}`, Priority.background, Effect.ignore(this.carry(address)));
  }

  owedTo(address: string): boolean {
    const ws = ofAddress(address);
    const who = whoIn(this.#inner, ws);
    if (who === null) return false;
    const held = heldOf(this.#inner.data, ws, who.sub);
    return held.owed.includes(stationId(address)) || !held.met.includes(stationId(address));
  }

  carry(address: string): Effect.Effect<void, CoreError> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      if (!reached(inner, address)) return;
      const ws = ofAddress(address);
      const who = whoIn(inner, ws);
      if (who === null) return;
      const id = stationId(address);
      const got = yield* Effect.result(ask(inner, address, "GET", "/inbox-state"));
      if (got._tag === "Failure") {
        // Older station (404 no route) or forbidden (403): silently stay local-only.
        const none = fromBeforeRoute(got.failure) || got.failure.status === 403;
        if (none) self.#mark(ws, who.sub, "met", id, true);
        return self.#mark(ws, who.sub, "owed", id, !none);
      }
      self.#mark(ws, who.sub, "met", id, true);
      const there = said(get(got.success, "state"));
      if (there !== null) self.#take(ws, who.sub, there, address);
      const now = heldOf(inner.data, ws, who.sub).state;
      const nowMs = inner.host.nowMs();
      if (now !== null && (there === null || canonicalInboxState(mergeInboxState(there, now, nowMs)) !== canonicalInboxState(there))) {
        const put = yield* Effect.result(ask(inner, address, "PUT", "/inbox-state", { state: now }));
        if (put._tag === "Failure") return self.#mark(ws, who.sub, "owed", id, put.failure.status !== 403 && !fromBeforeRoute(put.failure));
        const kept = said(get(put.success, "state"));
        if (kept !== null) self.#take(ws, who.sub, kept, address);
      }
      self.#mark(ws, who.sub, "owed", id, false);
    });
  }

  /// `inbox.dismiss { workspace, key, undo? }`
  dismiss(ws: string, params: Record<string, unknown>): void {
    const who = whoIn(this.#inner, ws);
    if (who === null) throw CoreError.invalid(t("core-misc.presets.signedOut"));
    const key = typeof params.key === "string" ? params.key.trim() : "";
    if (key === "" || key.length > 256) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid key" }));
    const undo = params.undo === true;
    const nowAt = this.#inner.host.nowMs();
    const cur = heldOf(this.#inner.data, ws, who.sub).state ?? emptyInboxState();
    const prev = cur.dismissed[key];
    const at = prev !== undefined && prev.at >= nowAt ? prev.at + 1 : nowAt;
    const next = withState(cur, { ...cur.dismissed, [key]: undo ? { at, deleted: true } : { at } }, cur.snoozed);
    this.#take(ws, who.sub, next, null);
    // Mirror failure dismissals to legacy `prefs.failsGone` for 7-day compatibility with older clients.
    if (!undo && (key.startsWith("fail:") || (!key.includes(":") && key.includes("/") && key.includes("@")))) {
      const legacyKey = key.startsWith("fail:") ? key.slice(5) : key;
      const curPrefs = this.#inner.data.shared({ topic: "prefs" });
      const fg = isObject(curPrefs) && isObject(curPrefs.failsGone) ? curPrefs.failsGone : {};
      const list = Array.isArray(fg[ws]) ? (fg[ws] as unknown[]).filter((x): x is string => typeof x === "string") : [];
      if (!list.includes(legacyKey)) {
        this.#inner.data.put("prefs", "device", { ...(isObject(curPrefs) ? curPrefs : {}), failsGone: { ...fg, [ws]: [...list, legacyKey] } });
      }
    }
  }

  /// `inbox.snooze { workspace, key, until, wakeSeq? }` (`until <= 0` or `null` unsnoozes immediately).
  snooze(ws: string, params: Record<string, unknown>): void {
    const who = whoIn(this.#inner, ws);
    if (who === null) throw CoreError.invalid(t("core-misc.presets.signedOut"));
    const key = typeof params.key === "string" ? params.key.trim() : "";
    if (key === "" || key.length > 256) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid key" }));
    const rawUntil = params.until;
    const until =
      rawUntil === null || rawUntil === undefined
        ? 0
        : typeof rawUntil === "number" && Number.isSafeInteger(rawUntil) && rawUntil >= 0
          ? rawUntil
          : -1;
    if (until < 0) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid until" }));
    const rawWake = params.wakeSeq;
    const wakeSeq =
      rawWake === undefined || rawWake === null
        ? undefined
        : typeof rawWake === "number" && Number.isSafeInteger(rawWake) && rawWake >= 0
          ? rawWake
          : -1;
    if (wakeSeq === -1) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid wakeSeq" }));
    const nowAt = this.#inner.host.nowMs();
    const cur = heldOf(this.#inner.data, ws, who.sub).state ?? emptyInboxState();
    const prev = cur.snoozed[key];
    const at = prev !== undefined && prev.at >= nowAt ? prev.at + 1 : nowAt;
    const entry = until > 0 && wakeSeq !== undefined ? { until, at, wakeSeq } : { until, at };
    const next = withState(cur, cur.dismissed, { ...cur.snoozed, [key]: entry });
    this.#take(ws, who.sub, next, null);
  }

  /// `inbox.keep { workspace, key, seq?, remove? }`: a chat read in the inbox kept there read (`seq`: read up to), or
  /// (`remove: true`) taken out of it.
  keep(ws: string, params: Record<string, unknown>): void {
    const who = whoIn(this.#inner, ws);
    if (who === null) throw CoreError.invalid(t("core-misc.presets.signedOut"));
    const key = typeof params.key === "string" ? params.key.trim() : "";
    if (key === "" || key.length > 256) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid key" }));
    const rawSeq = params.seq;
    const seq =
      rawSeq === undefined || rawSeq === null
        ? undefined
        : typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq >= 0
          ? rawSeq
          : -1;
    if (seq === -1) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid seq" }));
    const remove = params.remove === true;
    const cur = heldOf(this.#inner.data, ws, who.sub).state ?? emptyInboxState();
    if (remove) return this.#takeOut(ws, who.sub, cur, [key]);
    // (a dot of this device's next: what it keeps, under what it has seen; any dot it held before is in the context)
    const actor = this.#actor(ws, who.sub);
    const ctx = { ...(cur.keptCtx ?? {}) };
    const counter = (ctx[actor] ?? 0) + 1;
    ctx[actor] = counter;
    const kept = { ...(cur.kept ?? {}) };
    const at = this.#inner.host.nowMs();
    kept[key] = keptOfDots([seq !== undefined ? [actor, counter, at, seq] : [actor, counter, at]]);
    this.#take(ws, who.sub, withState(cur, cur.dismissed, cur.snoozed, kept, ctx), null);
  }

  /// This device as an actor of the chats kept: its id's first 16, or where it has none, one made at random once and
  /// kept in its record of the workspace (never two devices one actor, never a fixed name).
  #actor(ws: string, sub: string): string {
    const id = this.#inner.meshNow()?.deviceId() ?? "";
    if (id !== "") return id.slice(0, 16);
    const held = heldOf(this.#inner.data, ws, sub);
    if (held.actor !== undefined) return held.actor;
    const bytes = new Uint8Array(8);
    this.#inner.host.randomBytes(bytes);
    let actor = "";
    for (const b of bytes) actor += b.toString(16).padStart(2, "0");
    this.#inner.data.put(TABLE, ws, { ...held, actor });
    return actor;
  }

  /// The chat `key` names as 待处理 lists it (marks.ts `keptReadItem`: its row by thread, id or session, where its
  /// stations said it went if not here), `chat:<station>/<id>`, else `key`: the one chat its keys (an old station's, a
  /// thread's) name.
  #chatOf(key: string): string {
    const m = /^chat:([^/]+\/[^/]+)\/(.+)$/.exec(key);
    if (m === null) return key;
    const data = this.#inner.data;
    let address = m[1]!;
    const named = m[2]!;
    const threadOf = /^thread:[0-9]+$/.test(named) ? Number(named.slice(7)) : null;
    const rowOf = (station: string, thread: number | null, id: string): unknown =>
      thread !== null ? data.chatOfThread(station, thread) : (data.chat(station, id) ?? data.chatOfSession(station, id));
    let row = rowOf(address, threadOf, named);
    if (!isObject(row)) {
      const now = data.chatNow(address, threadOf !== null ? { thread: threadOf } : { session: named });
      if (now === null) return key;
      address = now.station;
      row = rowOf(address, now.thread, now.session);
      if (!isObject(row)) return `chat:${address}/${now.session}`;
    }
    const id = get(row, "id");
    return typeof id === "string" && id !== "" ? `chat:${address}/${id}` : key;
  }

  /// The chats of `keys` taken out of the inbox, under every key that names the same chat (an old station's and where
  /// it went): left out, no tombstone, their dots still in the context, so no copy brings them back.
  #takeOut(ws: string, sub: string, cur: InboxState, keys: string[]): void {
    const kept = { ...(cur.kept ?? {}) };
    const chats = new Set<string>();
    for (const key of keys) {
      chats.add(key);
      chats.add(this.#chatOf(key));
    }
    for (const k of Object.keys(kept)) if (chats.has(k) || chats.has(this.#chatOf(k))) delete kept[k];
    this.#take(ws, sub, withState(cur, cur.dismissed, cur.snoozed, kept), null);
  }

  /// `inbox.clearRead { workspace, keys }`: the chats kept read taken out of the inbox at once, in one write.
  clearRead(ws: string, params: Record<string, unknown>): void {
    const who = whoIn(this.#inner, ws);
    if (who === null) throw CoreError.invalid(t("core-misc.presets.signedOut"));
    const raw = params.keys;
    if (!Array.isArray(raw) || raw.length === 0) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid keys" }));
    const keys: string[] = [];
    for (const k of raw) {
      const key = typeof k === "string" ? k.trim() : "";
      if (key === "" || key.length > 256) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid keys" }));
      if (!keys.includes(key)) keys.push(key);
    }
    if (keys.length > INBOX_STATE_ENTRIES_MOST) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid keys" }));
    this.#takeOut(ws, who.sub, heldOf(this.#inner.data, ws, who.sub).state ?? emptyInboxState(), keys);
  }
}

/// `base` with the legacy `prefs.failsGone[ws]` (`prefsVal`, the prefs) folded into its dismissed, read-only (0 cold-open
/// writes): what `shown` says of a workspace whatever is kept of it (the Pion core's `inbox_state_made`).
export function withLegacyGone(base: InboxState, prefsVal: unknown, ws: string): InboxState {
  const rawGone = isObject(prefsVal) && isObject(prefsVal.failsGone) ? prefsVal.failsGone[ws] : undefined;
  if (!Array.isArray(rawGone) || rawGone.length === 0) return base;
  let dismissed: Record<string, { at: number; deleted?: true }> | null = null;
  for (const k of rawGone) {
    if (typeof k !== "string" || k === "") continue;
    if (base.dismissed[k] !== undefined || base.dismissed[`fail:${k}`] !== undefined) continue;
    if (dismissed === null) dismissed = { ...base.dismissed };
    dismissed[k] = { at: 0 };
    dismissed[`fail:${k}`] = { at: 0 };
  }
  return dismissed === null ? base : withState(base, dismissed, base.snoozed);
}

/// `cur` with `dismissed` and `snoozed` put in, its `kept` (or `kept` given) carried on: left out where empty.
function withState(
  cur: InboxState,
  dismissed: InboxState["dismissed"],
  snoozed: InboxState["snoozed"],
  kept: Record<string, InboxKept> | undefined = cur.kept,
  ctx: Record<string, number> | undefined = cur.keptCtx,
): InboxState {
  const out: InboxState = kept !== undefined && Object.keys(kept).length > 0 ? { v: 1, dismissed, snoozed, kept } : { v: 1, dismissed, snoozed };
  return ctx !== undefined && Object.keys(ctx).length > 0 ? { ...out, keptCtx: ctx } : out;
}

/// The `chat:` keys (not a thread's) a state newly put aside: dismissed or snoozed now, not before.
export function newlyAsideKeys(was: InboxState | null, now: InboxState, nowMs: number): string[] {
  const out: string[] = [];
  const chat = (key: string) => key.startsWith("chat:") && !/\/thread:[0-9]*$/.test(key);
  for (const [key, d] of Object.entries(now.dismissed)) {
    if (d.deleted === true || !chat(key)) continue;
    const before = was?.dismissed[key];
    if (before !== undefined && before.deleted !== true) continue;
    if (!out.includes(key)) out.push(key);
  }
  for (const [key, z] of Object.entries(now.snoozed)) {
    if (z.until <= nowMs || !chat(key)) continue;
    const before = was?.snoozed[key];
    if (before !== undefined && before.until > nowMs) continue;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

export function install(inner: Inner): InboxStateViews {
  const views = new InboxStateViews(inner);
  handlers.inboxState = (core, call) =>
    Effect.try({
      try: () => {
        const c = call as Of;
        if (c.action === "dismiss") core.inboxState.dismiss(c.workspace, c.params);
        else if (c.action === "keep") core.inboxState.keep(c.workspace, c.params);
        else if (c.action === "clearRead") core.inboxState.clearRead(c.workspace, c.params);
        else core.inboxState.snooze(c.workspace, c.params);
        return { ok: true };
      },
      catch: (e) => (e instanceof CoreError ? e : CoreError.invalid(String(e))),
    });
  inner.stations.also.push({
    read: (address) => Effect.ignore(views.carry(address)),
    event: (address, name, data) => {
      if (name === "inboxState" && get(data, "workspace") === ofAddress(address)) views.enqueue(address);
    },
    resumed: (address) => Effect.suspend(() => (views.owedTo(address) ? Effect.ignore(views.carry(address)) : Effect.void)),
  });
  return views;
}
