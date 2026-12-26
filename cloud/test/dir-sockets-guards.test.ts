import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectorySockets } from "../src/directory/sockets.ts";
import { CLOSE } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";
import { MeshRelayEvents } from "../src/mesh-relay-events.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

function makeFakeWs(initialAtt: Record<string, unknown>, opts: { onSend?: (frame: string, ws: WebSocket) => void; throwOnSend?: boolean } = {}) {
  let att = structuredClone(initialAtt);
  const sent: string[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  const wsObj = {
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => structuredClone(att),
    serializeAttachment: (v: unknown) => {
      att = structuredClone(v) as Record<string, unknown>;
    },
    send: (frame: string) => {
      if (opts.throwOnSend) throw new Error("ws send failed");
      sent.push(frame);
      opts.onSend?.(frame, wsObj as unknown as WebSocket);
    },
    close: (code?: number, reason?: string) => {
      closed.push({ code, reason });
    },
  };
  return { ws: wsObj as unknown as WebSocket, sent, closed, att: () => att, raw: wsObj };
}

async function makeEnv(extra: Record<string, unknown> = {}): Promise<Env> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
    GRANT_SIGNING_JWK: JSON.stringify({ ...jwk, kid: "grant-test" }),
    ...extra,
  } as unknown as Env;
}

function makeHarness(
  env: Env,
  opts: {
    send?: (kind: string, key: string, body: unknown) => Promise<{ live: boolean }>;
    isStation?: (station: string) => boolean;
  } = {},
) {
  const sqlite = new DatabaseSync(":memory:");
  const byTag = new Map<string, WebSocket[]>();
  const allSockets: WebSocket[] = [];
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      const trimmed = query.trim();
      if (!args.length && trimmed.includes(";")) {
        sqlite.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = sqlite.prepare(query).all(...args).map((r) => ({ ...(r as Record<string, unknown>) }));
        return { toArray: () => rows, rowsWritten: rows.length };
      }
      const info = sqlite.prepare(query).run(...args);
      return { toArray: () => [], rowsWritten: Number(info.changes) };
    },
  };
  let inTx = false;
  let alarmAt: number | null = null;
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        if (inTx) return fn();
        inTx = true;
        sqlite.exec("BEGIN");
        try {
          const out = fn();
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        } finally {
          inTx = false;
        }
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => {
        alarmAt = at;
      },
    },
    acceptWebSocket(ws: WebSocket, tags: string[] = []) {
      allSockets.push(ws);
      for (const tag of tags) {
        const list = byTag.get(tag) ?? [];
        list.push(ws);
        byTag.set(tag, list);
      }
    },
    getWebSockets: (tag?: string) => (tag ? byTag.get(tag) ?? [] : [...allSockets]),
    getWebSocketAutoResponseTimestamp: () => null,
  } as unknown as DurableObjectState;

  const db = new DirectoryDb(ctx, env);
  initSchema(db, migrations);

  const host = {
    meshRelays: () => [],
    stationHubFor: () => null,
    lockAllowsStation: () => true,
    stationGardenFor: () => null,
    lockHead: () => null,
    locked: () => false,
    isStation: opts.isStation ?? (() => true),
    send: opts.send ?? (async () => ({ live: true })),
    hubKicksSettled: async () => {},
    nextHubKickAt: () => null,
    stationSeesSub: () => true,
    enterprise: db.enterprise,
  } as unknown as DirectoryHost;

  const sockets = new DirectorySockets(db, host, new MeshRelayEvents());
  const addSocket = (tag: string, ws: WebSocket) => {
    ctx.acceptWebSocket(ws, [tag]);
  };
  return { sqlite, db, sockets, addSocket };
}

test("tellAll skips dropped station sockets while delivering to active station and account sockets", async () => {
  const env = await makeEnv();
  const { sqlite, sockets, addSocket } = makeHarness(env);
  try {
    const droppedStation = makeFakeWs({ station: "st-dropped", dropped: true, at: 1 });
    const activeStation = makeFakeWs({ station: "st-active", at: 1 });
    const activeAccount = makeFakeWs({ sub: "u1", sid: "sid-1" });
    addSocket("station:st-dropped", droppedStation.ws);
    addSocket("station:st-active", activeStation.ws);
    addSocket("sub:u1", activeAccount.ws);

    sockets.tellAll({ type: "workspaces" }, { type: "models", etag: '"v1"' });

    assert.deepEqual(droppedStation.sent, []);
    assert.deepEqual(activeStation.sent.map((f) => JSON.parse(f)), [{ type: "models", etag: '"v1"' }]);
    assert.deepEqual(activeAccount.sent.map((f) => JSON.parse(f)), [{ type: "workspaces" }]);
  } finally {
    sqlite.close();
  }
});

test("said and authorizePersonLockAsks ignore JSON null, primitive, and array frames without throwing", async () => {
  const env = await makeEnv();
  const { sqlite, sockets } = makeHarness(env);
  try {
    const sent: string[] = [];
    for (const raw of ["null", "123", '"hello"', "[]", "true"]) {
      await sockets.said("st-1", raw, (f) => sent.push(f));
      assert.deepEqual(sockets.authorizePersonLockAsks("st-1", raw), []);
    }
    assert.deepEqual(sent, []);
  } finally {
    sqlite.close();
  }
});

test("fetch /mesh-relays/events returns 400 invalid_request for malformed or non-object JSON", async () => {
  const env = await makeEnv();
  const { sqlite, sockets } = makeHarness(env);
  try {
    for (const body of ["{bad-json", "null", "123", '"text"', "[]"]) {
      const req = new Request("https://dir.internal/mesh-relays/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      const res = await sockets.fetch(req);
      assert.equal(res.status, 400, `body ${body} should return 400`);
      assert.deepEqual(await res.json(), { error: "invalid_request" });
    }
  } finally {
    sqlite.close();
  }
});

test("fetch primary-mode station connect does not send relayToken to a socket dropped during upgrade", async () => {
  const env = await makeEnv({ DIRECTORY_SOCKETS: "primary" });
  const { sqlite, db, sockets } = makeHarness(env);
  const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
  const origResponse = globalThis.Response;
  try {
    const st = "a".repeat(64);
    db.run("INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'u1@example.test', 'U1', 1)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'W1', 'u1', 1)");
    db.run("INSERT INTO stations (id, last_seen, version) VALUES (?, 1, '1.0.0')", st);
    db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', ?, 'St', 1, 'u1')", st);

    let serverFake!: ReturnType<typeof makeFakeWs>;
    const clientWs = {} as WebSocket;
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0: WebSocket;
      1: WebSocket;
      constructor() {
        serverFake = makeFakeWs(
          { station: st },
          {
            onSend: (frame, ws) => {
              // Simulate a concurrent replacement dropping the socket while relayTokenFrame awaits.
              if (JSON.parse(frame).type === "state") {
                sockets.drop(ws, CLOSE.replaced, "replaced");
              }
            },
          },
        );
        this[0] = clientWs;
        this[1] = serverFake.ws;
      }
    };
    // Node's Response forbids status 101; stub only 101 upgrades for this unit test.
    globalThis.Response = class extends origResponse {
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket }) {
        if (init?.status === 101) {
          super(null, { status: 200 });
          Object.defineProperty(this, "status", { value: 101 });
          return;
        }
        super(body, init);
      }
    } as typeof Response;

    const req = new Request("https://dir.internal/stations/connect", {
      headers: { "x-stillfail-station": st, "x-stillfail-version": "1.0.0" },
    });
    const res = await sockets.fetch(req);
    assert.equal(res.status, 101);
    assert.deepEqual(serverFake.sent.map((f) => JSON.parse(f).type), ["state"]);
    assert.equal(serverFake.att().dropped, true);
  } finally {
    if (origWebSocketPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketPair;
    else (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
    globalThis.Response = origResponse;
    sqlite.close();
  }
});

test("tellEphemeral catches SQLite errors in #flushStaleLive without emitting unhandledRejection", async (t) => {
  const env = await makeEnv();
  const { sqlite, db, sockets } = makeHarness(env, {
    send: async () => ({ live: false }),
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const errors = t.mock.method(console, "error", () => {});
  try {
    db.run("INSERT INTO live (kind, key, gen) VALUES ('account', 'u1', 1)");
    sqlite.exec("CREATE TRIGGER fail_live_del BEFORE DELETE ON live BEGIN SELECT RAISE(ABORT, 'live_delete_boom'); END");

    sockets.tellEphemeral(["u1"], { type: "relays" });
    await sockets.settled();
    await new Promise<void>((r) => setImmediate(r));

    assert.deepEqual(unhandled, []);
    assert.equal(errors.mock.callCount(), 1);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    sqlite.close();
  }
});

test("tellEphemeral isolates synchronous throws from host.send so remaining accounts still receive events", async () => {
  const env = await makeEnv();
  const delivered: string[] = [];
  const { sqlite, db, sockets } = makeHarness(env, {
    send: (_kind, key) => {
      if (key === "u1") throw new Error("sync_send_boom");
      delivered.push(key);
      return Promise.resolve({ live: true });
    },
  });
  try {
    db.run("INSERT INTO live (kind, key, gen) VALUES ('account', 'u1', 1), ('account', 'u2', 1)");

    sockets.tellEphemeral(["u1", "u2"], { type: "relays" });
    await sockets.settled();

    assert.deepEqual(delivered, ["u2"]);
  } finally {
    sqlite.close();
  }
});

test("sendState and sweep catch #member rejections without emitting unhandledRejection", async (t) => {
  const env = await makeEnv();
  const { sqlite, db, sockets, addSocket } = makeHarness(env);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const errors = t.mock.method(console, "error", () => {});
  try {
    const st = "b".repeat(64);
    db.run("INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'u1@example.test', 'U1', 1)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'W1', 'u1', 1)");
    db.run("INSERT INTO stations (id, last_seen, version) VALUES (?, 1, '1.0.0')", st);
    db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', ?, 'St', 1, 'u1')", st);

    let throwInsideMember = false;
    const fake = makeFakeWs({ station: st, caps: "", at: Date.now() });
    const origDeserialize = fake.raw.deserializeAttachment;
    let memberReadCount = 0;
    fake.raw.deserializeAttachment = () => {
      if (throwInsideMember) {
        memberReadCount++;
        if (memberReadCount >= 3) throw new Error("attachment_read_boom");
      }
      return origDeserialize();
    };
    addSocket(`station:${st}`, fake.ws);

    // Trigger sendState -> #member throws on 3rd deserializeAttachment call.
    throwInsideMember = true;
    sockets.sendState(st);
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
    assert.ok(errors.mock.callCount() >= 1);

    // Trigger sweep -> #member throws on 2nd deserializeAttachment call.
    const beforeErrors = errors.mock.callCount();
    memberReadCount = 1;
    sockets.sweep(Date.now());
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
    assert.ok(errors.mock.callCount() > beforeErrors);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    sqlite.close();
  }
});
