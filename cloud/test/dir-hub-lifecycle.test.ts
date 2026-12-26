import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { clock } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryHub } from "../src/directory/hub.ts";
import { generateHubSigningSeed } from "../src/grants.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

interface Spies {
  sendState: string[];
  tell: Array<{ subs: string[]; events: unknown[] }>;
  adminChanged: string[][];
  alarms: number[];
}

function makeHarness(hasOrgSchema = false) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, hub_enabled INTEGER, transport_mode TEXT, org TEXT);
    CREATE TABLE members (workspace TEXT NOT NULL, sub TEXT NOT NULL, role TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (workspace, sub));
    CREATE TABLE station_members (workspace TEXT NOT NULL, station TEXT NOT NULL, name TEXT NOT NULL, emoji TEXT, icon TEXT, enrolled_at INTEGER NOT NULL, enrolled_by TEXT NOT NULL, rig INTEGER, access TEXT, PRIMARY KEY (workspace, station));
    CREATE TABLE hub_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      url TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'allowlist',
      signing_seed TEXT NOT NULL,
      key_id TEXT NOT NULL,
      prev_public_key TEXT,
      prev_key_id TEXT,
      prev_expires_at INTEGER,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE hub_wake_jtis (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    CREATE TABLE hub_kick_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aud TEXT NOT NULL,
      sub TEXT NOT NULL,
      workspace TEXT NOT NULL,
      device TEXT NOT NULL,
      cutoff INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'failed')),
      tries INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      last_status INTEGER,
      last_error TEXT,
      last_jti TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE hub_kick_cutoffs (workspace TEXT NOT NULL, sub TEXT NOT NULL, cutoff INTEGER NOT NULL, PRIMARY KEY (workspace, sub));
  `);

  const exec = (query: string, ...args: unknown[]) => {
    const trimmed = query.trim();
    if (!args.length && trimmed.includes(";")) {
      sqlite.exec(query);
      return { toArray: () => [], rowsWritten: 0 };
    }
    const stmt = sqlite.prepare(query);
    if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
      const rows = stmt.all(...(args as never[])).map((r) => ({ ...(r as Record<string, unknown>) }));
      return { toArray: () => rows, rowsWritten: rows.length };
    }
    const info = stmt.run(...(args as never[]));
    return { toArray: () => [], rowsWritten: Number(info.changes) };
  };

  const storage = { sql: { exec } };
  const ctx = { storage } as unknown as DurableObjectState;
  const env = { PUBLIC_ORIGIN: "https://still.fail" } as unknown as ConstructorParameters<typeof DirectoryDb>[1];
  const db = new DirectoryDb(ctx, env);
  if (hasOrgSchema) {
    db.enterprise = { ...db.enterprise, hasOrgSchema: true };
  }

  const spies: Spies = { sendState: [], tell: [], adminChanged: [], alarms: [] };
  const resetSpies = () => {
    spies.sendState.length = 0;
    spies.tell.length = 0;
    spies.adminChanged.length = 0;
    spies.alarms.length = 0;
  };

  const host = {
    sendState: (station: string) => {
      spies.sendState.push(station);
    },
    tell: (subs: Iterable<string>, ...events: unknown[]) => {
      spies.tell.push({ subs: [...subs], events });
    },
    adminChanged: (...lists: string[]) => {
      spies.adminChanged.push(lists);
    },
    scheduleAlarm: async (atMs: number) => {
      spies.alarms.push(atMs);
    },
  } as unknown as DirectoryHost;

  const hub = new DirectoryHub(db, host);
  return { sqlite, storage, db, hub, spies, resetSpies };
}

function sha256B64(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("base64url");
}

test("verifyHubLoad refreshes immediately after a backward wall-clock jump instead of staying in cooldown", async () => {
  const { sqlite, hub } = makeHarness();
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  try {
    let nowMs = 1_700_000_000_000;
    clock.now = () => nowMs;

    hub.setConfig("op@example.com", { url: "https://hub.example.test", mode: "allowlist" }, false, "https://still.fail");
    const key = makeHubIdentityKey();
    const body = '{"pod":"hub-1"}';
    const bsh = sha256B64(body);

    let fetchCount = 0;
    let serveKeys = false;
    globalThis.fetch = (async () => {
      fetchCount++;
      if (!serveKeys) return new Response("down", { status: 503 });
      return new Response(hubIdentityPayload([key]), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const jwt1 = signHubServiceJwt(key, { aud: "https://still.fail", htm: "POST", htu: "/v1/hub/load", body, now: Math.floor(nowMs / 1000) });
    assert.equal(await hub.verifyHubLoad(jwt1, bsh, "https://still.fail", false), "unavailable");
    assert.equal(fetchCount, 1);

    // Wall clock jumps backwards by 60 seconds; discovery must not stay locked in cooldown.
    nowMs -= 60_000;
    serveKeys = true;
    const jwt2 = signHubServiceJwt(key, { aud: "https://still.fail", htm: "POST", htu: "/v1/hub/load", body, now: Math.floor(nowMs / 1000) });
    assert.equal(await hub.verifyHubLoad(jwt2, bsh, "https://still.fail", false), "ok");
    assert.equal(fetchCount, 2);
  } finally {
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlite.close();
  }
});

test("verifyHubLoad invalidates future-timestamped identity cache entries after a backward clock jump", async () => {
  const { sqlite, hub } = makeHarness();
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  try {
    let nowMs = 1_700_000_600_000;
    clock.now = () => nowMs;

    hub.setConfig("op@example.com", { url: "https://hub.example.test", mode: "allowlist" }, false, "https://still.fail");
    const keyOld = makeHubIdentityKey();
    const keyNew = makeHubIdentityKey();
    const body = '{"pod":"hub-1"}';
    const bsh = sha256B64(body);

    let activeKey = keyOld;
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response(hubIdentityPayload([activeKey]), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const jwt1 = signHubServiceJwt(keyOld, { aud: "https://still.fail", htm: "POST", htu: "/v1/hub/load", body, now: Math.floor(nowMs / 1000) });
    assert.equal(await hub.verifyHubLoad(jwt1, bsh, "https://still.fail", false), "ok");
    assert.equal(fetchCount, 1);

    // Rotate away keyOld and step the clock backwards by 10 minutes; cached entry must not remain fresh.
    activeKey = keyNew;
    nowMs -= 600_000;
    const jwt2 = signHubServiceJwt(keyOld, { aud: "https://still.fail", htm: "POST", htu: "/v1/hub/load", body, now: Math.floor(nowMs / 1000) });
    assert.equal(await hub.verifyHubLoad(jwt2, bsh, "https://still.fail", false), "unauthorized");
    assert.equal(fetchCount, 2);
  } finally {
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlite.close();
  }
});

test("verifyHubLoad clears #identityInFlight and returns unavailable when key discovery throws", async () => {
  const { sqlite, hub } = makeHarness();
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  const origTimeout = AbortSignal.timeout;
  try {
    let nowMs = 1_700_000_000_000;
    clock.now = () => nowMs;

    hub.setConfig("op@example.com", { url: "https://hub.example.test", mode: "allowlist" }, false, "https://still.fail");
    const key = makeHubIdentityKey();
    const body = '{"pod":"hub-1"}';
    const bsh = sha256B64(body);

    // AbortSignal.timeout runs outside try/catch in fetchHubIdentityKeys, causing a real rejection.
    AbortSignal.timeout = () => {
      AbortSignal.timeout = origTimeout;
      throw new Error("timeout_boom");
    };
    globalThis.fetch = (async () =>
      new Response(hubIdentityPayload([key]), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

    const jwt1 = signHubServiceJwt(key, { aud: "https://still.fail", htm: "POST", htu: "/v1/hub/load", body, now: Math.floor(nowMs / 1000) });
    assert.equal(await hub.verifyHubLoad(jwt1, bsh, "https://still.fail", false), "unavailable");

    // Advance past cooldown; #identityInFlight must be clear so the next call recovers cleanly.
    nowMs += 15_000;
    const jwt2 = signHubServiceJwt(key, { aud: "https://still.fail", htm: "POST", htu: "/v1/hub/load", body, now: Math.floor(nowMs / 1000) });
    assert.equal(await hub.verifyHubLoad(jwt2, bsh, "https://still.fail", false), "ok");
  } finally {
    AbortSignal.timeout = origTimeout;
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlite.close();
  }
});

test("flushKicks honors RFC 9110 HTTP-date Retry-After headers on 429 and 503 responses", async () => {
  const { sqlite, db, hub, spies } = makeHarness();
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    const seed = generateHubSigningSeed();
    const aud = "https://hub.example.test/v1/hub/kick";
    db.run(
      "INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by) VALUES (1, 'wss://hub.example.test/v1/hub/ws', 'all', ?, 'k1', ?, 'op')",
      seed,
      nowSec,
    );
    db.run(
      "INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at) VALUES (?, 'u1', 'w1', '*', ?, 'pending', 0, 0, ?, ?)",
      aud,
      nowSec,
      nowSec,
      nowSec,
    );

    const retryDate = new Date((nowSec + 45) * 1000).toUTCString();
    globalThis.fetch = (async () => new Response("busy", { status: 503, headers: { "retry-after": retryDate } })) as typeof fetch;

    await hub.flushKicks();
    assert.equal(hub.nextKickAt(), nowSec + 45);
    assert.equal(spies.alarms[0], (nowSec + 45) * 1000);
  } finally {
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlite.close();
  }
});

test("flushKicks and background enqueueKickTx never emit unhandled rejections on body cancel or DB errors", async (t) => {
  const { sqlite, storage, db, hub } = makeHarness(true);
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  const errors = t.mock.method(console, "error", () => {});
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    const seed = generateHubSigningSeed();
    db.run(
      "INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by) VALUES (1, 'wss://hub.example.test/v1/hub/ws', 'all', ?, 'k1', ?, 'op')",
      seed,
      nowSec,
    );
    db.run("INSERT INTO workspaces (id, name, created_by, created_at, hub_enabled, org) VALUES ('w1', 'Org', 'u1', ?, 1, 'org1')", nowSec);

    // Part A: response.body.cancel() rejects after status 200.
    db.run(
      "INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at) VALUES ('https://hub.example.test/v1/hub/kick', 'u1', 'w1', '*', ?, 'pending', 0, 0, ?, ?)",
      nowSec,
      nowSec,
      nowSec,
    );
    globalThis.fetch = (async () => ({
      status: 200,
      headers: new Headers(),
      body: { cancel: () => Promise.reject(new Error("cancel_boom")) },
    })) as unknown as typeof fetch;

    await hub.flushKicks();
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(db.one("SELECT COUNT(*) AS n FROM hub_kick_outbox")?.n, 0);
    assert.deepEqual(unhandled, []);

    // Part B: background #scheduleKickFlush() hits a SQLite failure with no waiter on kicksSettled().
    const origExec = storage.sql.exec;
    let failOnce = false;
    storage.sql.exec = (query: string, ...args: unknown[]) => {
      if (failOnce && query.includes("FROM hub_kick_outbox WHERE state = 'pending'")) {
        failOnce = false;
        throw new Error("sqlite_transient_boom");
      }
      return origExec(query, ...args);
    };
    assert.equal(hub.enqueueKickTx("w1", "u1", nowSec, false), true);
    failOnce = true;
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
    assert.equal(errors.mock.callCount(), 1);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlite.close();
  }
});

test("tokenMaterialForUser and tokenMaterialForStation stay read-only on unconfigured 404 without generating keys", () => {
  const { sqlite, db, hub } = makeHarness();
  try {
    assert.equal(db.one("SELECT COUNT(*) AS n FROM hub_config")?.n, 0);
    assert.throws(() => hub.tokenMaterialForUser("u1", null), /hub_not_configured/);
    assert.throws(() => hub.tokenMaterialForStation("s1"), /hub_not_configured/);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM hub_config")?.n, 0);
  } finally {
    sqlite.close();
  }
});

test("setConfig skips fleet broadcasts when Hub routing remains inactive before and after", () => {
  const { sqlite, db, hub, spies, resetSpies } = makeHarness();
  try {
    db.run("INSERT INTO workspaces (id, name, created_by, created_at, hub_enabled) VALUES ('w1', 'WS', 'u1', 1000, 1)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000)");
    db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', 's1', 'St', 1000, 'u1')");

    // Changing mode while url is empty leaves routing inactive before and after.
    resetSpies();
    hub.setConfig("op@example.com", { mode: "all" }, false, "https://still.fail");
    assert.deepEqual(spies.sendState, []);
    assert.deepEqual(spies.tell, []);
    assert.deepEqual(spies.adminChanged, [["hub", "workspaces"]]);

    // Setting a URL while mode is "off" also leaves routing inactive before and after.
    resetSpies();
    hub.setConfig("op@example.com", { url: "https://hub.example.test", mode: "off" }, false, "https://still.fail");
    assert.deepEqual(spies.sendState, []);
    assert.deepEqual(spies.tell, []);

    // Turning routing on broadcasts to affected stations and members.
    resetSpies();
    hub.setConfig("op@example.com", { mode: "all" }, false, "https://still.fail");
    assert.deepEqual(spies.sendState, ["s1"]);
    assert.equal(spies.tell.length, 1);
  } finally {
    sqlite.close();
  }
});
