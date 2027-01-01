// DirectorySockets.sendState: a throwing ws.send() must not abort broadcasts to other sockets or stations,
// and dropped or failed sockets must not trigger #member / giveMembership.
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectorySockets } from "../src/directory/sockets.ts";
import { CLOSE, type Row } from "../src/directory/types.ts";
import { DirectoryWorkspaces } from "../src/directory/workspaces.ts";
import type { Env } from "../src/env.ts";
import { MeshRelayEvents } from "../src/mesh-relay-events.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

interface FakeSocketOpts {
  station: string;
  caps?: string;
  throwOnSend?: boolean;
}

function fakeSocket(opts: FakeSocketOpts) {
  let att: Record<string, unknown> = { station: opts.station, caps: opts.caps ?? "", at: 1 };
  const sent: string[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  let serializeCalls = 0;
  let resolveMembership!: (frame: Record<string, unknown>) => void;
  const membership = new Promise<Record<string, unknown>>((resolve) => {
    resolveMembership = resolve;
  });

  const wsObj = {
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => structuredClone(att),
    serializeAttachment: (v: unknown) => {
      serializeCalls++;
      att = structuredClone(v) as Record<string, unknown>;
    },
    send: (frame: string) => {
      if (opts.throwOnSend) throw new Error("WebSocket is not open");
      sent.push(frame);
      const parsed = JSON.parse(frame) as Record<string, unknown>;
      if (parsed.type === "membership") resolveMembership(parsed);
    },
    close: (code?: number, reason?: string) => {
      closed.push({ code, reason });
      wsObj.readyState = WebSocket.CLOSED;
    },
  };

  return {
    ws: wsObj as unknown as WebSocket,
    sent,
    closed,
    membership,
    att: () => att,
    serializeCalls: () => serializeCalls,
  };
}

async function makeEnv(): Promise<Env> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
    GRANT_SIGNING_JWK: JSON.stringify({ ...jwk, kid: "grant-test" }),
  } as unknown as Env;
}

function setupDirectory(sqlite: DatabaseSync, env: Env, socketsByTag: Map<string, WebSocket[]>) {
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      }
      if (args.length === 0) sqlite.exec(query);
      else sqlite.prepare(query).run(...args);
      return { toArray: () => [] };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f() },
    getWebSockets: (tag?: string) => (tag ? socketsByTag.get(tag) ?? [] : [...socketsByTag.values()].flat()),
  } as unknown as DurableObjectState;
  const db = new DirectoryDb(ctx, env);
  initSchema(db, migrations);

  const told: Array<{ subs: string[]; events: unknown[] }> = [];
  let dirSockets!: DirectorySockets;
  const host = {
    meshRelays: () => [],
    stationHubFor: () => null,
    lockAllowsStation: () => true,
    stationGardenFor: () => null,
    lockHead: () => null,
    locked: () => false,
    sendState: (station: string, urgent?: boolean, capsChanged?: boolean) => dirSockets.sendState(station, urgent, capsChanged),
    adminChanged: () => {},
    tell: (subs: Iterable<string>, ...events: unknown[]) => {
      told.push({ subs: [...subs], events });
    },
  } as unknown as DirectoryHost;

  dirSockets = new DirectorySockets(db, host, new MeshRelayEvents());
  const workspaces = new DirectoryWorkspaces(db, host);
  return { db, sockets: dirSockets, workspaces, told };
}

test("sendState catches throwing ws.send(), keeps multi-station broadcasts going, and skips #member on failed sockets", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st1 = "a".repeat(64);
    const st2 = "b".repeat(64);
    const broken = fakeSocket({ station: st1, throwOnSend: true });
    const healthy1 = fakeSocket({ station: st1 });
    const healthy2 = fakeSocket({ station: st2 });
    const byTag = new Map<string, WebSocket[]>([
      [`station:${st1}`, [broken.ws, healthy1.ws]],
      [`station:${st2}`, [healthy2.ws]],
    ]);
    const { workspaces, told } = setupDirectory(sqlite, env, byTag);
    sqlite.exec(`
      INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'u1@example.test', 'U1', 1);
      INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Home', 'u1', 1);
      INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1);
      INSERT INTO stations (id, last_seen, version) VALUES ('${st1}', 1, '1.0.0'), ('${st2}', 1, '1.0.0');
      INSERT INTO station_members (workspace, station, name, enrolled_by, enrolled_at) VALUES
        ('w1', '${st1}', 'alpha', 'u1', 1),
        ('w1', '${st2}', 'beta', 'u1', 2);
    `);

    // DirectoryWorkspaces.changed broadcasts sendState() across every station in w1 before notifying members.
    assert.doesNotThrow(() => {
      workspaces.changed("w1", false, [], "lock");
    });

    const [m1, m2] = await Promise.all([healthy1.membership, healthy2.membership]);
    assert.equal(m1.type, "membership");
    assert.equal(m2.type, "membership");

    // Failed socket: no frame recorded, and #member / giveMembership never ran on it.
    assert.deepEqual(broken.sent, []);
    assert.equal(broken.att().memberWant, undefined, "broken socket must not trigger giveMembership");
    assert.equal(broken.att().member, undefined);
    assert.equal(broken.serializeCalls(), 0);

    // Remaining socket on st1 and second station st2 both received state + membership frames.
    assert.deepEqual(healthy1.sent.map((f) => JSON.parse(f).type), ["state", "membership"]);
    assert.deepEqual((healthy1.att().member as { ws: string[] }).ws, ["w1"]);
    assert.deepEqual(healthy2.sent.map((f) => JSON.parse(f).type), ["state", "membership"]);
    assert.deepEqual((healthy2.att().member as { ws: string[] }).ws, ["w1"]);
    assert.equal(told.length, 1, "post-broadcast member notification still ran");
  } finally {
    sqlite.close();
  }
});
