// What the chats' people hear about while no client of theirs runs (admin/notify.rs and the station process's
// notify.rs): noticed from the store's changes as they come, worked out by the readers
// (src/read/notices.ts), gathered over a second and posted to the control plane (still.fail cloud's
// `/v1/stations/notify`, Comma's `/v1/comma/stations/notify`: ControlPlane.notify), signed with the station's key, which
// pushes them to people's devices. Only what happens from now on is noticed. A batch that cannot be
// sent is dropped; an older cloud (404) has no pushes.
import { Clock, Effect, Exit, FiberSet, Scope } from "effect";
import { productName, stationLang, tr } from "../ops/i18n.ts";
import { code, forPush } from "../ops/notice-code.ts";
import { log } from "../ops/log.ts";
import type { Readers } from "../read/pool.ts";
import type { Notice } from "../read/notices.ts";
import type { Store } from "../store/store.ts";
import type { Cloud } from "./state.ts";
import { packNotifyPosts, splitNotifyBatches } from "./plane.ts";
import { liveClock } from "../ops/fibers.ts";
import { STATION_AUTHOR } from "../store/rows.ts";

/// Notices wait this long to go out together; at most this many in one post (the cloud takes no more).
const GATHER_MS = 1_000;
const MAX_BATCH = 50;
/// Bounded transient retry backoff (2 retries after initial attempt, 3 attempts total).
const NOTIFY_RETRY_BACKOFF_MS = [1_500, 4_000] as const;
const NOTIFY_RETRY_AFTER_CAP_MS = 5_000;
const MAX_WS_QUEUE = 64;

/// Whether a failed cloud notify POST should be retried: transport/timeout errors, HTTP 429, and HTTP 5xx.
/// Never retries HTTP 4xx (except 429) or local config/enrollment/cancelled errors.
export function isRetryableNotifyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const rawStatus = (error as { status?: unknown } | null | undefined)?.status;
  let status: number | null = typeof rawStatus === "number" && Number.isFinite(rawStatus) ? rawStatus : null;
  if (status === null) {
    const m = /\banswered (\d{3})\b/.exec(msg);
    if (m) status = Number(m[1]);
  }
  if (status !== null) return status === 429 || status >= 500;
  const lower = msg.toLowerCase();
  if (
    lower.includes("this station is not in ") ||
    lower.includes("not in still.fail cloud") ||
    lower.includes("enrollment changed") ||
    lower.includes("removed") ||
    lower.includes("no identity key") ||
    lower.includes("cancelled")
  ) return false;
  return true;
}

function notifyRetryDelayMs(error: unknown, attempt: number): number {
  const base = NOTIFY_RETRY_BACKOFF_MS[attempt] ?? NOTIFY_RETRY_BACKOFF_MS[NOTIFY_RETRY_BACKOFF_MS.length - 1]!;
  const retryAfter = (error as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.floor(retryAfter), NOTIFY_RETRY_AFTER_CAP_MS);
  }
  return base;
}
/// The chats whose notifications reached someone's phones kept at most, and for how long: a read on another device
/// takes them off again (`seen`); one not kept asks the cloud nothing.
export const PUSHED_KEPT = 500;
export const PUSHED_TTL_MS = 24 * 60 * 60 * 1000;

/// A chat read, archived or put aside on one device: its notifications taken off the person's other devices
/// (`cloud/src/push.ts` `dismiss`, said apart from `notices` so a plane from before shows none of it).
export type Dismiss = { to: string[]; session: string; at: number; resumed?: true };

/// The chats pushed to people lately, `(workspace, session)` to whom, least recently pushed first out: bounded
/// (PUSHED_KEPT) and forgetting after PUSHED_TTL_MS. Kept in memory alone; a station started again asks nothing.
export class PushedRecently {
  private kept = new Map<string, { to: Set<string>; at: number }>();

  pushed(ws: string, session: string, to: string[], at: number): void {
    const key = `${ws}\0${session}`;
    const was = this.kept.get(key);
    this.kept.delete(key);
    const all = new Set(was && at - was.at < PUSHED_TTL_MS ? was.to : []);
    for (const email of to) all.add(email.toLowerCase());
    this.kept.set(key, { to: all, at });
    while (this.kept.size > PUSHED_KEPT) this.kept.delete(this.kept.keys().next().value!);
  }

  /// Whether `email` was pushed `(ws, session)` within PUSHED_TTL_MS; taken off as it is asked (one dismissal a push).
  take(ws: string, session: string, email: string, at: number): boolean {
    const key = `${ws}\0${session}`;
    const was = this.kept.get(key);
    if (!was) return false;
    if (at - was.at >= PUSHED_TTL_MS) {
      this.kept.delete(key);
      return false;
    }
    if (!was.to.delete(email.toLowerCase())) return false;
    if (was.to.size === 0) this.kept.delete(key);
    return true;
  }

  takeAll(ws: string, session: string, at: number): string[] {
    const key = ws + "\0" + session;
    const was = this.kept.get(key);
    this.kept.delete(key);
    return was && at - was.at < PUSHED_TTL_MS ? [...was.to] : [];
  }

  get size(): number {
    return this.kept.size;
  }
}

/// Minimum interval between pay-as-you-go fallback alerts for the same workspace and runtime.
export const BILLED_NOTIFY_COOLDOWN_MS = 4 * 60 * 60 * 1000;

/// Per-(workspace, runtime) cooldown gate so billed-per-use fallback alerts never spam workspace managers.
export class BilledCooldown {
  private last = new Map<string, number>();

  take(workspace: string, runtime: string, at: number): boolean {
    const key = `${workspace}\0${runtime}`;
    const prev = this.last.get(key);
    if (prev !== undefined && at - prev < BILLED_NOTIFY_COOLDOWN_MS) return false;
    this.last.set(key, at);
    return true;
  }
}

/// Minimum interval between alerts that one profile's login is over, for the same workspace.
export const PROFILE_LOGIN_COOLDOWN_MS = 4 * 60 * 60 * 1000;

/// Per-(workspace, profile) cooldown gate for login-over alerts, cleared once the profile's login is good again so that
/// the next time it is over is told at once.
export class ProfileLoginCooldown {
  private last = new Map<string, number>();

  take(workspace: string | null, profileId: string, at: number): boolean {
    const key = `${workspace ?? ""}\0${profileId}`;
    const prev = this.last.get(key);
    if (prev !== undefined && at - prev < PROFILE_LOGIN_COOLDOWN_MS) return false;
    this.last.set(key, at);
    return true;
  }

  clear(profileId: string): void {
    for (const key of [...this.last.keys()]) if (key.endsWith(`\0${profileId}`)) this.last.delete(key);
  }
}

/// A profile whose login is over or whose account is restricted by the provider, as its alert names it (`station`:
/// the station whose login it is).
export type ProfileLoginNotice = { workspaces: string[]; profileId: string; profile: string; runtimeTitle: string; stationName: string; at: number; restricted?: boolean };

/// The control plane and enrollment a post is made for: a station enrolled elsewhere before it goes sends it nowhere.
type Enrollment = { provider: string; origin: string; station: string; workspace: string };
function sameEnrollment(a: Enrollment | null, b: Enrollment | null): boolean {
  if (a === null || b === null) return a === b;
  return a.provider === b.provider && a.origin === b.origin && a.station === b.station && a.workspace === b.workspace;
}
type QueuedPost = { notices: Notice[]; ws: string | undefined; dismiss: Dismiss[] | undefined; home: string | null; enrollment: Enrollment | null };

export class Notifier {
  private since: number;
  /// Each session's last turn noticed (when it ended), so one turn is noticed once.
  private ended = new Map<string, number>();
  private billedCooldown: BilledCooldown;
  private waiting: Notice[] = [];
  /// Dismissals waiting to go with the next batch, each with its workspace.
  private waitingDismiss: (Dismiss & { ws: string })[] = [];
  /// Whose phones were pushed which chats (`seen`).
  readonly pushedRecently = new PushedRecently();
  // Reading an alert does not answer a request or retry a failure. Remember its recipients
  // independently until the agent starts a new turn, even if they read it first.
  private requests = new PushedRecently();
  /// A batch is being gathered (its wait is running).
  private gathering = false;
  /// Set by `close()` so late reader answers, timers, and post-close calls stop cleanly.
  private closed = false;
  /// Per-workspace FIFO delivery queues (bounded to `MAX_WS_QUEUE`, dropping oldest on overflow) and active drain set.
  /// An item is one post: one retry unit, one record of what was told, and bound to the enrollment it was made under.
  private wsQueues = new Map<string, QueuedPost[]>();
  private wsDraining = new Set<string>();
  /// Runs an effect as a fiber of the notifier's (the wait while a batch gathers): they end at `close`.
  private run: (effect: Effect.Effect<void>) => Promise<void>;
  private scope: Scope.Closeable;
  private stop: () => void;
  private readers: Readers;
  private store: Store;
  private cloud: Cloud;
  /// Where a batch goes (tests give their own); the control plane's by default (`send`). `workspace`: a joined
  /// workspace's batch (its sessions' notices); absent, the home one's.
  post: (notices: Notice[], workspace?: string, dismiss?: Dismiss[]) => Promise<void>;

  /// When a login under way runs out of time (logins/module.ts, through the hub): what a notice of its card says.
  private deadline: (login: string) => number | null;
  private now: () => number;

  /// `send`: a batch to the control plane; `clock`: the clock a batch gathers on (a TestClock in tests); `deadline`:
  /// when a login of this station's under way runs out of time; `now`, the time it is told by (the hub's clock).
  constructor(store: Store, readers: Readers, cloud: Cloud, send: (notices: Notice[], workspace?: string, dismiss?: Dismiss[]) => Promise<void>, options: { clock?: Clock.Clock; now?: () => number; deadline?: (login: string) => number | null; billedCooldown?: BilledCooldown } = {}) {
    this.scope = Effect.runSync(Scope.make());
    const runtime = Scope.provide(FiberSet.makeRuntimePromise<never, void, never>(), this.scope);
    this.run = Effect.runSync(options.clock ? runtime.pipe(Effect.provideService(Clock.Clock, options.clock)) : runtime);
    this.since = (options.clock ?? liveClock).currentTimeMillisUnsafe();
    this.billedCooldown = options.billedCooldown ?? new BilledCooldown();
    this.store = store;
    this.readers = readers;
    this.cloud = cloud;
    this.post = send;
    this.deadline = options.deadline ?? (() => null);
    const clock = options.clock ?? liveClock;
    this.now = options.now ?? (() => clock.currentTimeMillisUnsafe());
    this.stop = store.subscribe((change) => {
      if (change.type === "session") this.sessionChanged(change.key);
      else if (change.type === "thread") this.said(change.id, change.entries);
      // (a person read a chat on some device: its notifications go from their others)
      else if (change.type === "read") this.threadSeen(change.thread, change.viewer);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.waiting.length = 0;
    this.waitingDismiss.length = 0;
    this.gathering = false;
    this.wsQueues.clear();
    this.wsDraining.clear();
    this.stop();
    Effect.runFork(Scope.close(this.scope, Exit.void));
  }

  /// A turn that ended since the last look: its chats hear how. Looked at here first, so most changes ask nothing.
  private sessionChanged(key: string) {
    if (this.closed) return;
    const turn = this.store.lastTurn(key);
    if (turn && turn.endedAt === null && this.requests.size && this.cloud.provider() === "stillfail") {
      const ws = this.store.sessionWs(key) ?? this.cloud.home();
      if (ws) {
        const to = this.requests.takeAll(ws, key, this.now());
        if (to.length) {
          this.waitingDismiss.push({ ws, to, session: key, at: turn.startedAt, resumed: true });
          this.arm();
        }
      }
    }
    const ended = turn?.endedAt;
    if (typeof ended !== "number" || ended < this.since || this.ended.get(key) === ended) return;
    this.ended.set(key, ended);
    // A chat an agent leads (chat_create `for: "me"`) tells its leader how its turns end, not its people's phones: the
    // leader takes up what it says and asks (sessions/opened.ts).
    if (this.store.openerOf(key)?.led === true) return;
    this.ask("turnNotices", { key, since: this.since, ended: null, lang: stationLang() });
  }

  /// People's messages and the station's ⚠️ in its own chats.
  private said(thread: number, entries: { n: number; kind: string; authorKind: string; text: string | null; at: number }[]) {
    if (this.closed) return;
    const worth = entries.some((e) => e.kind === "message" && e.at >= this.since && (e.authorKind === "person" || (e.authorKind === STATION_AUTHOR && (e.text ?? "").startsWith("⚠️")) || (e.authorKind === "agent" && (e.text ?? "").includes("[@"))));
    if (worth) this.ask("saidNotices", { thread, entries, since: this.since, lang: stationLang() });
  }

  /// A person saw a chat's thread on one device (read, archived): each of its sessions pushed to them lately is
  /// dismissed on their others. Nothing pushed, nothing asked of the cloud.
  threadSeen(thread: number, email: string) {
    if (this.closed || this.pushedRecently.size === 0 || !email) return;
    let sessions: string[];
    try {
      sessions = this.store.threadSessions(thread).map((m) => m.session);
    } catch {
      return;
    }
    for (const session of sessions) this.seen(session, email);
  }

  /// A person saw a session's chat on one device (read, archived, dismissed or snoozed in 待处理): taken off their
  /// other devices where it was pushed to them lately (PushedRecently), else nothing.
  seen(session: string, email: string) {
    if (this.closed || this.pushedRecently.size === 0 || !email) return;
    const ws = this.store.sessionWs(session) ?? this.cloud.home();
    if (ws === null || ws === undefined) return;
    const at = this.now();
    if (!this.pushedRecently.take(ws, session, email, at)) return;
    this.waitingDismiss.push({ ws, to: [email], session, at });
    this.arm();
  }

  private ask(op: string, args: unknown) {
    if (this.closed) return;
    void this.readers.read(op, args, stationLang(), { told: true })
      .then((text) => {
        if (this.closed) return;
        const answer: unknown = JSON.parse(text);
        const raw = Array.isArray(answer) ? answer : (answer as { notices?: unknown } | null)?.notices;
        if (!Array.isArray(raw)) throw new Error("unexpected notice payload");
        this.queue((raw as Notice[]).map((n) => this.timed(n)));
      })
      .catch((error) => {
        if (this.closed) return;
        log.warn("notify", "a notice could not be made", { error: error instanceof Error ? error.message : String(error) });
      });
  }

  /// What a chat asks of its person by a login's card, said with how long is left to log in (需要你登录 gh（14 分钟内）):
  /// it ends by itself, after which it has to be started again.
  private timed(n: Notice): Notice {
    if (n.kind !== "block") return n;
    let card: unknown = null;
    try {
      card = this.store.pendingCardHeader(n.thread)?.[1] ?? null;
    } catch {
      return n;
    }
    const c = card as Record<string, unknown> | null;
    if (c?.type === "options" || c?.type === "text") {
      const approval = [c.move, c.retire, c.mcpServer].some((v) => v !== null && typeof v === "object" && !Array.isArray(v));
      return { ...n, requestKind: approval ? "approval" : "reply" };
    }
    if (c?.type !== "login" || typeof c.login !== "string" || c.station !== undefined) return n;
    const ends = this.deadline(c.login);
    if (ends === null) return n;
    const minutes = Math.ceil((ends - this.now()) / 60_000);
    if (minutes <= 0) return n;
    const said = { text: n.text, minutes: String(minutes) };
    // (`noticeCode` after `text`, before `at`: the order a notice is written in)
    const { at, ...head } = n;
    const noticeCode = forPush(code("station.notice.loginWithin", said));
    return { ...head, text: tr(stationLang(), "station.notice.loginWithin", said), ...(noticeCode ? { noticeCode } : {}), at };
  }

  /// Enqueues a manager-only push notice when sessions automatically fall back to a pay-as-you-go profile.
  /// Returns true when the notice is accepted (not suppressed by membership or the 4-hour cooldown).
  notifyBilledFallback(info: { workspace: string | null; runtime: string; runtimeTitle: string; profile: string; at: number }, options: { cooled?: boolean } = {}): boolean {
    if (this.closed) return false;
    const ws = info.workspace ?? this.cloud.home();
    if (ws === null || this.cloud.membership(ws) === null) return false;
    if (!options.cooled && !this.billedCooldown.take(ws, info.runtime, info.at)) return false;
    const title = this.cloud.membership(ws)?.name ?? this.cloud.state?.name ?? productName();
    this.queue([{
      to: [],
      audience: "managers",
      kind: "billed",
      session: `billed:${info.runtime}`,
      thread: 0,
      seq: null,
      title,
      by: info.runtimeTitle,
      text: info.profile,
      at: info.at,
      ws,
    }]);
    return true;
  }

  /// Enqueues a manager-only push notice that a profile's login is over, to be signed in again: one a workspace it serves
  /// (those the station is in), each not told of it within PROFILE_LOGIN_COOLDOWN_MS (`cooldown`). How many were.
  notifyProfileLogin(info: ProfileLoginNotice, cooldown: ProfileLoginCooldown): number {
    if (this.closed) return 0;
    const notices: Notice[] = [];
    const said = { profile: info.profile, runtime: info.runtimeTitle, station: info.stationName };
    const noticeCode = forPush(code(info.restricted ? "station.notice.profileRestricted" : "station.notice.profileLogin", said));
    for (const ws of new Set(info.workspaces)) {
      if (this.cloud.membership(ws) === null || !cooldown.take(ws, info.profileId, info.at)) continue;
      notices.push({
        to: [],
        audience: "managers",
        kind: "failed",
        session: `profile:${info.profileId}`,
        thread: 0,
        seq: null,
        title: info.stationName,
        by: info.runtimeTitle,
        text: tr(stationLang(), info.restricted ? "station.notice.profileRestricted" : "station.notice.profileLogin", said),
        ...(noticeCode ? { noticeCode } : {}),
        at: info.at,
        ws,
      });
    }
    this.queue(notices);
    return notices.length;
  }

  private queue(notices: Notice[]) {
    if (this.closed || notices.length === 0) return;
    for (const n of notices) {
      if ((n.kind !== "block" && n.kind !== "failed") || n.audience || !n.to.length || this.cloud.provider() !== "stillfail") continue;
      const ws = n.ws ?? this.store.sessionWs(n.session) ?? this.cloud.home();
      if (ws) this.requests.pushed(ws, n.session, n.to, this.now());
    }
    this.waiting.push(...notices);
    this.arm();
  }

  private arm() {
    if (this.closed || this.gathering) return;
    this.gathering = true;
    void this.run(Effect.sleep(GATHER_MS).pipe(Effect.andThen(Effect.sync(() => this.gathered())))).catch(() => {});
  }

  private gathered() {
    if (this.closed) return;
    this.gathering = false;
    const batch = this.waiting.splice(0, MAX_BATCH);
    const dismissing = this.waitingDismiss.splice(0, MAX_BATCH);
    if (this.waiting.length > 0 || this.waitingDismiss.length > 0) this.arm();
    if (this.cloud.removed() || this.cloud.state === null) return;
    // Each workspace's people hear of its own chats: one post a workspace, those of a
    // workspace the station is no longer in dropped.
    const home = this.cloud.home();
    const by = new Map<string | undefined, Notice[]>();
    for (const notice of batch) {
      const ws = notice.ws ?? this.store.sessionWs(notice.session) ?? home;
      if (ws === null || this.cloud.membership(ws) === null) continue;
      const of = ws === home ? undefined : ws;
      const { ws: _ws, ...wire } = notice;
      by.set(of, [...(by.get(of) ?? []), wire]);
    }
    // Dismissals only to still.fail's plane: Comma's takes none.
    const dismissBy = new Map<string | undefined, Dismiss[]>();
    if (this.cloud.provider() === "stillfail") {
      for (const { ws, ...d } of dismissing) {
        if (this.cloud.membership(ws) === null) continue;
        const of = ws === home ? undefined : ws;
        dismissBy.set(of, [...(dismissBy.get(of) ?? []), d]);
        if (!by.has(of)) by.set(of, []);
      }
    }
    const enrollment = this.enrollment();
    const stillfail = this.cloud.provider() === "stillfail";
    for (const [ws, notices] of by) {
      const dismiss = dismissBy.get(ws);
      // A post is a body of at most 256 KiB (`noticeCode`s and dismissals counted): the unit retried and told of.
      const posts = stillfail
        ? packNotifyPosts(notices, ws, dismiss ?? [])
        : splitNotifyBatches(notices.map(({ noticeCode: _, ...rest }) => rest)).map((b) => ({ notices: b, dismiss: [] as Dismiss[] }));
      if (posts.length === 0) continue;
      const wsKey = ws ?? "";
      let q = this.wsQueues.get(wsKey);
      if (!q) {
        q = [];
        this.wsQueues.set(wsKey, q);
      }
      for (const post of posts) {
        if (q.length >= MAX_WS_QUEUE) {
          const dropped = q.shift()!;
          const next = q[0]!;
          // (only into a post of the same workspace and enrollment: an old one's dismissals never go to a new plane)
          if (dropped.dismiss?.length && dropped.ws === next.ws && dropped.home === next.home && sameEnrollment(dropped.enrollment, next.enrollment)) next.dismiss = [...dropped.dismiss, ...(next.dismiss ?? [])].slice(-MAX_BATCH);
        }
        q.push({ notices: post.notices, ws, dismiss: post.dismiss.length > 0 ? post.dismiss : undefined, home, enrollment });
      }
      if (!this.wsDraining.has(wsKey)) {
        this.wsDraining.add(wsKey);
        void this.run(this.drainWorkspace(wsKey)).catch(() => {});
      }
    }
  }

  private drainWorkspace(wsKey: string): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      while (true) {
        if (self.closed) {
          self.wsQueues.delete(wsKey);
          return;
        }
        const q = self.wsQueues.get(wsKey);
        let next = q?.shift();
        if (!next) {
          self.wsQueues.delete(wsKey);
          return;
        }
        // (dismissals a full queue carried over may make this post too big: it goes as several, in order)
        if (next.dismiss?.length && next.enrollment?.provider === "stillfail") {
          const posts = packNotifyPosts(next.notices, next.ws, next.dismiss);
          if (posts.length > 1) {
            const { ws, home, enrollment } = next;
            const mk = (p: (typeof posts)[number]): QueuedPost => ({ notices: p.notices, ws, dismiss: p.dismiss.length > 0 ? p.dismiss : undefined, home, enrollment });
            q!.unshift(...posts.slice(1).map(mk));
            next = mk(posts[0]!);
          }
        }
        yield* self.deliverBatch(next);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          self.wsDraining.delete(wsKey);
          const q = self.wsQueues.get(wsKey);
          if (q && q.length === 0) self.wsQueues.delete(wsKey);
        }),
      ),
    );
  }

  /// The enrollment a post made now is bound to (none while the station is in no workspace).
  private enrollment(): Enrollment | null {
    const s = this.cloud.state;
    if (s === null) return null;
    return { provider: this.cloud.provider(), origin: s.origin, station: s.station, workspace: s.workspace };
  }

  /// Whether the station is still where `was` made a post for: never a post, nor a retry of one, to another plane.
  private stillEnrolled(was: Enrollment | null): boolean {
    if (was === null) return true;
    const s = this.cloud.state;
    return s !== null && s.removed_at == null && this.cloud.provider() === was.provider && s.origin === was.origin && s.station === was.station && s.workspace === was.workspace;
  }

  private deliverBatch({ notices, ws, dismiss, home, enrollment }: QueuedPost): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      for (let attempt = 0; ; attempt++) {
        if (self.closed) return;
        if (!self.stillEnrolled(enrollment)) {
          log.warn("notify", "notices dropped", { n: notices.length, error: "enrollment changed during notify" });
          return;
        }
        const outcome = yield* Effect.result(Effect.tryPromise({
          try: () => self.post(notices, ws, dismiss),
          catch: (error) => error,
        }));
        if (outcome._tag === "Success") {
          // (what reached the plane: the chats its people's phones may show, taken off them as they are read elsewhere)
          const at = self.now();
          const wsOf = ws ?? home;
          if (wsOf !== null) {
            for (const n of notices) {
              if (n.audience !== "managers" && n.to.length > 0 && n.session && !n.session.startsWith("billed:") && !n.session.startsWith("profile:")) {
                self.pushedRecently.pushed(wsOf, n.session, n.to, at);
              }
            }
          }
          log.info("notify", "notices sent", { n: notices.length, ...(dismiss?.length ? { dismissed: dismiss.length } : {}), ...(ws ? { workspace: ws } : {}) });
          return;
        }
        const error = outcome.failure;
        if (self.closed) return;
        if (attempt >= NOTIFY_RETRY_BACKOFF_MS.length || !isRetryableNotifyError(error)) {
          log.warn("notify", "notices dropped", { n: notices.length, error: error instanceof Error ? error.message : String(error) });
          return;
        }
        yield* Effect.sleep(notifyRetryDelayMs(error, attempt)); // timer: bounded transient retry backoff for cloud notify delivery
      }
    });
  }
}
