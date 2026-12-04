// A Monoid Hub in memory (mesh/hub-protocol.ts v1), for tests only: the real one (Gleam + NATS) is not in this
// repository. Stations reach it through `dial` (a HubDial: no socket, no port), each frame handed over on a microtask in
// order, so a test runs the same way every time and waits on `settle()`.
//
// It keeps what the spec says a hub keeps: each workspace's STATE (one value a key, a per-workspace seq, compare-and-set
// by `expectedSeq`, tombstones), each station's INBOX (one seq a station across its workspaces, at-least-once until
// acknowledged, a msgId taken once), asks answered now by stations online, and SLEEP as one compare-and-set on the
// mailbox's seq: a station is let sleep only when nothing came to it after what it says it took and no ask to it is
// under way. A station asleep told something is woken (`waker`), and as it says hello again (a later epoch) it is given
// what it missed, the connection of its earlier epoch let go (`kicked`).
import { createHash, randomBytes } from "node:crypto";
import { HUB_PROTOCOL, decodeToHub, encode, hubHelloSignMessage, type FromHub, type StateItem, type StateKind, type ToHub } from "../src/mesh/hub-protocol.ts";
import { verifyHubPqSignature, type HubDial, type HubSocket, type HubSocketEvents } from "../src/mesh/hub-client.ts";

type Json = any;
type Kept = StateItem & { workspace: string };
type Msg = { seq: number; msgId: string; workspace: string; from: string; request: Json; at: number };

type Conn = {
  id: number;
  nonce: string;
  on: HubSocketEvents;
  open: boolean;
  /// Set once its hello was welcomed.
  role: "station" | "waker" | "client";
  station: string | null;
  account: string;
  readOnly: boolean;
  epoch: number;
  workspaces: string[];
  mode: "resident" | "serverless";
  focus: { workspace: string; station: string; open: string[]; host: boolean; job: string[] } | null;
};

type Station = {
  conn: Conn | null;
  pkSha256: string | null;
  epoch: number;
  state: "online" | "draining" | "asleep" | "away";
  mode: "resident" | "serverless";
  inbox: Msg[];
  /// The mailbox's next seq (one a station, across its workspaces).
  next: number;
  acked: number;
  msgIds: Set<string>;
  /// Asks to it not answered yet, by the hub's id.
  asking: Set<string>;
};

export type MockHubCounts = {
  /// Connections opened (dials), ever, and open now.
  dials: number;
  /// Frames heard from stations and sent to them, by type.
  in: Map<string, number>;
  out: Map<string, number>;
};

export class MockHub {
  readonly hubId = "mock-hub";
  readonly #conns = new Set<Conn>();
  readonly #stations = new Map<string, Station>();
  readonly #state = new Map<string, { seq: number; kept: Map<string, Kept> }>();
  readonly #asks = new Map<string, { caller: Conn; callerId: string; to: string; fanout?: FanoutWait }>();
  readonly #clientReqs = new Map<string, { caller: Conn; callerId: string; to: string }>();
  #ids = 0;
  #pending = 0;
  readonly counts: MockHubCounts = { dials: 0, in: new Map(), out: new Map() };
  /// Who wakes a station asleep (a test's waker: the station started again).
  waker: ((station: string, workspace: string) => void) | null = null;
  readonly woken: string[] = [];
  /// Whether a frame of `type` from a station is dropped as it comes (a test's lost connection, at a given moment).
  drop: ((frame: ToHub, station: string | null) => boolean) | null = null;
  /// Whether a message told again by its msgId is kept once (false: a hub past its dedupe window, given it again).
  dedupe = true;

  /// A HubDial onto this hub.
  readonly dial: HubDial = (_url, on) => {
    const conn: Conn = {
      id: ++this.#ids, nonce: randomBytes(16).toString("hex"), on, open: true,
      role: "station", station: null, account: "", readOnly: false,
      epoch: 0, workspaces: [], mode: "resident", focus: null,
    };
    this.counts.dials++;
    this.#conns.add(conn);
    this.#later(() => {
      if (!conn.open) return;
      on.open();
      this.#send(conn, { type: "challenge", nonce: conn.nonce });
    });
    const socket: HubSocket = {
      send: (text) => {
        if (!conn.open) return;
        this.#later(() => conn.open && this.#heard(conn, text));
      },
      close: () => this.#close(conn, 1000, "closed by the station"),
    };
    return socket;
  };

  // ── what tests read ──

  /// Connections open now.
  open(): number {
    return [...this.#conns].filter((c) => c.open).length;
  }
  frames(dir: "in" | "out", type?: string): number {
    const m = this.counts[dir];
    return type === undefined ? [...m.values()].reduce((a, b) => a + b, 0) : (m.get(type) ?? 0);
  }
  resetCounts(): void {
    this.counts.in.clear();
    this.counts.out.clear();
  }
  /// The workspaces the station's connection said in its hello (undefined: not connected).
  workspacesOf(station: string): string[] | undefined {
    const c = this.#stations.get(station)?.conn;
    return c ? [...c.workspaces] : undefined;
  }
  stateOf(station: string): Station["state"] {
    return this.#stations.get(station)?.state ?? "away";
  }
  inboxOf(station: string): { seq: number; msgId: string; acked: boolean }[] {
    const s = this.#stations.get(station);
    return (s?.inbox ?? []).map((m) => ({ seq: m.seq, msgId: m.msgId, acked: m.seq <= (s?.acked ?? 0) }));
  }
  value(ws: string, kind: StateKind, key: string): Json {
    const k = this.#state.get(ws)?.kept.get(`${kind}\0${key}`);
    return k === undefined || k.deleted ? undefined : k.value;
  }
  /// Nothing handed over is still on its way.
  idle(): boolean {
    return this.#pending === 0;
  }
  /// The station's connection dropped (its machine gone, the network): closed with no word to either side first.
  cut(station: string): void {
    const c = this.#stations.get(station)?.conn;
    if (c) this.#close(c, 1006, "cut");
  }

  // ── the wire ──

  #later(f: () => void): void {
    this.#pending++;
    queueMicrotask(() => {
      this.#pending--;
      f();
    });
  }

  #send(conn: Conn, frame: FromHub): void {
    if (!conn.open) return;
    const e = encode(frame);
    if ("error" in e) throw new Error(`the mock hub sent a frame too large: ${frame.type}`);
    this.counts.out.set(frame.type, (this.counts.out.get(frame.type) ?? 0) + 1);
    this.#later(() => conn.open && conn.on.message(e.text));
  }

  #close(conn: Conn, code: number, reason: string): void {
    if (!conn.open) return;
    conn.open = false;
    const st = conn.role === "station" && conn.station !== null ? this.#stations.get(conn.station) : undefined;
    if (st !== undefined && st.conn === conn) {
      st.conn = null;
      if (st.state !== "asleep") st.state = "away";
      // (an ask to it answered no more)
      for (const id of [...st.asking]) this.#answer(id, { error: "the station went away", code: "no_link" });
      for (const [id, cr] of [...this.#clientReqs]) {
        if (cr.to === conn.station) {
          this.#clientReqs.delete(id);
          this.#send(cr.caller, { type: "client.res.err", id: cr.callerId, code: "no_link", error: "the station went away" });
        }
      }
      for (const ws of conn.workspaces) this.#broadcastLife(ws, conn.station!, st.state, st.mode, st.epoch);
    }
    if (conn.role === "client" && conn.focus !== null) {
      const prev = conn.focus;
      conn.focus = null;
      this.#notifyWatch(prev.workspace, prev.station);
    }
    for (const [id, a] of this.#asks) if (a.caller === conn && a.fanout === undefined) this.#asks.delete(id);
    for (const [id, cr] of this.#clientReqs) if (cr.caller === conn) this.#clientReqs.delete(id);
    this.#later(() => conn.on.close(code, reason));
  }

  #heard(conn: Conn, text: string): void {
    const f = decodeToHub(text);
    if (f === null) return this.#send(conn, { type: "error", code: "bad_frame", error: "not a v1 frame" });
    this.counts.in.set(f.type, (this.counts.in.get(f.type) ?? 0) + 1);
    if (this.drop?.(f, conn.station)) return;
    if (f.type !== "hello" && conn.station === null) return this.#send(conn, { type: "error", code: "no_hello" });
    switch (f.type) {
      case "hello": return this.#hello(conn, f);
      case "ping": return this.#send(conn, { type: "pong", id: f.id });
      case "pong": return;
      case "state.put": return this.#put(conn, f);
      case "state.sync": return this.#sync(conn, f);
      case "tell": return this.#tell(conn, f);
      case "inbox.ack": {
        const st = this.#stations.get(conn.station!)!;
        if (f.seq > st.acked) st.acked = f.seq;
        return;
      }
      case "ask": return this.#ask(conn, f);
      case "reply": {
        if (f.refused) return this.#answer(f.id, { error: f.error ?? "refused", code: "refused" });
        if (f.error !== undefined) return this.#answer(f.id, { error: f.error, code: "error" });
        return this.#answer(f.id, { ok: f.result ?? null });
      }
      case "fanout.ask": return this.#fanout(conn, f);
      case "sleep.req": return this.#sleep(conn, f);
      case "wake.pending": case "wake.fail": return;
      case "client.stations": return this.#clientStations(conn, f);
      case "client.req": return this.#clientReq(conn, f);
      case "client.res.out": return this.#clientResOut(f);
      case "client.focus": return this.#clientFocus(conn, f);
      case "station.event": return this.#stationEvent(conn, f);
      case "station.live": return this.#stationLive(conn, f);
    }
  }

  /// Writes a state key directly without sending `state.event` to `skipStation` (tests simulating a NATS gap).
  writeSilent(ws: string, kind: StateKind, key: string, value: Json, from = "other", skipStation?: string): number {
    const s = this.#ws(ws);
    const item: Kept = { workspace: ws, kind, key, seq: ++s.seq, from, value, at: 0 };
    s.kept.set(`${kind}\0${key}`, item);
    for (const c of this.#conns) {
      if (!c.open || c.station === null || c.station === skipStation || !c.workspaces.includes(ws)) continue;
      const { workspace: _w, ...rest } = item;
      this.#send(c, { type: "state.event", workspace: ws, ...rest });
    }
    return item.seq;
  }

  #hello(conn: Conn, f: Extract<ToHub, { type: "hello" }>): void {
    const msg = hubHelloSignMessage(conn.nonce, f.station, f.role === "client" ? 0 : f.epoch, f.workspaces);
    if (!f.publicKey || !f.signature || !verifyHubPqSignature(f.publicKey, msg, f.signature)) {
      this.#send(conn, { type: "error", code: "unauthorized", error: "invalid ML-DSA-87 signature" });
      return this.#later(() => this.#close(conn, 4003, "unauthorized"));
    }
    if (f.role === "client") {
      conn.role = "client";
      conn.station = f.station;
      conn.account = typeof f.account === "string" && f.account !== "" ? f.account : f.station;
      conn.readOnly = f.readOnly === true;
      conn.epoch = 0;
      conn.workspaces = [...f.workspaces];
      this.#send(conn, {
        type: "welcome", protocol: HUB_PROTOCOL, hubId: this.hubId, station: f.station, epoch: 0,
        role: "client", account: conn.account, readOnly: conn.readOnly,
      });
      return;
    }
    const pkSha256 = createHash("sha256").update(Buffer.from(f.publicKey, "base64url")).digest("hex");
    let st = this.#stations.get(f.station);
    if (st === undefined) {
      st = { conn: null, pkSha256, epoch: 0, state: "away", mode: "resident", inbox: [], next: 1, acked: 0, msgIds: new Set(), asking: new Set() };
      this.#stations.set(f.station, st);
    } else if (st.pkSha256 !== null && st.pkSha256 !== pkSha256) {
      this.#send(conn, { type: "error", code: "unauthorized", error: "station ML-DSA-87 public key mismatch" });
      return this.#later(() => this.#close(conn, 4003, "unauthorized"));
    } else {
      st.pkSha256 = pkSha256;
    }
    if (f.epoch < st.epoch) {
      // (an earlier session of a station a later one took the place of)
      this.#send(conn, { type: "kicked", reason: "replaced", epoch: st.epoch });
      return this.#later(() => this.#close(conn, 4001, "replaced"));
    }
    const old = st.conn;
    if (old !== null && old !== conn) {
      // (told why, then closed)
      this.#send(old, { type: "kicked", reason: "replaced", epoch: f.epoch });
      this.#later(() => this.#close(old, 4001, "replaced"));
    }
    conn.role = f.role;
    conn.station = f.station;
    conn.epoch = f.epoch;
    conn.workspaces = [...f.workspaces];
    conn.mode = f.mode ?? "resident";
    st.conn = conn;
    st.epoch = f.epoch;
    st.mode = conn.mode;
    st.state = "online";
    // (what it says it took of its mailbox is taken: never given again)
    if ((f.lastInboxSeq ?? 0) > st.acked) st.acked = f.lastInboxSeq!;
    this.#send(conn, { type: "welcome", protocol: HUB_PROTOCOL, hubId: this.hubId, station: f.station, epoch: f.epoch });
    for (const ws of conn.workspaces) this.#broadcastLife(ws, f.station, st.state, st.mode, st.epoch);
    for (const m of st.inbox) if (m.seq > st.acked) this.#deliver(conn, m);
  }

  #ws(ws: string) {
    let s = this.#state.get(ws);
    if (s === undefined) this.#state.set(ws, (s = { seq: 0, kept: new Map() }));
    return s;
  }

  #put(conn: Conn, f: Extract<ToHub, { type: "state.put" }>): void {
    const s = this.#ws(f.workspace);
    const k = `${f.kind}\0${f.key}`;
    const was = s.kept.get(k);
    if (f.expectedSeq !== undefined && (was?.seq ?? 0) !== f.expectedSeq) {
      return this.#send(conn, {
        type: "state.put.err", id: f.id, code: "cas_mismatch", currentSeq: was?.seq ?? 0, ...(was !== undefined && !was.deleted ? { currentValue: was.value } : {}),
      });
    }
    const item: Kept = { workspace: f.workspace, kind: f.kind, key: f.key, seq: ++s.seq, from: conn.station!, ...(f.deleted ? { deleted: true } : { value: f.value }), at: 0 };
    s.kept.set(k, item);
    this.#send(conn, { type: "state.put.ok", id: f.id, seq: item.seq });
    for (const c of this.#conns) {
      if (c === conn || !c.open || c.station === null || !c.workspaces.includes(f.workspace)) continue;
      const { workspace: _w, ...rest } = item;
      this.#send(c, { type: "state.event", workspace: f.workspace, ...rest });
    }
  }

  #sync(conn: Conn, f: Extract<ToHub, { type: "state.sync" }>): void {
    const s = this.#ws(f.workspace);
    const kinds = f.kinds === undefined ? null : new Set<string>(f.kinds);
    const items = [...s.kept.values()]
      .filter((k) => (kinds === null || kinds.has(k.kind)) && (f.full === true || k.seq > f.afterSeq))
      .sort((a, b) => a.seq - b.seq)
      .map(({ workspace: _w, ...i }) => i);
    this.#send(conn, { type: "state.sync.ok", id: f.id, workspace: f.workspace, full: f.full === true, headSeq: s.seq, items });
  }

  #deliver(conn: Conn, m: Msg): void {
    this.#send(conn, { type: "inbox.msg", seq: m.seq, msgId: m.msgId, workspace: m.workspace, from: m.from, request: m.request, at: m.at });
  }

  #wake(station: string, ws: string): void {
    this.woken.push(station);
    this.waker?.(station, ws);
  }

  #tell(conn: Conn, f: Extract<ToHub, { type: "tell" }>): void {
    let st = this.#stations.get(f.to);
    if (st === undefined) {
      st = { conn: null, pkSha256: null, epoch: 0, state: "away", mode: "resident", inbox: [], next: 1, acked: 0, msgIds: new Set(), asking: new Set() };
      this.#stations.set(f.to, st);
    }
    const seen = st.inbox.find((m) => m.msgId === f.msgId);
    if (this.dedupe && (seen !== undefined || st.msgIds.has(f.msgId))) return this.#send(conn, { type: "tell.ok", id: f.id, seq: seen?.seq ?? st.acked });
    const m: Msg = { seq: st.next++, msgId: f.msgId, workspace: f.workspace, from: conn.station!, request: f.request, at: 0 };
    st.inbox.push(m);
    st.msgIds.add(f.msgId);
    const waking = st.state === "asleep";
    this.#send(conn, { type: "tell.ok", id: f.id, seq: m.seq, ...(waking ? { waking: true } : {}) });
    if (st.conn !== null && (st.state === "online" || st.state === "draining")) this.#deliver(st.conn, m);
    else if (waking) this.#wake(f.to, f.workspace);
  }

  #ask(conn: Conn, f: Extract<ToHub, { type: "ask" }>): void {
    const st = this.#stations.get(f.to);
    if (st === undefined || st.conn === null || st.state === "away") {
      if (st?.state === "asleep") {
        if (f.wake) this.#wake(f.to, f.workspace);
        return this.#send(conn, { type: "ask.err", id: f.id, code: "sleeping", error: "the station is asleep" });
      }
      return this.#send(conn, { type: "ask.err", id: f.id, code: "no_link", error: "the station is not connected to the hub" });
    }
    const id = `h${++this.#ids}`;
    this.#asks.set(id, { caller: conn, callerId: f.id, to: f.to });
    st.asking.add(id);
    this.#send(st.conn, { type: "ask.in", id, workspace: f.workspace, from: conn.station!, request: f.request });
  }

  #answer(id: string, a: { ok: Json } | { error: string; code: string }): void {
    const asked = this.#asks.get(id);
    if (asked === undefined) return;
    this.#asks.delete(id);
    this.#stations.get(asked.to)?.asking.delete(id);
    if (asked.fanout !== undefined) return asked.fanout.got(asked.to, a);
    if ("ok" in a) return this.#send(asked.caller, { type: "ask.ok", id: asked.callerId, result: a.ok });
    this.#send(asked.caller, { type: "ask.err", id: asked.callerId, code: a.code as any, error: a.error });
  }

  #fanout(conn: Conn, f: Extract<ToHub, { type: "fanout.ask" }>): void {
    const answers: Record<string, any> = {};
    const wait = new FanoutWait(() => this.#send(conn, { type: "fanout.ask.ok", id: f.id, answers }));
    for (const [id, st] of this.#stations) {
      if (id === conn.station) continue;
      const c = st.conn;
      if (st.state === "asleep") {
        answers[id] = { error: "the station is asleep", code: "sleeping" };
        continue;
      }
      if (c === null || !c.open || !c.workspaces.includes(f.workspace)) continue;
      const hid = `h${++this.#ids}`;
      wait.add();
      this.#asks.set(hid, { caller: conn, callerId: f.id, to: id, fanout: wait });
      st.asking.add(hid);
      this.#send(c, { type: "ask.in", id: hid, workspace: f.workspace, from: conn.station!, request: f.request });
    }
    wait.onGot = (station, a) => void (answers[station] = a);
    wait.ready();
  }

  #sleep(conn: Conn, f: Extract<ToHub, { type: "sleep.req" }>): void {
    const st = this.#stations.get(conn.station!)!;
    if (f.epoch !== st.epoch) return this.#send(conn, { type: "sleep.rejected", id: f.id, reason: "epoch_mismatch" });
    const latest = st.next - 1;
    if (latest > f.lastInboxSeq) return this.#send(conn, { type: "sleep.rejected", id: f.id, reason: "inbox_advanced", latestInboxSeq: latest });
    if (st.asking.size > 0) return this.#send(conn, { type: "sleep.rejected", id: f.id, reason: "ask_inflight" });
    // The linearization point: from here what comes to it is kept and wakes it.
    st.state = "asleep";
    if (f.lastInboxSeq > st.acked) st.acked = f.lastInboxSeq;
    this.#send(conn, { type: "sleep.ok", id: f.id, sleepSeq: f.lastInboxSeq, epoch: st.epoch });
  }

  #broadcastLife(ws: string, station: string, status: string, mode: string, epoch: number): void {
    for (const c of this.#conns) {
      if (!c.open || c.role !== "client" || !c.workspaces.includes(ws)) continue;
      this.#send(c, { type: "client.life", workspace: ws, station, status, mode, epoch });
    }
  }

  #clientStations(conn: Conn, f: Extract<ToHub, { type: "client.stations" }>): void {
    if (!conn.workspaces.includes(f.workspace)) {
      return this.#send(conn, { type: "error", id: f.id, code: "forbidden", error: "workspace not permitted" });
    }
    const stations: { station: string; status: string; mode?: string; epoch?: number }[] = [];
    for (const [id, st] of this.#stations) {
      if (st.conn !== null && st.conn.workspaces.includes(f.workspace)) {
        stations.push({ station: id, status: st.state, mode: st.mode, epoch: st.epoch });
      }
    }
    this.#send(conn, { type: "client.stations.ok", id: f.id, workspace: f.workspace, stations });
  }

  #clientReq(conn: Conn, f: Extract<ToHub, { type: "client.req" }>): void {
    if (!conn.workspaces.includes(f.workspace)) {
      return this.#send(conn, { type: "client.res.err", id: f.id, code: "refused", error: "workspace not permitted" });
    }
    const st = this.#stations.get(f.to);
    if (st === undefined || st.conn === null || !st.conn.workspaces.includes(f.workspace)) {
      return this.#send(conn, { type: "client.res.err", id: f.id, code: "no_link", error: "station not connected" });
    }
    const id = `c${++this.#ids}`;
    this.#clientReqs.set(id, { caller: conn, callerId: f.id, to: f.to });
    this.#send(st.conn, {
      type: "client.req.in", id, workspace: f.workspace, account: conn.account, readOnly: conn.readOnly,
      method: f.method, path: f.path,
      ...(f.headers !== undefined ? { headers: f.headers } : {}),
      ...(f.bodyB64 !== undefined ? { bodyB64: f.bodyB64 } : {}),
      ...(f.credential !== undefined ? { credential: f.credential } : {}),
    });
  }

  #clientResOut(f: Extract<ToHub, { type: "client.res.out" }>): void {
    const req = this.#clientReqs.get(f.id);
    if (req === undefined) return;
    this.#clientReqs.delete(f.id);
    if (f.code !== undefined) {
      this.#send(req.caller, { type: "client.res.err", id: req.callerId, code: f.code, ...(f.error ? { error: f.error } : {}) });
    } else {
      this.#send(req.caller, {
        type: "client.res", id: req.callerId, status: f.status,
        ...(f.headers !== undefined ? { headers: f.headers } : {}),
        ...(f.bodyB64 !== undefined ? { bodyB64: f.bodyB64 } : {}),
      });
    }
  }

  #clientFocus(conn: Conn, f: Extract<ToHub, { type: "client.focus" }>): void {
    if (!conn.workspaces.includes(f.workspace)) return;
    const prev = conn.focus;
    conn.focus = f.station === "" ? null : {
      workspace: f.workspace, station: f.station,
      open: [...(f.open ?? [])], host: f.host === true,
      job: (f.logs ?? []).map((l) => l.job),
    };
    if (prev !== null && (prev.workspace !== f.workspace || prev.station !== f.station)) {
      this.#notifyWatch(prev.workspace, prev.station);
    }
    if (f.station !== "") this.#notifyWatch(f.workspace, f.station);
  }

  #notifyWatch(ws: string, station: string): void {
    const st = this.#stations.get(station);
    if (st === undefined || st.conn === null || !st.conn.workspaces.includes(ws)) return;
    const open = new Set<string>();
    const job = new Set<string>();
    let host = false;
    for (const c of this.#conns) {
      if (!c.open || c.role !== "client" || c.focus === null) continue;
      if (c.focus.workspace !== ws || c.focus.station !== station) continue;
      for (const k of c.focus.open) open.add(k);
      for (const j of c.focus.job) job.add(j);
      if (c.focus.host) host = true;
    }
    this.#send(st.conn, {
      type: "client.watch", workspace: ws, open: [...open].sort(), host,
      logs: [...job].sort().map((j): [string, number] => [j, 200]),
    });
  }

  #stationEvent(conn: Conn, f: Extract<ToHub, { type: "station.event" }>): void {
    if (conn.role !== "station" || !conn.workspaces.includes(f.workspace)) return;
    for (const c of this.#conns) {
      if (!c.open || c.role !== "client" || !c.workspaces.includes(f.workspace)) continue;
      this.#send(c, {
        type: "client.event", workspace: f.workspace, station: conn.station!, event: f.event,
        ...(f.eventId !== undefined ? { eventId: f.eventId } : {}),
        ...(f.key !== undefined ? { key: f.key } : {}),
        data: f.data,
      });
    }
  }

  #stationLive(conn: Conn, f: Extract<ToHub, { type: "station.live" }>): void {
    if (conn.role !== "station" || !conn.workspaces.includes(f.workspace)) return;
    for (const c of this.#conns) {
      if (!c.open || c.role !== "client" || c.focus === null) continue;
      if (c.focus.workspace !== f.workspace || c.focus.station !== conn.station) continue;
      const watches =
        (f.channel === "host" && c.focus.host) ||
        (f.channel.startsWith("open:") && c.focus.open.includes(f.channel.slice(5))) ||
        (f.channel.startsWith("job:") && c.focus.job.includes(f.channel.slice(4)));
      if (watches) {
        this.#send(c, { type: "client.live", workspace: f.workspace, station: conn.station!, channel: f.channel, event: f.event, data: f.data });
      }
    }
  }
}

class FanoutWait {
  #left = 0;
  #armed = false;
  #done = false;
  onGot: (station: string, a: any) => void = () => {};
  readonly finish: () => void;
  constructor(finish: () => void) {
    this.finish = finish;
  }
  add(): void {
    this.#left++;
  }
  got(station: string, a: any): void {
    this.onGot(station, a);
    this.#left--;
    this.#check();
  }
  ready(): void {
    this.#armed = true;
    this.#check();
  }
  #check(): void {
    if (this.#armed && !this.#done && this.#left === 0) {
      this.#done = true;
      this.finish();
    }
  }
}

/// Timers that never fire by themselves (a test fires them: `fire`), as the station's `after`.
export function manualTimers() {
  const due = new Set<{ ms: number; f: () => void }>();
  return {
    after: (ms: number, f: () => void) => {
      const t = { ms, f };
      due.add(t);
      return () => void due.delete(t);
    },
    /// Fires every timer waiting at most `ms` (all when none said), once.
    fire(ms = Infinity): number {
      const now = [...due].filter((t) => t.ms <= ms);
      for (const t of now) {
        due.delete(t);
        t.f();
      }
      return now.length;
    },
    waiting: () => due.size,
  };
}

/// Lets what the hub and the stations set going run: turns of the loop until `rounds` in a row had nothing handed over.
export async function settle(hub: MockHub, rounds = 20): Promise<void> {
  for (let quiet = 0; quiet < rounds; ) {
    await new Promise((r) => setImmediate(r));
    quiet = hub.idle() && !process.getActiveResourcesInfo().some((r) => r === "FSReqPromise" || r === "FSReqCallback" || r === "CloseReq") ? quiet + 1 : 0;
  }
}
