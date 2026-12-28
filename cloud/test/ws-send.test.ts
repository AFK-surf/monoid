// Guarded WebSocket sends across Station, membership, and DirectorySockets:
// dropped, closed, or throwing sockets must never receive frames, reject handlers,
// stamp delivery metadata (member / relayAt) as sent, or return 101 after a failed initial handshake.
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectorySockets } from "../src/directory/sockets.ts";
import type { Env } from "../src/env.ts";
import { RELAY_TOKEN_TTL_SEC } from "../src/grants.ts";
import { giveMembership, membershipDue } from "../src/membership.ts";
import { MeshRelayEvents } from "../src/mesh-relay-events.ts";
import { isSocketOpen, sendIfOpen } from "../src/ws-send.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

async function makeGrantJwk(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return JSON.stringify({ ...jwk, kid: "grant-test" });
}

class FakeSocket {
  readyState: number = WebSocket.OPEN;
  sent: string[] = [];
  sendAttempts = 0;
  closed: Array<{ code?: number; reason?: string }> = [];
  attachment: Record<string, unknown>;
  serializeCalls = 0;
  onSend?: (frame: string, attemptIndex: number) => void;

  constructor(attachment: Record<string, unknown> = {}) {
    this.attachment = structuredClone(attachment);
  }

  deserializeAttachment(): Record<string, unknown> {
    return structuredClone(this.attachment);
  }

  serializeAttachment(next: unknown): void {
    this.serializeCalls++;
    this.attachment = structuredClone(next) as Record<string, unknown>;
  }

  send(frame: string): void {
    const attemptIndex = this.sendAttempts++;
    this.onSend?.(frame, attemptIndex);
    this.sent.push(frame);
  }

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = WebSocket.CLOSED;
  }

  asWebSocket(): WebSocket {
    return this as unknown as WebSocket;
  }
}

async function loadStationClass() {
  const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
  const cfStubPlugin: esbuild.Plugin = {
    name: "cf-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cf-stub" }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => ({
        loader: "js",
        contents:
          args.path === "cloudflare:workers"
            ? `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`
            : `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
      }));
    },
  };
  const built = await esbuild.build({
    stdin: { contents: `export { Station } from "./station.ts";`, resolveDir: cloudSrc, loader: "ts" },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [cfStubPlugin],
  });
  const url = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0]!.text, "utf8").toString("base64")}`;
  return ((await import(url)) as { Station: new (ctx: unknown, env: unknown) => any }).Station;
}

function withUpgradeGlobals(serverSocket: FakeSocket, run: () => Promise<void>): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevPair = g.WebSocketPair;
  const prevResponse = g.Response;
  const RealResponse = globalThis.Response;
  const clientSocket = new FakeSocket();
  g.WebSocketPair = class {
    0 = clientSocket.asWebSocket();
    1 = serverSocket.asWebSocket();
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
  return run().finally(() => {
    if (prevPair === undefined) delete g.WebSocketPair;
    else g.WebSocketPair = prevPair;
    g.Response = prevResponse;
  });
}

function makeStationHarness(Station: new (ctx: unknown, env: unknown) => any, sockets: FakeSocket[], env: Record<string, unknown>, answeredAt: number, storage?: unknown, stationId?: string) {
  const g = globalThis as Record<string, unknown>;
  if (!g.WebSocketRequestResponsePair) {
    g.WebSocketRequestResponsePair = class {
      constructor(public request: string, public response: string) {}
    };
  }
  const ctx = {
    id: { name: stationId },
    setWebSocketAutoResponse() {},
    getWebSockets: () => sockets.map((s) => s.asWebSocket()),
    getWebSocketAutoResponseTimestamp: () => new Date(answeredAt),
    acceptWebSocket(ws: WebSocket) {
      sockets.push(ws as unknown as FakeSocket);
    },
    storage: storage ?? {
      kv: { get: () => true, put() {}, delete() {} },
      getAlarm: async () => 1,
      setAlarm: async () => {},
    },
  };
  return new Station(ctx, env);
}

test("isSocketOpen and sendIfOpen guard closed, dropped, and throwing sockets", () => {
  const open = new FakeSocket({ station: "a".repeat(64) });
  assert.equal(isSocketOpen(open.asWebSocket()), true);
  assert.equal(sendIfOpen(open.asWebSocket(), "hi"), true);
  assert.equal(open.sendAttempts, 1);
  assert.deepEqual(open.sent, ["hi"]);

  const noAttachment = { readyState: WebSocket.OPEN, deserializeAttachment: () => null, send: (f: string) => open.sent.push(f) } as unknown as WebSocket;
  assert.equal(isSocketOpen(noAttachment), true);
  assert.equal(sendIfOpen(noAttachment, "null-att"), true);

  const dropped = new FakeSocket({ station: "a".repeat(64), dropped: true });
  assert.equal(isSocketOpen(dropped.asWebSocket()), false);
  assert.equal(sendIfOpen(dropped.asWebSocket(), "skip"), false);
  assert.equal(dropped.sendAttempts, 0);
  assert.deepEqual(dropped.sent, []);

  const closed = new FakeSocket({ station: "a".repeat(64) });
  closed.readyState = WebSocket.CLOSING;
  assert.equal(isSocketOpen(closed.asWebSocket()), false);
  assert.equal(sendIfOpen(closed.asWebSocket(), "skip"), false);
  assert.equal(closed.sendAttempts, 0);

  const throwing = new FakeSocket({ station: "a".repeat(64) });
  throwing.onSend = () => {
    throw new Error("WebSocket is not open");
  };
  assert.equal(sendIfOpen(throwing.asWebSocket(), "boom"), false);
  assert.equal(throwing.sendAttempts, 1);
  assert.deepEqual(throwing.sent, []);
});

test("Station.fetch closes and returns 503 without recording relayAt or sending membership on initial send failure", async () => {
  const Station = await loadStationClass();
  const station = "1".repeat(64);
  const jwk = await makeGrantJwk();
  const stateFrame = JSON.stringify({ type: "state", workspace: "w1", origin: "https://cloud.example.test", workspaces: [] });
  const req = () =>
    new Request("https://station/connect", {
      headers: { "x-stillfail-station": station, "x-stillfail-version": "1.0.0" },
    });

  // Case 1: initial state frame send throws while socket is still open -> drops socket (1011), notifies stationLeft, returns 503.
  const left1: Array<[string, number]> = [];
  const dir1 = {
    stationConnected: async () => ({ frame: stateFrame, gen: 7 }),
    stationLeft: async (st: string, gen: number) => {
      left1.push([st, gen]);
    },
  };
  const sockets1: FakeSocket[] = [];
  const obj1 = makeStationHarness(
    Station,
    sockets1,
    {
      PUBLIC_ORIGIN: "https://cloud.example.test",
      RELAY_URL: "https://relay.example.test",
      GRANT_SIGNING_JWK: jwk,
      DIRECTORY: { getByName: () => dir1 },
    },
    1,
  );
  let memberSigns1 = 0;
  obj1.signMembership = async () => {
    memberSigns1++;
    return JSON.stringify({ type: "membership", ws: ["w1"] });
  };
  const failState = new FakeSocket();
  failState.onSend = () => {
    throw new Error("initial state send failed");
  };
  await withUpgradeGlobals(failState, async () => {
    const res = await obj1.fetch(req());
    assert.equal(res.status, 503, "failed initial state send must not return 101");
  });
  assert.equal(failState.sendAttempts, 1, "attempted only initial state frame");
  assert.deepEqual(failState.sent, []);
  assert.equal(failState.attachment.relayAt, undefined, "must not record relayAt");
  assert.equal(failState.attachment.dropped, true, "must mark failed socket dropped");
  assert.equal(failState.readyState, WebSocket.CLOSED, "must close failed socket so station reconnects");
  assert.equal(failState.closed[0]?.code, 1011);
  assert.equal(memberSigns1, 0, "must not sign or send membership after failed initial state");
  assert.deepEqual(left1, [[station, 7]], "must clear Directory live entry for failed connect");

  // Case 2: initial state succeeds, initial relay_token send throws while socket is still open -> drops socket, no relayAt, no membership, 503.
  const left2: Array<[string, number]> = [];
  const dir2 = {
    stationConnected: async () => ({ frame: stateFrame, gen: 8 }),
    stationLeft: async (st: string, gen: number) => {
      left2.push([st, gen]);
    },
  };
  const sockets2: FakeSocket[] = [];
  const obj2 = makeStationHarness(
    Station,
    sockets2,
    {
      PUBLIC_ORIGIN: "https://cloud.example.test",
      RELAY_URL: "https://relay.example.test",
      GRANT_SIGNING_JWK: jwk,
      DIRECTORY: { getByName: () => dir2 },
    },
    1,
  );
  let memberSigns2 = 0;
  obj2.signMembership = async () => {
    memberSigns2++;
    return JSON.stringify({ type: "membership", ws: ["w1"] });
  };
  const failRelay = new FakeSocket();
  failRelay.onSend = (_frame, attemptIndex) => {
    if (attemptIndex === 1) throw new Error("initial relay_token send failed");
  };
  await withUpgradeGlobals(failRelay, async () => {
    const res = await obj2.fetch(req());
    assert.equal(res.status, 503, "failed initial relay_token send must not return 101");
  });
  assert.equal(failRelay.sendAttempts, 2, "attempted state then relay_token");
  assert.deepEqual(failRelay.sent.map((f) => JSON.parse(f).type), ["state"]);
  assert.equal(failRelay.attachment.relayAt, undefined, "must not record relayAt when relay_token send failed");
  assert.equal(failRelay.attachment.dropped, true);
  assert.equal(failRelay.readyState, WebSocket.CLOSED);
  assert.equal(failRelay.closed[0]?.code, 1011);
  assert.equal(memberSigns2, 0, "must not sign or send membership after failed relay_token");
  assert.deepEqual(left2, [[station, 8]]);

  // Case 3: socket replaced/dropped across await #member exits quietly with 503 and does not call stationLeft.
  const left3: Array<[string, number]> = [];
  const dir3 = {
    stationConnected: async () => ({ frame: stateFrame, gen: 9 }),
    stationLeft: async (st: string, gen: number) => {
      left3.push([st, gen]);
    },
  };
  const replacement = new FakeSocket({ station, caps: "", at: 2, gen: 10 });
  const sockets3: FakeSocket[] = [];
  const obj3 = makeStationHarness(
    Station,
    sockets3,
    {
      PUBLIC_ORIGIN: "https://cloud.example.test",
      RELAY_URL: "https://relay.example.test",
      GRANT_SIGNING_JWK: jwk,
      DIRECTORY: { getByName: () => dir3 },
    },
    1,
  );
  const replaced = new FakeSocket();
  obj3.signMembership = async () => {
    replaced.attachment = { ...replaced.attachment, dropped: true };
    sockets3.push(replacement);
    return JSON.stringify({ type: "membership", ws: ["w1"] });
  };
  await withUpgradeGlobals(replaced, async () => {
    const res = await obj3.fetch(req());
    assert.equal(res.status, 503, "socket replaced during initial membership must not return 101");
  });
  assert.equal(replaced.sendAttempts, 2, "state and relay_token sent before replacement; membership skipped");
  assert.deepEqual(replaced.sent.map((f) => JSON.parse(f).type), ["state", "relay_token"]);
  assert.deepEqual(replaced.closed, [], "already-dropped socket must exit quietly without double-closing");
  assert.deepEqual(left3, [], "replacement socket still live so stationLeft must not be called");

  // Case 4: healthy reconnect delivers state, relay_token, and membership, stamps relayAt, and returns 101.
  const healthy = new FakeSocket();
  obj2.signMembership = async () => JSON.stringify({ type: "membership", ws: ["w1"] });
  await withUpgradeGlobals(healthy, async () => {
    const res = await obj2.fetch(req());
    assert.equal(res.status, 101);
  });
  assert.equal(healthy.sendAttempts, 3);
  assert.deepEqual(healthy.sent.map((f) => JSON.parse(f).type), ["state", "relay_token", "membership"]);
  assert.equal(typeof healthy.attachment.relayAt, "number");
});

test("Station.webSocketMessage ignores throwing or dropped sockets after awaiting stationSaid", async () => {
  const Station = await loadStationClass();
  const station = "a".repeat(64);

  // Case 1: ws.send throws while closing after stationSaid resolves; handler must not reject or send further frames.
  const closing = new FakeSocket({ station, caps: "", at: 1, gen: 1 });
  closing.onSend = () => {
    throw new Error("WebSocket is not open");
  };
  const dir1 = {
    stationSaid: async () => [JSON.stringify({ type: "lock", entries: [] }), JSON.stringify({ type: "lock", entries: [1] })],
  };
  const obj1 = makeStationHarness(Station, [closing], { DIRECTORY: { getByName: () => dir1 } }, 1);
  await assert.doesNotReject(() => obj1.webSocketMessage(closing.asWebSocket(), JSON.stringify({ type: "lock.get", after: -1 })));
  assert.equal(closing.sendAttempts, 1, "stops after first failed send");
  assert.deepEqual(closing.sent, []);

  // Case 2: socket is marked dropped while stationSaid is in flight; no frames may be sent on it.
  const dropped = new FakeSocket({ station, caps: "", at: 1, gen: 1 });
  const dir2 = {
    stationSaid: async () => {
      dropped.attachment = { ...dropped.attachment, dropped: true };
      return [JSON.stringify({ type: "lock", entries: [] })];
    },
  };
  const obj2 = makeStationHarness(Station, [dropped], { DIRECTORY: { getByName: () => dir2 } }, 1);
  await obj2.webSocketMessage(dropped.asWebSocket(), JSON.stringify({ type: "lock.get", after: -1 }));
  assert.equal(dropped.sendAttempts, 0);
  assert.deepEqual(dropped.sent, [], "dropped socket must not receive stationSaid replies");
});

test("Station.sweep retries relay token renewal on next heartbeat after send failure and skips dropped sockets", async () => {
  const Station = await loadStationClass();
  const station = "b".repeat(64);
  const jwk = await makeGrantJwk();
  const now = 10_000_000;
  const oldRelayAt = now - (RELAY_TOKEN_TTL_SEC * 1000) / 2 - 1000;

  // Case 1: ws.send throws during relay token renewal -> attempted once, relayAt unchanged, and next heartbeat succeeds.
  const throwing = new FakeSocket({
    station,
    caps: "",
    at: now,
    gen: 1,
    relayAt: oldRelayAt,
    member: { at: now, ws: ["w1"], aud: "https://cloud.example.test" },
  });
  throwing.onSend = () => {
    throw new Error("WebSocket is not open");
  };
  const obj1 = makeStationHarness(
    Station,
    [throwing],
    {
      PUBLIC_ORIGIN: "https://cloud.example.test",
      RELAY_URL: "https://relay.example.test",
      GRANT_SIGNING_JWK: jwk,
      DIRECTORY: { getByName: () => ({ stationState: async () => null }) },
    },
    now,
  );
  await obj1.sweep(now);
  assert.equal(throwing.sendAttempts, 1, "must attempt relay_token send before failing");
  assert.deepEqual(throwing.sent, []);
  assert.equal(throwing.attachment.relayAt, oldRelayAt, "failed relay token send must not advance relayAt");

  // Next heartbeat recovers: retries signing and sending relay_token, then advances relayAt.
  throwing.onSend = undefined;
  const nextNow = now + 30_000;
  await obj1.sweep(nextNow);
  assert.equal(throwing.sendAttempts, 2, "next heartbeat must retry relay_token send");
  assert.deepEqual(throwing.sent.map((f) => JSON.parse(f).type), ["relay_token"]);
  assert.equal(throwing.attachment.relayAt, nextNow, "successful retry advances relayAt");

  // Case 2: socket becomes dropped while relayTokenFrame is signing -> must not attempt send or clobber dropped.
  const droppedDuringSign = new FakeSocket({
    station,
    caps: "",
    at: now,
    gen: 1,
    relayAt: oldRelayAt,
    member: { at: now, ws: ["w1"], aud: "https://cloud.example.test" },
  });
  const envDrop: Record<string, unknown> = {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
    DIRECTORY: { getByName: () => ({ stationState: async () => null }) },
  };
  Object.defineProperty(envDrop, "GRANT_SIGNING_JWK", {
    get() {
      droppedDuringSign.attachment = { ...droppedDuringSign.attachment, dropped: true };
      return jwk;
    },
  });
  const obj2 = makeStationHarness(Station, [droppedDuringSign], envDrop, now);
  await obj2.sweep(now);
  assert.equal(droppedDuringSign.sendAttempts, 0, "dropped socket must not attempt send");
  assert.deepEqual(droppedDuringSign.sent, [], "dropped socket must not receive renewed relay token");
  assert.equal(droppedDuringSign.attachment.dropped, true, "dropped flag must be preserved");
  assert.equal(droppedDuringSign.attachment.relayAt, oldRelayAt, "dropped socket must not advance relayAt");
});

test("giveMembership and membershipDue skip dropped sockets, keep pending on throw, and deliver on retry", async () => {
  const env = { PUBLIC_ORIGIN: "https://cloud.example.test" } as unknown as Env;
  const station = "c".repeat(64);
  const stateFrame = JSON.stringify({ type: "state", workspace: "w1", origin: env.PUBLIC_ORIGIN, workspaces: [] });
  const sign = async () => JSON.stringify({ type: "membership", ws: ["w1"] });
  const now = 1_000_000_000_000;

  // Dropped socket is never due and never signed/sent.
  assert.equal(membershipDue({ station, dropped: true }, now), false);
  let signCalls = 0;
  const alreadyDropped = new FakeSocket({ station, dropped: true });
  await giveMembership(env, alreadyDropped.asWebSocket(), stateFrame, now, async () => {
    signCalls++;
    return await sign();
  });
  assert.equal(signCalls, 0);
  assert.equal(alreadyDropped.sendAttempts, 0);
  assert.deepEqual(alreadyDropped.sent, []);
  assert.equal(alreadyDropped.serializeCalls, 0);

  // Socket dropped while signing is in flight: must not attempt send or stamp member.
  const droppedInFlight = new FakeSocket({ station });
  await giveMembership(env, droppedInFlight.asWebSocket(), stateFrame, now, async () => {
    droppedInFlight.attachment = { ...droppedInFlight.attachment, dropped: true };
    return await sign();
  });
  assert.equal(droppedInFlight.sendAttempts, 0);
  assert.deepEqual(droppedInFlight.sent, []);
  assert.equal(droppedInFlight.attachment.member, undefined, "dropped socket must not stamp member");

  // ws.send throws while closing: attempted once, member stays unstamped/due, and retry delivers it.
  const throwing = new FakeSocket({ station });
  throwing.onSend = () => {
    throw new Error("WebSocket is not open");
  };
  await giveMembership(env, throwing.asWebSocket(), stateFrame, now, sign);
  assert.equal(throwing.sendAttempts, 1, "must attempt membership send");
  assert.deepEqual(throwing.sent, []);
  assert.equal(throwing.attachment.member, undefined, "throwing send must not stamp member as given");
  assert.equal(membershipDue(throwing.attachment as Parameters<typeof membershipDue>[0], now), true);

  throwing.onSend = undefined;
  await giveMembership(env, throwing.asWebSocket(), stateFrame, now + 1_000, sign);
  assert.equal(throwing.sendAttempts, 2, "retry must attempt and deliver membership");
  assert.deepEqual(throwing.sent.map((f) => JSON.parse(f).type), ["membership"]);
  assert.equal((throwing.attachment as { member?: { at: number } }).member?.at, now + 1_000);
  assert.equal(membershipDue(throwing.attachment as Parameters<typeof membershipDue>[0], now + 1_000), false);
});

test("DirectorySockets.tellAll skips dropped station sockets while delivering to live sockets", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = { PUBLIC_ORIGIN: "https://cloud.example.test", RELAY_URL: "https://relay.example.test" } as unknown as Env;
    const stDropped = new FakeSocket({ station: "d".repeat(64), caps: "", at: 1, dropped: true });
    const stLive = new FakeSocket({ station: "e".repeat(64), caps: "", at: 1 });
    const accLive = new FakeSocket({ sub: "u1", sid: "s1" });
    const socketsList = [stDropped.asWebSocket(), stLive.asWebSocket(), accLive.asWebSocket()];
    const sql = {
      exec(query: string, ...args: SQLInputValue[]) {
        if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) return { toArray: () => sqlite.prepare(query).all(...args) };
        if (args.length === 0) sqlite.exec(query);
        else sqlite.prepare(query).run(...args);
        return { toArray: () => [] };
      },
    };
    const ctx = {
      storage: { sql, transactionSync: <T>(f: () => T) => f() },
      getWebSockets: () => socketsList,
    } as unknown as DurableObjectState;
    const db = new DirectoryDb(ctx, env);
    initSchema(db, migrations);
    const host = { meshRelays: () => [] } as unknown as DirectoryHost;
    const dirSockets = new DirectorySockets(db, host, new MeshRelayEvents());

    dirSockets.tellAll({ type: "release" }, { type: "release" }, { ephemeral: true });

    assert.equal(stDropped.sendAttempts, 0);
    assert.deepEqual(stDropped.sent, [], "dropped station socket must not receive tellAll frame");
    assert.equal(stLive.sent.length, 1);
    assert.equal(accLive.sent.length, 1);
  } finally {
    sqlite.close();
  }
});

test("DirectorySockets.fetch fails closed with 503 on initial send failure and exits quietly if dropped across await", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const jwk = await makeGrantJwk();
    const st = "f".repeat(64);
    const sql = {
      exec(query: string, ...args: SQLInputValue[]) {
        if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) return { toArray: () => sqlite.prepare(query).all(...args) };
        if (args.length === 0) sqlite.exec(query);
        else sqlite.prepare(query).run(...args);
        return { toArray: () => [] };
      },
    };
    const seed = () => {
      sqlite.exec(`
        INSERT OR IGNORE INTO users (sub, email, name, created_at) VALUES ('u1', 'u1@example.test', 'U1', 1);
        INSERT OR IGNORE INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Home', 'u1', 1);
        INSERT OR IGNORE INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1);
        INSERT OR IGNORE INTO stations (id, last_seen, version) VALUES ('${st}', 1, '1.0.0');
        INSERT OR IGNORE INTO station_members (workspace, station, name, enrolled_by, enrolled_at) VALUES ('w1', '${st}', 'alpha', 'u1', 1);
      `);
    };

    const makeDir = (env: Env) => {
      const byTag = new Map<string, WebSocket[]>();
      const ctx = {
        storage: {
          sql,
          transactionSync: <T>(f: () => T) => f(),
          getAlarm: async () => 1,
          setAlarm: async () => {},
        },
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          for (const tag of tags) {
            const list = byTag.get(tag) ?? [];
            list.push(ws);
            byTag.set(tag, list);
          }
        },
        getWebSockets: (tag?: string) => (tag ? byTag.get(tag) ?? [] : [...byTag.values()].flat()),
      } as unknown as DurableObjectState;
      const db = new DirectoryDb(ctx, env);
      initSchema(db, migrations);
      seed();
      const host = {
        isStation: () => true,
        meshRelays: () => [],
        stationHubFor: () => null,
        lockAllowsStation: () => true,
        stationGardenFor: () => null,
        lockHead: () => null,
        locked: () => false,
      } as unknown as DirectoryHost;
      return new DirectorySockets(db, host, new MeshRelayEvents());
    };

    const req = () =>
      new Request("https://directory.internal/stations/connect", {
        headers: { "x-stillfail-station": st, "x-stillfail-version": "1.0.0" },
      });

    // Case 1: initial state frame send throws while open -> closes socket (1011), skips relay_token/membership, returns 503.
    const throwingInitial = new FakeSocket();
    throwingInitial.onSend = () => {
      throw new Error("WebSocket is not open");
    };
    const env1 = {
      PUBLIC_ORIGIN: "https://cloud.example.test",
      RELAY_URL: "https://relay.example.test",
      GRANT_SIGNING_JWK: jwk,
      DIRECTORY_SOCKETS: "primary",
    } as unknown as Env;
    const ds1 = makeDir(env1);
    await withUpgradeGlobals(throwingInitial, async () => {
      const res = await ds1.fetch(req());
      assert.equal(res.status, 503, "failed initial state send must not return 101");
    });
    assert.equal(throwingInitial.sendAttempts, 1, "attempted only initial state frame");
    assert.deepEqual(throwingInitial.sent, []);
    assert.equal(throwingInitial.attachment.dropped, true);
    assert.equal(throwingInitial.readyState, WebSocket.CLOSED);
    assert.equal(throwingInitial.closed[0]?.code, 1011);

    // Case 2: initial state succeeds, initial relay_token send throws while open -> closes socket (1011), skips membership, returns 503.
    const throwingRelay = new FakeSocket();
    throwingRelay.onSend = (_frame, attemptIndex) => {
      if (attemptIndex === 1) throw new Error("relay_token send failed");
    };
    const ds2 = makeDir(env1);
    await withUpgradeGlobals(throwingRelay, async () => {
      const res = await ds2.fetch(req());
      assert.equal(res.status, 503, "failed initial relay_token send must not return 101");
    });
    assert.equal(throwingRelay.sendAttempts, 2, "attempted state then relay_token, never membership");
    assert.deepEqual(throwingRelay.sent.map((f) => JSON.parse(f).type), ["state"]);
    assert.equal(throwingRelay.attachment.dropped, true);
    assert.equal(throwingRelay.readyState, WebSocket.CLOSED);
    assert.equal(throwingRelay.closed[0]?.code, 1011);

    // Case 3: socket becomes dropped while relayTokenFrame is signing -> exits quietly (503, no double-close, no relay_token/membership).
    const droppedBeforeRelay = new FakeSocket();
    const env3: Record<string, unknown> = {
      PUBLIC_ORIGIN: "https://cloud.example.test",
      RELAY_URL: "https://relay.example.test",
      DIRECTORY_SOCKETS: "primary",
    };
    Object.defineProperty(env3, "GRANT_SIGNING_JWK", {
      get() {
        droppedBeforeRelay.attachment = { ...droppedBeforeRelay.attachment, dropped: true };
        return jwk;
      },
    });
    const ds3 = makeDir(env3 as unknown as Env);
    await withUpgradeGlobals(droppedBeforeRelay, async () => {
      const res = await ds3.fetch(req());
      assert.equal(res.status, 503, "dropped socket must not return 101");
    });
    assert.equal(droppedBeforeRelay.sendAttempts, 1, "only initial state frame attempted before drop");
    assert.deepEqual(
      droppedBeforeRelay.sent.map((f) => JSON.parse(f).type),
      ["state"],
      "only initial state frame sent before socket was dropped; relay_token and membership skipped",
    );
    assert.deepEqual(droppedBeforeRelay.closed, [], "already-dropped socket exits quietly without closing again");
  } finally {
    sqlite.close();
  }
});

test("Station reconnect advances a distant schedule alarm to the heartbeat", async (t) => {
  const Station = await loadStationClass();
  const station = "1".repeat(64);
  const jwk = await makeGrantJwk();
  const stateFrame = JSON.stringify({ type: "state", workspace: "w1", origin: "https://cloud.example.test", workspaces: [] });
  for (const mode of ["keep", "clear", "old station"]) {
    await t.test(mode, async (sub) => {
      const now = 1_800_000_000_000;
      sub.mock.method(Date, "now", () => now);
      const distantDue = now + 8 * 60 * 60 * 1000;
      const kv = new Map<string, unknown>();
      let alarm: number | null = null;
      const storage = {
        kv: { get: (key: string) => kv.get(key), put: (key: string, value: unknown) => kv.set(key, value), delete: (key: string) => kv.delete(key) },
        getAlarm: async () => alarm,
        setAlarm: async (at: number) => { alarm = at; },
      };
      const obj = makeStationHarness(Station, [], {
        PUBLIC_ORIGIN: "https://cloud.example.test",
        RELAY_URL: "https://relay.example.test",
        GRANT_SIGNING_JWK: jwk,
        DIRECTORY: { getByName: () => ({ stationConnected: async () => ({ frame: stateFrame, gen: 7 }) }) },
      }, now, storage);
      obj.signMembership = async () => JSON.stringify({ type: "membership", ws: ["w1"] });
      await obj.stationScheduleDue(distantDue, 6, 0);
      assert.equal(alarm, distantDue + 120_000, "offline alarm is far in the future");
      await withUpgradeGlobals(new FakeSocket(), async () => {
        const headers = { "x-stillfail-station": station, "x-stillfail-version": "1.0.0",
          ...(mode === "old station" ? {} : { "x-stillfail-caps": "schedule-due" }) };
        assert.equal((await obj.fetch(new Request("https://station/connect", { headers }))).status, 101);
      });
      assert.equal(alarm, now + 90_000, "all reconnects arm heartbeat");
      if (mode === "clear") {
        alarm = distantDue + 120_000;
        await obj.stationScheduleDue(null, 7, 0);
        assert.equal(alarm, now + 90_000, "clearing a deadline keeps heartbeat armed");
      }
      assert.equal(kv.has("scheduleDue"), mode === "keep");
    });
  }
});

test("an aborted handshake cannot advance the old socket's schedule generation", async () => {
  const Station = await loadStationClass();
  const station = "1".repeat(64);
  const frame = JSON.stringify({ type: "state", workspace: "w1", workspaces: [] });
  let gen = 1;
  const reports: number[] = [];
  const kv = new Map<string, unknown>();
  const obj = makeStationHarness(Station, [], {
    DIRECTORY: { getByName: () => ({
      stationConnected: async () => ({ frame, gen }),
      stationScheduleEpoch: async (_: string, reportedGen: number) => {
        reports.push(reportedGen);
        return reportedGen > 2 ? 2 : null;
      },
    }) },
  }, Date.now(), {
    kv: { get: (key: string) => kv.get(key), put: (key: string, value: unknown) => kv.set(key, value), delete: (key: string) => kv.delete(key) },
    getAlarm: async () => null,
    setAlarm: async () => {},
  }, station);
  obj.relayToken = async () => JSON.stringify({ type: "relay_token" });
  obj.signMembership = async () => null;
  const request = (version: string) => new Request("https://station/connect", { headers: {
    "x-stillfail-station": station, "x-stillfail-version": version, "x-stillfail-caps": "schedule-due",
  } });
  const old = new FakeSocket();
  await withUpgradeGlobals(old, async () => {
    assert.equal((await obj.fetch(request("1"))).status, 101);
  });

  gen = 3;
  obj.relayToken = async () => { throw new Error("relay token unavailable"); };
  await assert.rejects(obj.fetch(request("2")), /relay token unavailable/);
  assert.equal(old.attachment.gen, 3, "the existing live-row reconciliation still advances gen");
  assert.equal(old.attachment.openedGen, 1);
  await obj.webSocketMessage(old.asWebSocket(), JSON.stringify({ type: "schedule_due", next_due_at: Date.now() + 100_000 }));
  assert.deepEqual(reports, [1], "the late frame keeps the invalidated generation");
  assert.equal(kv.has("scheduleDue"), false);
  await obj.deliver(station, { clearScheduleDueThrough: 2 });
  assert.equal(old.readyState, WebSocket.CLOSED, "cleanup also uses the immutable generation");
});

test("an old-station handshake discards an in-flight schedule report", async () => {
  const Station = await loadStationClass();
  const station = "1".repeat(64);
  const frame = JSON.stringify({ type: "state", workspace: "w1", workspaces: [] });
  const values = new Map<string, unknown>();
  let gen = 1;
  let finish!: (value: number) => void;
  const check = new Promise<number>((resolve) => { finish = resolve; });
  let checking = false;
  const obj = makeStationHarness(Station, [], {
    DIRECTORY: { getByName: () => ({
      stationConnected: async () => ({ frame, gen }),
      stationScheduleEpoch: () => { checking = true; return check; },
    }) },
  }, Date.now(), {
    kv: { get: (key: string) => values.get(key), put: (key: string, value: unknown) => values.set(key, value), delete: (key: string) => values.delete(key) },
    getAlarm: async () => null,
    setAlarm: async () => {},
  }, station);
  obj.relayToken = async () => JSON.stringify({ type: "relay_token" });
  obj.signMembership = async () => null;
  const request = (caps: string) => new Request("https://station/connect", { headers: {
    "x-stillfail-station": station, "x-stillfail-version": `v${gen}`, "x-stillfail-caps": caps,
  } });
  const old = new FakeSocket();
  await withUpgradeGlobals(old, async () => {
    assert.equal((await obj.fetch(request("schedule-due"))).status, 101);
  });
  const report = obj.webSocketMessage(old.asWebSocket(), JSON.stringify({ type: "schedule_due", next_due_at: Date.now() + 100_000 }));
  assert.equal(checking, true);
  gen = 2;
  await withUpgradeGlobals(new FakeSocket(), async () => {
    assert.equal((await obj.fetch(request(""))).status, 101);
  });
  finish(0);
  await report;
  assert.equal(values.has("scheduleDue"), false);
});
