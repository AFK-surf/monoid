// Guarded WebSocket sends across Station, membership, and DirectorySockets:
// dropped, closed, or throwing sockets must never receive frames, reject handlers,
// or stamp delivery metadata (member / relayAt) as sent.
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
  attachment: Record<string, unknown>;
  serializeCalls = 0;
  onSend?: (frame: string, callIndex: number) => void;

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
    const idx = this.sent.length;
    this.onSend?.(frame, idx);
    this.sent.push(frame);
  }

  close(): void {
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

function makeStationHarness(Station: new (ctx: unknown, env: unknown) => any, sockets: FakeSocket[], env: Record<string, unknown>, answeredAt: number) {
  const g = globalThis as Record<string, unknown>;
  if (!g.WebSocketRequestResponsePair) {
    g.WebSocketRequestResponsePair = class {
      constructor(public request: string, public response: string) {}
    };
  }
  const ctx = {
    setWebSocketAutoResponse() {},
    getWebSockets: () => sockets.map((s) => s.asWebSocket()),
    getWebSocketAutoResponseTimestamp: () => new Date(answeredAt),
    acceptWebSocket(ws: WebSocket) {
      sockets.push(ws as unknown as FakeSocket);
    },
    storage: {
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
  assert.deepEqual(open.sent, ["hi"]);

  const noAttachment = { readyState: WebSocket.OPEN, deserializeAttachment: () => null, send: (f: string) => open.sent.push(f) } as unknown as WebSocket;
  assert.equal(isSocketOpen(noAttachment), true);
  assert.equal(sendIfOpen(noAttachment, "null-att"), true);

  const dropped = new FakeSocket({ station: "a".repeat(64), dropped: true });
  assert.equal(isSocketOpen(dropped.asWebSocket()), false);
  assert.equal(sendIfOpen(dropped.asWebSocket(), "skip"), false);
  assert.deepEqual(dropped.sent, []);

  const closed = new FakeSocket({ station: "a".repeat(64) });
  closed.readyState = WebSocket.CLOSING;
  assert.equal(isSocketOpen(closed.asWebSocket()), false);
  assert.equal(sendIfOpen(closed.asWebSocket(), "skip"), false);

  const throwing = new FakeSocket({ station: "a".repeat(64) });
  throwing.onSend = () => {
    throw new Error("WebSocket is not open");
  };
  assert.equal(sendIfOpen(throwing.asWebSocket(), "boom"), false);
  assert.deepEqual(throwing.sent, []);
});

test("Station.webSocketMessage ignores throwing or dropped sockets after awaiting stationSaid", async () => {
  const Station = await loadStationClass();
  const station = "a".repeat(64);

  // Case 1: ws.send throws while closing after stationSaid resolves; handler must not reject or send further frames.
  let sendAttempts = 0;
  const closing = new FakeSocket({ station, caps: "", at: 1, gen: 1 });
  closing.onSend = () => {
    sendAttempts++;
    throw new Error("WebSocket is not open");
  };
  const dir1 = {
    stationSaid: async () => [JSON.stringify({ type: "lock", entries: [] }), JSON.stringify({ type: "lock", entries: [1] })],
  };
  const obj1 = makeStationHarness(Station, [closing], { DIRECTORY: { getByName: () => dir1 } }, 1);
  await assert.doesNotReject(() => obj1.webSocketMessage(closing.asWebSocket(), JSON.stringify({ type: "lock.get", after: -1 })));
  assert.equal(sendAttempts, 1, "stops after first failed send");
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
  assert.deepEqual(dropped.sent, [], "dropped socket must not receive stationSaid replies");
});

test("Station.sweep does not send or stamp relayAt when socket drops or throws during relay token renewal", async () => {
  const Station = await loadStationClass();
  const station = "b".repeat(64);
  const jwk = await makeGrantJwk();
  const now = 10_000_000;
  const oldRelayAt = now - (RELAY_TOKEN_TTL_SEC * 1000) / 2 - 1000;

  // Case 1: ws.send throws while closing during relay token renewal -> relayAt must not advance.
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
  assert.deepEqual(throwing.sent, []);
  assert.equal(throwing.attachment.relayAt, oldRelayAt, "failed relay token send must not advance relayAt");

  // Case 2: socket becomes dropped while relayTokenFrame is signing -> must not send or clobber dropped.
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
  assert.deepEqual(droppedDuringSign.sent, [], "dropped socket must not receive renewed relay token");
  assert.equal(droppedDuringSign.attachment.dropped, true, "dropped flag must be preserved");
  assert.equal(droppedDuringSign.attachment.relayAt, oldRelayAt, "dropped socket must not advance relayAt");
});

test("giveMembership and membershipDue skip dropped sockets and never stamp member when ws.send throws", async () => {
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
  assert.deepEqual(alreadyDropped.sent, []);
  assert.equal(alreadyDropped.serializeCalls, 0);

  // Socket dropped while signing is in flight: must not send or stamp member.
  const droppedInFlight = new FakeSocket({ station });
  await giveMembership(env, droppedInFlight.asWebSocket(), stateFrame, now, async () => {
    droppedInFlight.attachment = { ...droppedInFlight.attachment, dropped: true };
    return await sign();
  });
  assert.deepEqual(droppedInFlight.sent, []);
  assert.equal(droppedInFlight.attachment.member, undefined, "dropped socket must not stamp member");

  // ws.send throws while closing: must not stamp member as delivered.
  const throwing = new FakeSocket({ station });
  throwing.onSend = () => {
    throw new Error("WebSocket is not open");
  };
  await giveMembership(env, throwing.asWebSocket(), stateFrame, now, sign);
  assert.deepEqual(throwing.sent, []);
  assert.equal(throwing.attachment.member, undefined, "throwing send must not stamp member as given");
  assert.equal(membershipDue(throwing.attachment as Parameters<typeof membershipDue>[0], now), true);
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

    assert.deepEqual(stDropped.sent, [], "dropped station socket must not receive tellAll frame");
    assert.equal(stLive.sent.length, 1);
    assert.equal(accLive.sent.length, 1);
  } finally {
    sqlite.close();
  }
});

test("DirectorySockets.fetch handles throwing or dropped station sockets during initial connect sends", async () => {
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

    // Case 1: initial state frame send throws -> must not reject fetch.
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
      assert.equal(res.status, 101);
    });
    assert.deepEqual(throwingInitial.sent, []);

    // Case 2: socket becomes dropped while relayTokenFrame is signing -> must not send relay token.
    const droppedBeforeRelay = new FakeSocket();
    const env2: Record<string, unknown> = {
      PUBLIC_ORIGIN: "https://cloud.example.test",
      RELAY_URL: "https://relay.example.test",
      DIRECTORY_SOCKETS: "primary",
    };
    Object.defineProperty(env2, "GRANT_SIGNING_JWK", {
      get() {
        droppedBeforeRelay.attachment = { ...droppedBeforeRelay.attachment, dropped: true };
        return jwk;
      },
    });
    const ds2 = makeDir(env2 as unknown as Env);
    await withUpgradeGlobals(droppedBeforeRelay, async () => {
      const res = await ds2.fetch(req());
      assert.equal(res.status, 101);
    });
    assert.deepEqual(
      droppedBeforeRelay.sent.map((f) => JSON.parse(f).type),
      ["state"],
      "only initial state frame sent before socket was dropped; relay_token skipped",
    );
  } finally {
    sqlite.close();
  }
});
