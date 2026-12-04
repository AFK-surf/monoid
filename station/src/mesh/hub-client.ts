// A station's one outbound connection to its workspace's hub (mesh/hub-protocol.ts): opened by the station, never
// listened for, kept up with a ping and opened again after a backoff when it drops. What the station was told last
// (its mailbox cursor, each workspace's state cursor, its boot epoch) is kept in `<data>/mesh/hub-cursor.json`, so a
// station started again says where it was and the hub sends only what came after.
//
// Messages in its mailbox (`inbox.msg`) are taken once each (by `msgId`, a bounded table kept with the cursor) and
// acknowledged cumulatively only once each one up to that seq was handled: one lost between handling and the ack is
// given again and dropped as seen.
import { existsSync, readFileSync } from "node:fs";
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { PrivateFile } from "../ops/files.ts";
import {
  HUB_PROTOCOL, type AskErrCode, type FanoutAnswer, type FromHub, type InboxMsg, type AskIn, type KickReason, type LiveEvent, type Mode,
  type StateEvent, type StateItem, type StateKind, type StateSnapshotOk, type ToHub, decodeFromHub, encode,
} from "./hub-protocol.ts";

/// The socket a client speaks on: a WebSocket's text frames (Node's own `WebSocket`, or a test's in-memory one).
export interface HubSocket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}
export type HubSocketEvents = { open: () => void; message: (text: string) => void; close: (code: number, reason: string) => void };
/// Opens a socket to `url`, calling `on`'s handlers as it opens, hears a frame and closes (once, whatever ended it).
export type HubDial = (url: string, on: HubSocketEvents) => HubSocket;

/// A WebSocket of Node's own (24+), as a HubDial.
export const nodeDial: HubDial = (url, on) => {
  const ws = new WebSocket(url);
  let closed = false;
  const close = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    on.close(code, reason);
  };
  ws.addEventListener("open", () => on.open());
  ws.addEventListener("message", (ev) => {
    const data = (ev as MessageEvent).data;
    on.message(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8"));
  });
  ws.addEventListener("close", (ev) => close((ev as CloseEvent).code, (ev as CloseEvent).reason));
  ws.addEventListener("error", () => close(1006, "error"));
  return {
    send: (text) => ws.send(text),
    close: (code, reason) => {
      try {
        ws.close(code ?? 1000, reason);
      } catch {}
      close(code ?? 1000, reason ?? "");
    },
  };
};

/// A request the hub refused (its `code`, as `ask.err`/`tell.err`/`state.put.err` said it).
export class HubError extends Error {
  readonly code: string;
  readonly detail: any;
  constructor(code: string, message: string, detail: any = null) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}
/// The hub is not connected now (or the connection dropped before the answer came).
export class HubDown extends HubError {
  constructor(message = "the hub is not connected") {
    super("hub_down", message);
  }
}

/// Backoff between reconnects: 1 s doubling to 30 s.
export const RECONNECT_MS = 1_000;
export const RECONNECT_MOST_MS = 30_000;
/// A ping this often; no frame from the hub for two of these closes the connection, which is opened again.
export const PING_MS = 25_000;
/// A request to the hub answered within this, or failed.
export const REQUEST_MS = 30_000;
/// The messages of the mailbox remembered as taken (by msgId), most recent.
export const SEEN_MOST = 1024;

export type HubCursor = { epoch: number; lastInboxSeq: number; lastStateSeq: Record<string, number>; seen: string[] };

export type HubClientOptions = {
  url: string;
  station: string;
  /// The workspaces this station is in (it is heard in each).
  workspaces: () => string[];
  mode?: Mode;
  token?: string;
  instanceId?: string;
  /// Where the cursor is kept (null: in memory only, as in tests).
  cursorPath: string | null;
  dial?: HubDial;
  /// `f` once, `ms` from now; gives what calls it off (wall.after; a test's clock).
  after?: (ms: number, f: () => void) => () => void;
  /// What this station says of itself as it connects (`describe`).
  describe?: () => any;
  /// The clock the keepalive goes by (wall.now; a test's clock with its `after`).
  now?: () => number;
  pingMs?: number;
  requestMs?: number;
};

type Pending = { resolve: (f: any) => void; reject: (e: Error) => void; cancel: () => void };
type InboxHandler = (msg: InboxMsg) => Promise<void>;
type AskHandler = (ask: AskIn) => Promise<any>;

/// The answer an inbound `ask.in` handler gives to say a refusal (its `{"error": …, refused: true}`).
export class AskRefused extends Error {}

export class HubClient {
  readonly url: string;
  readonly station: string;
  readonly mode: Mode;
  readonly #opts: HubClientOptions;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #dial: HubDial;
  readonly #now: () => number;
  readonly #file: PrivateFile | null;
  #cursor: HubCursor;
  readonly #seen: Set<string>;
  #socket: HubSocket | null = null;
  #welcomed = false;
  #hubId = "";
  #stopped = true;
  #kickedFor: KickReason | null = null;
  #retryWait = 0;
  #retry: (() => void) | null = null;
  #ping: (() => void) | null = null;
  #heardAt = 0;
  #ids = 0;
  readonly #pending = new Map<string, Pending>();
  /// Mailbox seqs being handled, and the highest seq handled with every one before it.
  readonly #inboxGoing = new Set<number>();
  readonly #inboxDone = new Set<number>();
  #acked = 0;
  readonly #listeners = {
    connected: new Set<() => void>(),
    disconnected: new Set<() => void>(),
    state: new Set<(e: StateEvent) => void>(),
    live: new Set<(e: LiveEvent) => void>(),
    kicked: new Set<(reason: KickReason) => void>(),
  };
  /// The workspaces said in the last hello (the hub fans out to this station each of them alone).
  #said = "";
  #inbox: InboxHandler | null = null;
  #ask: AskHandler | null = null;
  /// Counters (tests, metrics): frames sent and heard, connections opened.
  readonly counts = { sent: 0, heard: 0, dials: 0 };

  constructor(opts: HubClientOptions) {
    this.#opts = opts;
    this.url = opts.url;
    this.station = opts.station;
    this.mode = opts.mode ?? "resident";
    this.#after = opts.after ?? wall.after;
    this.#dial = opts.dial ?? nodeDial;
    this.#now = opts.now ?? wall.now;
    this.#file = opts.cursorPath === null ? null : new PrivateFile(opts.cursorPath);
    const read = readCursor(opts.cursorPath);
    // A new epoch at each start: a later session of this station takes the place of an earlier one at the hub.
    this.#cursor = { ...read, epoch: read.epoch + 1 };
    this.#seen = new Set(read.seen);
    this.#acked = read.lastInboxSeq;
    this.#save();
  }

  get epoch(): number {
    return this.#cursor.epoch;
  }
  get lastInboxSeq(): number {
    return this.#cursor.lastInboxSeq;
  }
  get hubId(): string {
    return this.#hubId;
  }
  /// Whether the hub welcomed this connection (requests go now).
  connected(): boolean {
    return this.#welcomed && this.#socket !== null;
  }
  cursor(): HubCursor {
    return { ...this.#cursor, lastStateSeq: { ...this.#cursor.lastStateSeq }, seen: [...this.#seen] };
  }

  // ── listeners ──

  onConnected(f: () => void): () => void {
    return this.#on("connected", f);
  }
  onDisconnected(f: () => void): () => void {
    return this.#on("disconnected", f);
  }
  onStateEvent(f: (e: StateEvent) => void): () => void {
    return this.#on("state", f);
  }
  onLiveEvent(f: (e: LiveEvent) => void): () => void {
    return this.#on("live", f);
  }
  onKicked(f: (reason: KickReason) => void): () => void {
    return this.#on("kicked", f);
  }
  /// Who takes the mailbox's messages: acknowledged once its promise resolves (a rejection is logged and acknowledged
  /// too: a message that fails here would fail again).
  onInboxMsg(f: InboxHandler): void {
    this.#inbox = f;
  }
  /// Who answers requests asked of this station through the hub.
  onAskIn(f: AskHandler): void {
    this.#ask = f;
  }
  #on(k: "connected" | "disconnected" | "state" | "live" | "kicked", f: any): () => void {
    const set = (this.#listeners as any)[k] as Set<any>;
    set.add(f);
    return () => set.delete(f);
  }
  #tell<K extends "connected" | "disconnected" | "state" | "live" | "kicked">(k: K, ...args: any[]): void {
    for (const f of [...(this.#listeners as any)[k] as Set<(...a: any[]) => void>]) {
      try {
        f(...args);
      } catch (e) {
        log.warn("hub", "a hub listener failed", { what: k, error: (e as Error).message });
      }
    }
  }

  // ── the connection ──

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#kickedFor = null;
    this.#open();
  }

  stop(): void {
    this.#stopped = true;
    this.#retry?.();
    this.#retry = null;
    this.#drop("stopped");
    void this.#file?.written();
  }

  /// Closed and opened again at once (a station that slept wakes, a test).
  reconnect(): void {
    this.#drop("reconnecting");
    // (opened again now: no backoff)
    this.#retry?.();
    this.#retry = null;
    this.#retryWait = 0;
    if (!this.#stopped) this.#open();
  }

  /// The station's workspaces may have changed (joined, left, its roster come): where they are not those the last hello
  /// said, the hub is told by connecting again as a later epoch (a hello is the only frame that says them).
  workspacesChanged(): void {
    if (this.#stopped || this.#socket === null || wordOf(this.#opts.workspaces()) === this.#said) return;
    log.info("hub", "this station's workspaces changed; connecting again to say them", {});
    this.nextEpoch();
    this.reconnect();
  }

  /// A later session of this station (a serverless one woken): a new epoch, said at the next hello.
  nextEpoch(): number {
    this.#cursor.epoch++;
    this.#save();
    return this.#cursor.epoch;
  }

  #open(): void {
    if (this.#stopped || this.#socket !== null) return;
    this.counts.dials++;
    let me: HubSocket | null = null;
    const ws = this.#dial(this.url, {
      open: () => {
        if (this.#socket !== me) return;
        this.#heardAt = this.#now();
        const describe = this.#opts.describe?.();
        const workspaces = this.#opts.workspaces();
        this.#said = wordOf(workspaces);
        this.#write({
          type: "hello", protocol: HUB_PROTOCOL, role: "station", station: this.station, workspaces, mode: this.mode,
          epoch: this.#cursor.epoch, lastInboxSeq: this.#cursor.lastInboxSeq, lastStateSeq: { ...this.#cursor.lastStateSeq },
          ...(this.#opts.token ? { token: this.#opts.token } : {}),
          ...(this.#opts.instanceId ? { instanceId: this.#opts.instanceId } : {}),
          ...(describe !== undefined ? { describe } : {}),
        });
      },
      message: (text) => {
        if (this.#socket !== me) return;
        this.#heard(text);
      },
      close: (code, reason) => {
        if (this.#socket !== me) return;
        this.#lost(`closed ${code}${reason ? ` ${reason}` : ""}`);
      },
    });
    me = ws;
    this.#socket = ws;
  }

  /// The connection is gone: what waited on it fails, and it is opened again after a backoff.
  #lost(why: string): void {
    const was = this.#welcomed;
    this.#socket = null;
    this.#welcomed = false;
    this.#ping?.();
    this.#ping = null;
    for (const [id, p] of this.#pending) {
      p.cancel();
      p.reject(new HubDown(`the hub connection closed (${why})`));
      this.#pending.delete(id);
    }
    // (being handled is not being taken: what was not acknowledged comes again on the next connection)
    this.#inboxGoing.clear();
    this.#inboxDone.clear();
    if (was) this.#tell("disconnected");
    if (this.#stopped || this.#kickedFor === "replaced" || this.#kickedFor === "revoked") return;
    this.#retryWait = this.#retryWait === 0 ? RECONNECT_MS : Math.min(this.#retryWait * 2, RECONNECT_MOST_MS);
    log.info("hub", "the hub connection closed; opening it again", { why, waitMs: this.#retryWait });
    this.#retry?.();
    this.#retry = this.#after(this.#retryWait, () => { // timer: backoff on hub reconnect
      this.#retry = null;
      this.#open();
    });
  }

  #drop(why: string): void {
    const s = this.#socket;
    if (s === null) return;
    this.#lost(why);
    try {
      s.close(1000, why);
    } catch {}
  }

  #keepAlive(): void {
    const ms = this.#opts.pingMs ?? PING_MS;
    this.#ping?.();
    const beat = () => {
      this.#ping = this.#after(ms, () => { // timer: hub keepalive ping
        if (!this.connected()) return;
        if (this.#now() - this.#heardAt > 2 * ms) return this.#drop("no pong");
        this.#write({ type: "ping", id: `p${++this.#ids}` });
        beat();
      });
    };
    beat();
  }

  #write(frame: ToHub): void {
    const s = this.#socket;
    if (s === null) throw new HubDown();
    const e = encode(frame);
    if ("error" in e) throw new HubError("too_large", `a ${frame.type} of ${e.bytes} bytes is past the hub's ${e.most}`);
    this.counts.sent++;
    s.send(e.text);
  }

  #heard(text: string): void {
    this.counts.heard++;
    this.#heardAt = this.#now();
    const f = decodeFromHub(text);
    if (f === null) {
      log.warn("hub", "a frame the hub sent was not understood", { bytes: text.length });
      return;
    }
    this.#take(f);
  }

  #take(f: FromHub): void {
    switch (f.type) {
      case "welcome":
        this.#welcomed = true;
        this.#hubId = f.hubId;
        this.#retryWait = 0;
        this.#keepAlive();
        this.#tell("connected");
        return;
      case "ping":
        this.#write({ type: "pong", id: f.id });
        return;
      case "pong":
        return;
      case "kicked":
        this.#kickedFor = f.reason;
        log.warn("hub", "the hub let this connection go", { reason: f.reason });
        this.#tell("kicked", f.reason);
        this.#drop(`kicked: ${f.reason}`);
        return;
      case "state.event":
        this.#stateSeen(f.workspace, f.seq);
        this.#tell("state", f);
        return;
      case "live.event":
        this.#tell("live", f);
        return;
      case "inbox.msg":
        this.#inboxMsg(f);
        return;
      case "ask.in":
        this.#askIn(f);
        return;
      case "wake.task":
        return;
      case "error":
        if (f.id !== undefined) return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code));
        log.warn("hub", "the hub refused a frame", { code: f.code, error: f.error });
        return;
      case "state.put.err": return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code, f));
      case "tell.err": return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code));
      case "ask.err": return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code));
      default:
        if ("id" in f && typeof f.id === "string") return this.#settle(f.id, f, null);
    }
  }

  #settle(id: string, frame: any, error: Error | null): void {
    const p = this.#pending.get(id);
    if (p === undefined) return;
    this.#pending.delete(id);
    p.cancel();
    if (error !== null) p.reject(error);
    else p.resolve(frame);
  }

  /// A frame that is answered: sent, and its answer (or the hub's refusal, or the connection's end) awaited.
  #request<T>(frame: ToHub & { id: string }, ms = this.#opts.requestMs ?? REQUEST_MS): Promise<T> {
    if (!this.connected()) return Promise.reject(new HubDown());
    return new Promise<T>((resolve, reject) => {
      const cancel = this.#after(ms, () => { // timer: a deadline for the hub's answer
        this.#pending.delete(frame.id);
        reject(new HubError("timeout", `the hub did not answer ${frame.type} within ${ms} ms`));
      });
      this.#pending.set(frame.id, { resolve, reject, cancel });
      try {
        this.#write(frame);
      } catch (e) {
        this.#pending.delete(frame.id);
        cancel();
        reject(e as Error);
      }
    });
  }

  #id(): string {
    return `r${++this.#ids}`;
  }

  // ── state ──

  #stateSeen(ws: string, seq: number): void {
    if (seq <= (this.#cursor.lastStateSeq[ws] ?? 0)) return;
    this.#cursor.lastStateSeq[ws] = seq;
    this.#save();
  }

  /// Writes (or with `deleted`, tombstones) `kind/key` in `ws`; `expectedSeq` makes it a compare-and-set (a HubError
  /// `cas_mismatch` carrying `currentSeq` and `currentValue` when another write came first). Its seq.
  async statePut(ws: string, kind: StateKind, key: string, value: any, opts: { expectedSeq?: number; deleted?: boolean } = {}): Promise<number> {
    const ok = await this.#request<{ seq: number }>({
      type: "state.put", id: this.#id(), workspace: ws, kind, key, ...(opts.deleted ? { deleted: true } : { value }),
      ...(opts.expectedSeq !== undefined ? { expectedSeq: opts.expectedSeq } : {}),
    });
    return ok.seq;
  }

  /// What changed in `ws` after `afterSeq` (or with `full`, the newest of every key), of `kinds` (all when none said).
  async stateSync(ws: string, afterSeq: number, kinds?: StateKind[], full = false): Promise<{ headSeq: number; items: StateItem[]; full: boolean }> {
    const ok = await this.#request<{ headSeq: number; items: StateItem[]; full: boolean }>({
      type: "state.sync", id: this.#id(), workspace: ws, afterSeq, ...(kinds ? { kinds } : {}), ...(full ? { full: true } : {}),
    });
    for (const i of ok.items) this.#stateSeen(ws, i.seq);
    this.#stateSeen(ws, ok.headSeq);
    return ok;
  }

  /// Every key of `kind` in `ws` as it is now: one request, however many stations wrote them.
  stateSnapshot(ws: string, kind: StateKind): Promise<StateSnapshotOk> {
    return this.#request<StateSnapshotOk>({ type: "state.snapshot", id: this.#id(), workspace: ws, kind });
  }

  // ── live ──

  livePub(ws: string, topic: string, key: string, value: any): void {
    if (this.connected()) this.#write({ type: "live.pub", workspace: ws, topic, key, value });
  }
  liveSub(ws: string, topics: string[]): void {
    if (this.connected()) this.#write({ type: "live.sub", workspace: ws, topics });
  }
  liveUnsub(ws: string, topics: string[]): void {
    if (this.connected()) this.#write({ type: "live.unsub", workspace: ws, topics });
  }

  // ── tell, ask ──

  /// Tells `to` in `ws` durably (`msgId`: one for each message, kept as it is retried). Its mailbox seq, and whether its
  /// station is being woken for it.
  tell(ws: string, to: string, request: any, msgId: string): Promise<{ seq: number; waking: boolean }> {
    return this.#request<{ seq: number; waking?: boolean }>({ type: "tell", id: this.#id(), msgId, workspace: ws, to, request })
      .then((ok) => ({ seq: ok.seq, waking: ok.waking === true }));
  }

  /// Asks `to` in `ws` and awaits its answer (a HubError with `ask.err`'s code otherwise).
  async ask(ws: string, to: string, request: any, opts: { timeoutMs?: number; wake?: boolean } = {}): Promise<any> {
    const timeoutMs = opts.timeoutMs ?? REQUEST_MS;
    const ok = await this.#request<{ result: any }>({
      type: "ask", id: this.#id(), workspace: ws, to, request, timeoutMs, ...(opts.wake ? { wake: true } : {}),
    }, timeoutMs + 5_000);
    return ok.result;
  }

  /// Asks every station of `ws` online now (`includeSleeping`: those asleep too, woken), answered by each, by id.
  async fanoutAsk(ws: string, request: any, opts: { timeoutMs?: number; includeSleeping?: boolean } = {}): Promise<Record<string, FanoutAnswer>> {
    const timeoutMs = opts.timeoutMs ?? 6_000;
    const ok = await this.#request<{ answers: Record<string, FanoutAnswer> }>({
      type: "fanout.ask", id: this.#id(), workspace: ws, request, timeoutMs, ...(opts.includeSleeping ? { includeSleeping: true } : {}),
    }, timeoutMs + 5_000);
    return ok.answers;
  }

  // ── sleep ──

  /// Asks the hub to let this station sleep, with what it took of its mailbox: `ok` once nothing more can come to it
  /// awake (`sleepSeq`), else why not.
  sleepReq(reason = "idle"): Promise<{ ok: true; sleepSeq: number } | { ok: false; reason: string; latestInboxSeq?: number }> {
    return this.#request<any>({ type: "sleep.req", id: this.#id(), lastInboxSeq: this.#cursor.lastInboxSeq, epoch: this.#cursor.epoch, reason })
      .then((f) => (f.type === "sleep.ok" ? { ok: true as const, sleepSeq: f.sleepSeq } : { ok: false as const, reason: f.reason, ...(f.latestInboxSeq !== undefined ? { latestInboxSeq: f.latestInboxSeq } : {}) }));
  }

  /// Whether a mailbox message is being handled now (a station about to sleep waits for none).
  inboxBusy(): boolean {
    return this.#inboxGoing.size > 0;
  }

  // ── inbound ──

  #inboxMsg(m: InboxMsg): void {
    // (one acknowledged already, or being handled: given again by a reconnect)
    if (m.seq <= this.#acked || this.#inboxGoing.has(m.seq) || this.#inboxDone.has(m.seq)) return;
    if (this.#seen.has(m.msgId)) {
      this.#inboxDone.add(m.seq);
      this.#ackUpTo(m.seq);
      return;
    }
    this.#inboxGoing.add(m.seq);
    const handler = this.#inbox;
    const done = () => {
      if (!this.#inboxGoing.delete(m.seq)) return;
      this.#remember(m.msgId);
      this.#inboxDone.add(m.seq);
      this.#ackUpTo(m.seq);
    };
    if (handler === null) {
      // (no one takes them yet: left for the next connection, unacknowledged)
      this.#inboxGoing.delete(m.seq);
      return;
    }
    handler(m).then(done, (e) => {
      log.warn("hub", "a message of the mailbox failed", { from: m.from.slice(0, 12), method: String(m.request?.method ?? ""), error: (e as Error).message });
      done();
    });
  }

  /// Acknowledges the highest seq with every one before it handled, as far as this connection knows them: the hub's
  /// seqs of one station's mailbox go up but may skip (a seq of another subject between), so only those heard count.
  #ackUpTo(_seq: number): void {
    let top = this.#acked;
    const done = [...this.#inboxDone].sort((a, b) => a - b);
    const going = [...this.#inboxGoing];
    for (const s of done) {
      if (going.some((g) => g < s)) break;
      top = s;
    }
    if (top <= this.#acked) return;
    for (const s of done) if (s <= top) this.#inboxDone.delete(s);
    this.#acked = top;
    this.#cursor.lastInboxSeq = top;
    this.#save();
    if (this.connected()) this.#write({ type: "inbox.ack", seq: top });
  }

  #remember(msgId: string): void {
    this.#seen.delete(msgId);
    this.#seen.add(msgId);
    while (this.#seen.size > SEEN_MOST) this.#seen.delete(this.#seen.values().next().value!);
  }

  #askIn(a: AskIn): void {
    const handler = this.#ask;
    const reply = (r: { result?: any; error?: string; refused?: boolean }) => {
      if (!this.connected()) return;
      try {
        this.#write({ type: "reply", id: a.id, ...r });
      } catch (e) {
        // (an answer too large for the hub: said so, to be asked by iroh)
        if (e instanceof HubError && e.code === "too_large") this.#write({ type: "reply", id: a.id, error: e.message });
      }
    };
    if (handler === null) return reply({ error: "station is starting" });
    handler(a).then((result) => reply({ result: result ?? null }), (e) => reply({ error: (e as Error).message, ...(e instanceof AskRefused || (e as any)?.refused === true ? { refused: true } : {}) }));
  }

  #save(): void {
    if (this.#file === null) return;
    void this.#file.write(`${JSON.stringify({ ...this.#cursor, seen: [...this.#seen] })}\n`).catch((e) => log.warn("hub", "the hub cursor was not written", { error: (e as Error).message }));
  }

  /// What was written of the cursor (tests).
  written(): Promise<void> {
    return this.#file?.written() ?? Promise.resolve();
  }
}

const wordOf = (workspaces: string[]) => [...new Set(workspaces)].sort().join("\n");

/// The cursor as kept, or one from nothing.
export function readCursor(path: string | null): HubCursor {
  const empty: HubCursor = { epoch: 0, lastInboxSeq: 0, lastStateSeq: {}, seen: [] };
  if (path === null) return empty;
  try {
    if (!existsSync(path)) return empty; // sync: read once, as the hub client is made at start
    const raw = JSON.parse(readFileSync(path, "utf8")); // sync: read once, as the hub client is made at start
    const nat = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);
    const seqs: Record<string, number> = {};
    for (const [ws, s] of Object.entries(raw?.lastStateSeq ?? {})) if (nat(s) > 0) seqs[ws] = nat(s);
    return {
      epoch: nat(raw?.epoch),
      lastInboxSeq: nat(raw?.lastInboxSeq),
      lastStateSeq: seqs,
      seen: Array.isArray(raw?.seen) ? raw.seen.filter((s: unknown): s is string => typeof s === "string").slice(-SEEN_MOST) : [],
    };
  } catch (e) {
    log.warn("hub", "hub-cursor.json not read; starting from nothing", { error: (e as Error).message });
    return empty;
  }
}

/// The code of a failed ask as PeerBus says failures: refused, not there now, or neither.
export const askCodeOf = (e: unknown): AskErrCode | "hub_down" | null => (e instanceof HubError ? (e.code as AskErrCode) : null);
