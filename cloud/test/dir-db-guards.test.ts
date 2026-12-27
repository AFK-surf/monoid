import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { digest, nowSeconds } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryRelays } from "../src/directory/relays.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";
import type { MeshRelayEvents } from "../src/mesh-relay-events.ts";
import { meshRelayMessage, type MeshRelay } from "../src/mesh-relay-registry.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };
const ORIGIN = "https://cloud.example.test";

function makeHarness() {
  const sqlite = new DatabaseSync(":memory:");
  let queryCount = 0;
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      queryCount++;
      const trimmed = query.trim();
      if (!args.length && trimmed.includes(";")) {
        sqlite.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
        const rows = sqlite.prepare(query).all(...args).map((r) => ({ ...(r as Record<string, unknown>) }));
        return { toArray: () => rows, rowsWritten: rows.length };
      }
      const info = sqlite.prepare(query).run(...args);
      return { toArray: () => [], rowsWritten: Number(info.changes) };
    },
  };
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        sqlite.exec("BEGIN");
        try {
          const out = fn();
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        }
      },
    },
    getWebSockets: () => [],
  } as unknown as DurableObjectState;

  const db = new DirectoryDb(ctx, { PUBLIC_ORIGIN: ORIGIN, RELAY_URL: "https://relay.example.test" } as unknown as Env);
  initSchema(db, migrations);
  const broadcasts: MeshRelay[][] = [];
  const host = {
    meshRelays: () => db.meshRelays(),
    sendState() {},
    tellAll() {},
    adminSubs: () => [],
    tell() {},
  } as unknown as DirectoryHost;
  const meshEvents = {
    changed(relays: MeshRelay[]) {
      broadcasts.push(relays);
    },
  } as unknown as MeshRelayEvents;
  const relays = new DirectoryRelays(db, host, meshEvents);
  return { sqlite, db, relays, broadcasts, queries: () => queryCount, resetQueries: () => { queryCount = 0; } };
}

async function makeNodeKey() {
  const key = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const node = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey) as ArrayBuffer).toString("hex");
  const sign = async (value: unknown) => {
    const body = JSON.stringify(value);
    const signature = Buffer.from(
      await crypto.subtle.sign("Ed25519", key.privateKey, new TextEncoder().encode(meshRelayMessage(ORIGIN, body))),
    ).toString("hex");
    return { body, signature };
  };
  return { node, sign };
}

async function insertEnrollToken(db: DirectoryDb, token: string, name: string) {
  const hash = await digest(token);
  db.run(
    "INSERT INTO relay_tokens (token_hash, name, url, target, made_by, expires_at) VALUES (?, ?, NULL, NULL, 'admin', ?)",
    hash,
    name,
    nowSeconds() + 3600,
  );
}

test("meshRelays skips corrupt, non-object, missing-id {}, mismatched-id, and invalid-addr rows via meshAddress", (t) => {
  const { sqlite, db } = makeHarness();
  const warn = t.mock.method(console, "warn", () => {});
  try {
    const good = "11".repeat(32);
    const corrupt = "22".repeat(32);
    const nullAddr = "33".repeat(32);
    const arrAddr = "44".repeat(32);
    const emptyObj = "55".repeat(32);
    const wrongId = "66".repeat(32);
    const badAddr = "77".repeat(32);
    db.run(
      `INSERT INTO mesh_relays (node, name, generation, revision, address, revoked, added_at, added_by) VALUES
        (?, 'Good', 1, 1, ?, 0, 100, 'admin'),
        (?, 'Corrupt', 1, 1, '{corrupt', 0, 100, 'admin'),
        (?, 'NullAddr', 1, 1, 'null', 0, 100, 'admin'),
        (?, 'ArrayAddr', 1, 1, '[]', 0, 100, 'admin'),
        (?, 'EmptyObj', 1, 1, '{}', 0, 100, 'admin'),
        (?, 'WrongId', 1, 1, ?, 0, 100, 'admin'),
        (?, 'BadAddr', 1, 1, ?, 0, 100, 'admin')`,
      good, JSON.stringify({ id: good, addrs: [{ Relay: "https://r1.example" }] }),
      corrupt,
      nullAddr,
      arrAddr,
      emptyObj,
      wrongId, JSON.stringify({ id: good, addrs: [{ Ip: "127.0.0.1:4567" }] }),
      badAddr, JSON.stringify({ id: badAddr, addrs: [{ Ip: "host.example:4567" }] }),
    );

    const list = db.meshRelays();
    assert.deepEqual(list.map((r) => r.node), [good]);
    assert.deepEqual(list[0]!.address, { id: good, addrs: [{ Relay: "https://r1.example" }] });
    assert.equal(warn.mock.callCount(), 6);
  } finally {
    sqlite.close();
  }
});

test("meshRelayRegister enforces the 32-relay cap by revoked=0 even with a corrupt row, allows repair, and allows replacement after revoke", async (t) => {
  const { sqlite, db, relays, broadcasts } = makeHarness();
  t.mock.method(console, "warn", () => {});
  try {
    // Seed 31 valid active relays plus 1 active relay (repairable) whose stored address is corrupt ('{}').
    const repairKey = await makeNodeKey();
    const extraKey = await makeNodeKey();
    const nodes: string[] = [];
    for (let i = 0; i < 31; i++) {
      const node = i.toString(16).padStart(64, "0");
      nodes.push(node);
      db.run(
        "INSERT INTO mesh_relays (node, name, generation, revision, address, revoked, added_at, added_by) VALUES (?, ?, 1, 1, ?, 0, 100, 'admin')",
        node,
        `relay-${i}`,
        JSON.stringify({ id: node, addrs: [{ Ip: `127.0.0.1:${5000 + i}` }] }),
      );
    }
    db.run(
      "INSERT INTO mesh_relays (node, name, generation, revision, address, revoked, added_at, added_by) VALUES (?, 'corrupt-one', 1, 1, '{corrupt', 0, 100, 'admin')",
      repairKey.node,
    );

    // Filtered list hides the corrupt row (31), while active unrevoked count is 32.
    assert.equal(db.meshRelays().length, 31);

    // 1. Full cap: enrolling a 33rd relay must fail with 409 too_many_mesh_relays without consuming the token.
    const extraToken = "tok_extra_" + "a".repeat(24);
    await insertEnrollToken(db, extraToken, "extra-relay");
    const extraReq = await extraKey.sign({
      node: extraKey.node,
      token: extraToken,
      revision: 1,
      address: { id: extraKey.node, addrs: [{ Ip: "127.0.0.1:6000" }] },
    });
    await assert.rejects(
      () => relays.meshRelayRegister(extraReq.body, extraReq.signature, true),
      (err: { status?: number; code?: string }) => err.status === 409 && err.code === "too_many_mesh_relays",
    );
    assert.equal((db.one("SELECT COUNT(*) AS n FROM mesh_relays WHERE revoked = 0")?.n as number), 32);

    // 2. Repaired address: the corrupt active relay updates its address cleanly and the broadcast stays at 32.
    const repairReq = await repairKey.sign({
      node: repairKey.node,
      generation: 1,
      revision: 2,
      address: { id: repairKey.node, addrs: [{ Ip: "127.0.0.1:5999" }] },
    });
    const repaired = await relays.meshRelayRegister(repairReq.body, repairReq.signature, false);
    assert.equal(repaired.revision, 2);
    assert.equal(db.meshRelays().length, 32);
    assert.equal(broadcasts.at(-1)?.length, 32);

    // 3. Replacement after revoke: revoking one active relay frees a slot so the 33rd relay can enroll cleanly at 32.
    relays.meshRelayRemove(nodes[0]!);
    assert.equal(db.meshRelays().length, 31);
    const enrolled = await relays.meshRelayRegister(extraReq.body, extraReq.signature, true);
    assert.equal(enrolled.node, extraKey.node);
    assert.equal(db.meshRelays().length, 32);
    assert.equal(broadcasts.at(-1)?.length, 32);
  } finally {
    sqlite.close();
  }
});

test("byEmail trims surrounding whitespace and skips queries on whitespace-only input", () => {
  const { sqlite, db, queries, resetQueries } = makeHarness();
  try {
    db.run("INSERT INTO users (sub, email, name, created_at) VALUES ('elodie', 'Élodie@Example.TEST', 'Élodie', 100)");
    assert.deepEqual(db.byEmail("  ÉLODIE@Example.test  "), ["elodie"]);

    resetQueries();
    assert.deepEqual(db.byEmail("   "), []);
    assert.equal(queries(), 0);
  } finally {
    sqlite.close();
  }
});

test("stationViews and rigViews short-circuit empty workspace arrays without querying SQLite", () => {
  const { sqlite, db, queries, resetQueries } = makeHarness();
  try {
    resetQueries();
    assert.deepEqual(db.stationViews([]), []);
    assert.deepEqual(db.rigViews([]), []);
    assert.equal(queries(), 0);
  } finally {
    sqlite.close();
  }
});
