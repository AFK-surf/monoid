import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

async function loadStationBundle(): Promise<{
  CAP_ORG_ONEWAY: string;
  CAP_ORG_RPC: string;
  CAP_ORG_NO_CLAUDE_SUBAGENTS: string;
  hasCap: (caps: string | null | undefined, cap: string) => boolean;
  stationCaps: (input: unknown) => string;
  /** The public Station as it is: no reply type of its own. */
  BaseStation: new (ctx: unknown, env: unknown) => {
    webSocketMessage: (ws: WebSocket, message: string | ArrayBuffer) => Promise<void>;
  };
  Station: new (ctx: unknown, env: unknown) => {
    request: (station: string, payload: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
    webSocketMessage: (ws: WebSocket, message: string | ArrayBuffer) => Promise<void>;
    webSocketClose: (ws: WebSocket, code: number) => Promise<void>;
    alarm: () => Promise<void>;
    stationScheduleDue: (next: number | null, gen: number, epoch?: number) => Promise<void>;
    pushMissedSchedule: (station: string, gen: number, current: () => boolean) => Promise<"sent" | "stale" | "skipped">;
    deliver: (station: string, body: { clearScheduleDueThrough?: number; frames?: string[]; liveOnly?: boolean }) => Promise<{ live: boolean }>;
    fetch: (request: Request) => Promise<Response>;
    connected: (station: string, version: string | null, caps?: string) => Promise<{ frame: string | null; gen: number }>;
    relayToken: (station: string) => Promise<string>;
    signMembership?: (...args: unknown[]) => Promise<unknown>;
  };
}> {
  if (!(globalThis as Record<string, unknown>).WebSocketRequestResponsePair) {
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
      request: string;
      response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    };
  }
  const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
  const cfStubPlugin: esbuild.Plugin = {
    name: "cf-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
        path: args.path,
        namespace: "cf-stub",
      }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
        if (args.path === "cloudflare:workers") {
          return {
            loader: "js",
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
          };
        }
        return {
          loader: "js",
          contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
        };
      });
    },
  };
  const built = await esbuild.build({
    stdin: {
      contents: `
        export { CAP_ORG_ONEWAY, CAP_ORG_RPC, CAP_ORG_NO_CLAUDE_SUBAGENTS, hasCap, stationCaps } from "./station-caps.ts";
        import { Station as PublicStation } from "./station.ts";
        export { PublicStation as BaseStation };
        // A station object asking its station something (Station \`ask\`), as a subclass does: "test_ask" frames to a
        // station saying it has "test-ask", answered by "test_reply" ones.
        export class Station extends PublicStation {
          replies = new Set(["test_reply"]);
          request(station, payload, timeoutMs) {
            return this.ask(station, "test-ask", { type: "test_ask", ...payload }, timeoutMs);
          }
        }
      `,
      resolveDir: cloudSrc,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [cfStubPlugin],
  });
  const code = built.outputFiles[0]!.text;
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(url)) as Awaited<ReturnType<typeof loadStationBundle>>;
}

test("stationCaps keeps normalized allowlisted caps and hasCap checks membership", async () => {
  const { CAP_ORG_ONEWAY, CAP_ORG_RPC, CAP_ORG_NO_CLAUDE_SUBAGENTS, hasCap, stationCaps } = await loadStationBundle();
  assert.equal(stationCaps("org-oneway"), "org-oneway");
  assert.equal(stationCaps("org-rpc"), "org-rpc");
  assert.equal(stationCaps("org-no-claude-subagents"), "org-no-claude-subagents");
  assert.equal(stationCaps("org-rpc, org-oneway, unknown-cap, org-rpc"), "org-oneway,org-rpc");
  assert.equal(stationCaps(["org-rpc", "org-oneway", "evil"]), "org-oneway,org-rpc");
  assert.equal(stationCaps("org-oneway-extra"), "");
  assert.equal(stationCaps("x".repeat(300)), "");
  assert.equal(hasCap("org-oneway,org-rpc", CAP_ORG_ONEWAY), true);
  assert.equal(hasCap("org-oneway,org-rpc", CAP_ORG_RPC), true);
  assert.equal(hasCap("org-oneway,org-no-claude-subagents", CAP_ORG_NO_CLAUDE_SUBAGENTS), true);
  assert.equal(hasCap("org-oneway", CAP_ORG_NO_CLAUDE_SUBAGENTS), false);
  assert.equal(hasCap("org-oneway", CAP_ORG_RPC), false);
  assert.equal(hasCap("org-rpc", CAP_ORG_ONEWAY), false);
  assert.equal(hasCap("", CAP_ORG_RPC), false);
});

class FakeSocket {
  readyState = 1; // OPEN
  sent: string[] = [];
  attachment: Record<string, unknown>;
  closed: { code?: number; reason?: string } | null = null;
  constructor(attachment: Record<string, unknown> = {}) {
    this.attachment = attachment;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  serializeAttachment(next: Record<string, unknown>) {
    this.attachment = next;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closed = { code, reason };
  }
}

/** What the fake Directory was told by a station (`stationSaid`), in order. */
type Said = { station: string; message: string }[];

async function makeStationObject(sockets: FakeSocket[], said?: Said) {
  const { Station } = await loadStationBundle();
  return new Station(stationCtx(sockets), stationEnv(said));
}

function stationCtx(sockets: FakeSocket[]) {
  return {
    setWebSocketAutoResponse() {},
    getWebSockets: () => sockets,
    storage: {
      kv: {
        get: () => undefined,
        put() {},
        delete() {},
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
  };
}

/** A Directory that records what it is told in `said`, or refuses it when there is none (a reply must never reach it). */
function stationEnv(said?: Said) {
  return {
    DIRECTORY: {
      getByName: () => ({
        stationLeft: async () => {},
        stationSaid: async (station: string, message: string) => {
          if (!said) throw new Error("stationSaid must not be called for a reply");
          said.push({ station, message });
          return [];
        },
        stationPersonLockAsks: async () => [],
      }),
    },
  };
}

const STATION_ID = "a".repeat(64);

test("station scheduled deadline reports replace, expire once and clear", async () => {
  const { Station } = await loadStationBundle();
  const objects = new Map<string, unknown>();
  const alarms: number[] = [];
  let pushes = 0;
  let failPush = false;
  let replaceDuringPush: (() => Promise<void>) | undefined;
  const presence: FakeSocket[] = [];
  const station = new Station({
    id: { name: STATION_ID },
    setWebSocketAutoResponse() {},
    getWebSockets: () => presence,
    getWebSocketAutoResponseTimestamp: () => new Date(),
    storage: {
      kv: { get: (k: string) => objects.get(k), put: (k: string, v: unknown) => objects.set(k, v), delete: (k: string) => objects.delete(k) },
      getAlarm: async () => null,
      setAlarm: async (at: number) => { alarms.push(at); },
    },
  }, {
    DIRECTORY: { getByName: () => ({
      stationSaid: async () => [],
      stationScheduleEpoch: async () => 0,
    }) },
  });
  station.pushMissedSchedule = async (id, gen) => {
    assert.deepEqual([id, gen], [STATION_ID, 1]);
    if (failPush) throw new Error("temporary directory failure");
    await replaceDuringPush?.();
    pushes++;
    return "sent";
  };
  const ws = new FakeSocket({ station: STATION_ID, caps: "schedule-due", at: Date.now(), gen: 1, openedGen: 1 });
  const send = (frame: object) => station.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(frame));
  const say = (next_due_at: number | null) => send({ type: "schedule_due", next_due_at });
  const future = Date.now() + 600_000;
  const past = Date.now() - 600_000;

  await send({ type: "schedule_due" });
  await send({ type: "schedule_due", next_due_at: "sensitive task name" });
  assert.equal(objects.size, 0);
  assert.equal(alarms.length, 0);
  await say(future);
  assert.equal(alarms.at(-1), future + 120_000);
  await station.alarm();
  assert.equal(pushes, 0);
  await say(past);
  await station.alarm();
  await station.alarm();
  await say(past);
  await station.alarm();
  assert.equal(pushes, 1);
  await say(future);
  await station.alarm();
  assert.equal(pushes, 1);
  await say(past + 1);
  await station.alarm();
  assert.equal(pushes, 2);
  const retryDue = past + 2;
  await say(retryDue);
  presence.push(ws);
  const count = alarms.length;
  failPush = true;
  await assert.rejects(station.alarm(), /temporary directory failure/);
  assert.equal((objects.get("scheduleDue") as { alerted: boolean }).alerted, false);
  assert.equal(alarms.length, count + 1);
  assert.ok(alarms.at(-1)! > Date.now(), "retry or heartbeat is armed after a failed push");
  failPush = false;
  await station.alarm();
  await station.alarm();
  assert.equal(pushes, 3);
  await say(past + 3);
  replaceDuringPush = () => say(future);
  await station.alarm();
  assert.equal((objects.get("scheduleDue") as { next_due_at: number; alerted: boolean }).next_due_at, future);
  assert.equal((objects.get("scheduleDue") as { alerted: boolean }).alerted, false);
  replaceDuringPush = undefined;
  await station.stationScheduleDue(null, 1);
  assert.equal(objects.size, 0);
  await say(future);
  await say(null);
  await station.alarm();
  assert.equal(objects.size, 0);
  assert.equal(pushes, 4);
});


test("Station.ask round-trips, enforces caps/offline/concurrency/size/timeout, and ignores stale sockets", async () => {
  // Offline
  const offline = await makeStationObject([]);
  assert.deepEqual(await offline.request(STATION_ID, { method: "list" }), {
    ok: false,
    status: 503,
    error: "station_offline",
  });

  // Old station without the cap asked for
  const oldWs = new FakeSocket({ station: STATION_ID, caps: "schedule-due", at: Date.now(), gen: 1 });
  const oldObj = await makeStationObject([oldWs]);
  assert.deepEqual(await oldObj.request(STATION_ID, { method: "list" }), {
    ok: false,
    status: 501,
    error: "station_upgrade_required",
  });

  // A station with the cap: round-trip
  const ws = new FakeSocket({ station: STATION_ID, caps: "schedule-due,test-ask", at: Date.now(), gen: 2 });
  const otherWs = new FakeSocket({ station: STATION_ID, caps: "schedule-due,test-ask", at: Date.now(), gen: 1 });
  const obj = await makeStationObject([ws]);

  // Payload too large
  assert.deepEqual(
    await obj.request(STATION_ID, { method: "create", params: { pad: "x".repeat(70_000) } }),
    { ok: false, status: 413, error: "payload_too_large" },
  );

  // Round-trip: the frame as given, its type first and a fresh id
  const pending = obj.request(STATION_ID, { method: "list", params: { lang: "zh" } });
  assert.equal(ws.sent.length, 1);
  const sent = JSON.parse(ws.sent[0]!);
  assert.deepEqual(Object.keys(sent), ["type", "id", "method", "params"]);
  assert.deepEqual([sent.type, sent.method, sent.params], ["test_ask", "list", { lang: "zh" }]);

  // Reply from a different socket must be ignored
  await obj.webSocketMessage(
    otherWs as unknown as WebSocket,
    JSON.stringify({ type: "test_reply", id: sent.id, status: 200, body: { forged: true } }),
  );
  // A reply to nothing asked is dropped too
  await obj.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "test_reply", id: "nothing", status: 200, body: {} }));
  // Real socket replies
  await obj.webSocketMessage(
    ws as unknown as WebSocket,
    JSON.stringify({ type: "test_reply", id: sent.id, status: 200, body: { profiles: [{ id: "p1" }] } }),
  );
  assert.deepEqual(await pending, { ok: true, status: 200, data: { profiles: [{ id: "p1" }] } });

  // An error reply carries its error and detail
  const failing = obj.request(STATION_ID, { method: "check" });
  const failingSent = JSON.parse(ws.sent[1]!);
  await obj.webSocketMessage(
    ws as unknown as WebSocket,
    JSON.stringify({ type: "test_reply", id: failingSent.id, status: 409, body: { error: "busy_profile", detail: "in use" } }),
  );
  assert.deepEqual(await failing, { ok: false, status: 409, error: "busy_profile", detail: "in use" });

  // Oversized reply rejected with 502
  const bigPending = obj.request(STATION_ID, { method: "list" });
  const bigSent = JSON.parse(ws.sent[2]!);
  await obj.webSocketMessage(
    ws as unknown as WebSocket,
    JSON.stringify({ type: "test_reply", id: bigSent.id, status: 200, body: { blob: "x".repeat(1_050_000) } }),
  );
  assert.deepEqual(await bigPending, { ok: false, status: 502, error: "reply_too_large" });

  // Concurrency cap (16)
  const batch = Array.from({ length: 16 }, () => obj.request(STATION_ID, { method: "list" }, 5_000));
  assert.deepEqual(await obj.request(STATION_ID, { method: "list" }), {
    ok: false,
    status: 429,
    error: "station_busy",
  });

  // Disconnect fails all pending requests
  await obj.webSocketClose(ws as unknown as WebSocket, 1000);
  const results = await Promise.all(batch);
  for (const r of results) assert.deepEqual(r, { ok: false, status: 503, error: "station_disconnected" });
});

test("Station.ask returns 503 station_offline when the send fails, and liveOnly deliver handles open, failed, and opening sockets", async () => {
  // Open socket: liveOnly delivers and reports live: true.
  const openWs = new FakeSocket({ station: STATION_ID, caps: "org-rpc", at: Date.now(), gen: 1 });
  const openObj = await makeStationObject([openWs]);
  const liveFrame = JSON.stringify({ type: "alert", id: "live-1" });
  assert.deepEqual(await openObj.deliver(STATION_ID, { frames: [liveFrame], liveOnly: true }), { live: true });
  assert.deepEqual(openWs.sent, [liveFrame]);

  // Send failure: ask returns station_offline (not station_disconnected); liveOnly returns live: false; default keeps live: true.
  const throwingWs = new FakeSocket({ station: STATION_ID, caps: "test-ask", at: Date.now(), gen: 1 });
  throwingWs.send = () => {
    throw new Error("socket send failed");
  };
  const throwingObj = await makeStationObject([throwingWs]);
  assert.deepEqual(
    await throwingObj.request(STATION_ID, { method: "accounts.list", params: { lang: "en" } }, 1_000),
    { ok: false, status: 503, error: "station_offline" },
  );
  assert.deepEqual(await throwingObj.deliver(STATION_ID, { frames: [liveFrame], liveOnly: true }), { live: false });
  assert.deepEqual(await throwingObj.deliver(STATION_ID, { frames: [liveFrame] }), { live: true });

  // Handshake in flight (#opening > 0, no open socket yet): liveOnly neither queues nor claims live; non-liveOnly still does.
  const { Station } = await loadStationBundle();
  const sockets: FakeSocket[] = [];
  const kv = new Map<string, unknown>();
  let enterOpening!: () => void;
  const openingEntered = new Promise<void>((resolve) => {
    enterOpening = resolve;
  });
  let finishOpening!: (val: { frame: string | null; gen: number }) => void;
  const openingGate = new Promise<{ frame: string | null; gen: number }>((resolve) => {
    finishOpening = resolve;
  });
  const serverWs = new FakeSocket();
  const clientWs = new FakeSocket();
  const obj = new Station(
    {
      setWebSocketAutoResponse() {},
      getWebSockets: () => sockets,
      acceptWebSocket: (ws: FakeSocket) => {
        sockets.push(ws);
      },
      storage: {
        kv: {
          get: (k: string) => kv.get(k),
          put: (k: string, v: unknown) => kv.set(k, v),
          delete: (k: string) => kv.delete(k),
        },
        getAlarm: async () => null,
        setAlarm: async () => {},
      },
    },
    {
      DIRECTORY: {
        getByName: () => ({
          stationLeft: async () => {},
          stationState: async () => JSON.stringify({ type: "state", workspaces: [] }),
        }),
      },
    },
  );
  obj.connected = async () => {
    enterOpening();
    return openingGate;
  };
  obj.relayToken = async () => JSON.stringify({ type: "relay_token" });
  obj.signMembership = async () => null;

  const g = globalThis as Record<string, unknown>;
  const prevPair = g.WebSocketPair;
  const prevResponse = g.Response;
  const RealResponse = globalThis.Response;
  g.WebSocketPair = class {
    0 = clientWs;
    1 = serverWs;
  };
  g.Response = class extends RealResponse {
    override readonly webSocket: WebSocket | null = null;
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket }) {
      if (init?.status === 101) {
        super(null, { status: 200, headers: init.headers });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket ?? null;
      } else {
        super(body, init);
      }
    }
    static override json = RealResponse.json;
  };
  try {
    const openingFetch = obj.fetch(
      new Request("https://station/connect", {
        headers: { "x-stillfail-station": STATION_ID, "x-stillfail-version": "v1", "x-stillfail-caps": "org-rpc" },
      }),
    );
    await openingEntered;
    const droppedLiveOnly = JSON.stringify({ type: "alert", id: "live-during-open" });
    const queuedDefault = JSON.stringify({ type: "alert", id: "queued-during-open" });
    assert.deepEqual(await obj.deliver(STATION_ID, { frames: [droppedLiveOnly], liveOnly: true }), { live: false });
    assert.deepEqual(await obj.deliver(STATION_ID, { liveOnly: true }), { live: false });
    assert.deepEqual(await obj.deliver(STATION_ID, { frames: [queuedDefault] }), { live: true });

    finishOpening({ frame: JSON.stringify({ type: "state", workspaces: [] }), gen: 1 });
    assert.equal((await openingFetch).status, 101);
    assert.ok(serverWs.sent.includes(queuedDefault), "default delivery during handshake is replayed");
    assert.ok(!serverWs.sent.includes(droppedLiveOnly), "liveOnly delivery during handshake is not queued");
  } finally {
    if (prevPair === undefined) delete g.WebSocketPair;
    else g.WebSocketPair = prevPair;
    g.Response = prevResponse;
  }
});

test("Station.ask times out with 504 outcome_unknown", async () => {
  const ws = new FakeSocket({ station: STATION_ID, caps: "test-ask", at: Date.now(), gen: 1 });
  const obj = await makeStationObject([ws]);
  const res = await obj.request(STATION_ID, { method: "check", params: { profile: "p1" } }, 1_000);
  assert.deepEqual(res, { ok: false, status: 504, error: "outcome_unknown" });
});

test("Station.ask sends its own id even when the frame carries one, and matches the reply by it", async () => {
  const ws = new FakeSocket({ station: STATION_ID, caps: "test-ask", at: Date.now(), gen: 1 });
  const obj = await makeStationObject([ws]);
  const pending = obj.request(STATION_ID, { id: "caller-id", method: "list" });
  const sent = JSON.parse(ws.sent[0]!);
  assert.deepEqual(Object.keys(sent), ["type", "id", "method"]);
  assert.notEqual(sent.id, "caller-id");
  // A reply to the caller's id answers nothing; the one to the request's own does.
  await obj.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "test_reply", id: "caller-id", status: 200, body: { wrong: true } }));
  await obj.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "test_reply", id: sent.id, status: 200, body: { ok: 1 } }));
  assert.deepEqual(await pending, { ok: true, status: 200, data: { ok: 1 } });
});

test("Station takes a frame as a reply only by a type its replies name, and has no request of its own", async () => {
  const { BaseStation, Station } = await loadStationBundle();
  assert.equal("rpc" in BaseStation.prototype, false);
  assert.equal("rpc" in Station.prototype, false);
  const orgReply = JSON.stringify({ type: "org_rpc_reply", id: "r1", status: 200, body: { accounts: [] } });

  // The public Station names no reply type: such a frame is the station's own words, told to the Directory as they are.
  const baseSaid: Said = [];
  const baseWs = new FakeSocket({ station: STATION_ID, caps: "org-rpc", at: Date.now(), gen: 1 });
  const base = new BaseStation(stationCtx([baseWs]), stationEnv(baseSaid));
  await base.webSocketMessage(baseWs as unknown as WebSocket, orgReply);
  assert.deepEqual(baseSaid, [{ station: STATION_ID, message: orgReply }]);

  // A subclass takes only its own reply type as replies; another type with a pending request's id is still words.
  const said: Said = [];
  const ws = new FakeSocket({ station: STATION_ID, caps: "test-ask", at: Date.now(), gen: 1 });
  const obj = await makeStationObject([ws], said);
  const pending = obj.request(STATION_ID, { method: "list" });
  const sent = JSON.parse(ws.sent[0]!);
  const stray = JSON.stringify({ type: "org_rpc_reply", id: sent.id, status: 200, body: { wrong: true } });
  await obj.webSocketMessage(ws as unknown as WebSocket, stray);
  assert.deepEqual(said, [{ station: STATION_ID, message: stray }]);
  await obj.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "test_reply", id: sent.id, status: 200, body: { ok: 1 } }));
  assert.deepEqual(await pending, { ok: true, status: 200, data: { ok: 1 } });
  assert.equal(said.length, 1);
});

test("pool ownership fences late reports and the same deadline starts fresh for the new owner", async () => {
  const { Station } = await loadStationBundle();
  const values = new Map<string, unknown>();
  let cleared = 0;
  let attached = true;
  let targets = false;
  const station = new Station({
    id: { name: STATION_ID },
    setWebSocketAutoResponse() {},
    getWebSockets: () => [],
    storage: {
      kv: { get: (k: string) => values.get(k), put: (k: string, v: unknown) => values.set(k, v), delete: (k: string) => values.delete(k) },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
  }, {
    DIRECTORY: { getByName: () => ({
      stationScheduleEpoch: (_: string, gen: number) => attached && gen > cleared ? cleared : null,
      pushTargets: (_: string, _emails: string[], _workspace: unknown, _managers: boolean, gen: number) =>
        attached && gen > cleared && targets ? { workspace: "ws_new", managers: [] } : null,
    }) },
  });
  const due = Date.now() - 600_000;
  const old = new FakeSocket({ station: STATION_ID, caps: "schedule-due", at: Date.now(), gen: 1, openedGen: 1 });
  const report = (ws: FakeSocket, next_due_at: number) => station.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "schedule_due", next_due_at }));
  await report(old, due);
  cleared = 2;
  attached = false;
  await report(old, due + 1);
  attached = true;
  targets = true;
  await report(old, due + 2);
  assert.equal((values.get("scheduleDue") as { next_due_at: number }).next_due_at, due);
  await station.alarm();
  assert.equal(values.has("scheduleDue"), false, "the old alarm is stale before detach delivery reaches the station");

  await station.stationScheduleDue(due, 3);
  await station.alarm();
  assert.equal((values.get("scheduleDue") as { alerted: boolean }).alerted, false, "an empty target list never marks an alert sent");
  let sent = 0;
  station.pushMissedSchedule = async () => { sent++; return "sent"; };
  await station.alarm();
  assert.equal((values.get("scheduleDue") as { alerted: boolean }).alerted, true);
  cleared = 4;
  await station.stationScheduleDue(due, 5);
  await station.deliver(STATION_ID, { clearScheduleDueThrough: 4 });
  assert.deepEqual(values.get("scheduleDue"), { next_due_at: due, alerted: false, dueGen: 5, epoch: 4 });
  await station.alarm();
  assert.equal(sent, 2, "the new owner can receive the same deadline");
});
