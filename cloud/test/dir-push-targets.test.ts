import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { encodeTime } from "ulid";
import { clock } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryStations } from "../src/directory/stations.ts";
import { LIMITS } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";

function makeFixture() {
  const sqlite = new DatabaseSync(":memory:");
  const ctx = {
    storage: {
      sql: {
        exec(query: string, ...args: unknown[]) {
          if (args.length === 0 && query.includes(";") && !/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query)) {
            sqlite.exec(query);
            return { toArray: () => [], rowsWritten: 0 };
          }
          const stmt = sqlite.prepare(query);
          if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
            const rows = stmt.all(...(args as never[]));
            return { toArray: () => rows, rowsWritten: rows.length };
          }
          const res = stmt.run(...(args as never[]));
          return { toArray: () => [], rowsWritten: Number(res.changes) };
        },
      },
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
  } as unknown as DurableObjectState;

  const db = new DirectoryDb(ctx, { PUBLIC_ORIGIN: "https://app.still.fail" } as Env);
  initSchema(db, {
    freePlan() {},
    stationMembers() {},
    stationCapFloor() {},
  });

  const host = {} as unknown as DirectoryHost;
  const stations = new DirectoryStations(db, host);

  function addWorkspaceWithStation(ws: string, station: string): void {
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, 'owner_0', 100)", ws, ws);
    db.run("INSERT INTO stations (id, last_seen, version) VALUES (?, 100, '1.0.0')", station);
    db.run(
      "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, 'st', 100, 'owner_0')",
      ws,
      station,
    );
  }

  function addMember(ws: string, sub: string, email: string, role: "owner" | "admin" | "member"): void {
    db.run(
      "INSERT OR IGNORE INTO users (sub, email, email_lower, name, created_at) VALUES (?, ?, ?, ?, 100)",
      sub,
      email,
      email.toLowerCase(),
      sub,
    );
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, ?, 100)", ws, sub, role);
  }

  return { sqlite, db, stations, addWorkspaceWithStation, addMember };
}

function setClockMs(t: test.TestContext, initialMs: number): (ms: number) => void {
  const orig = clock.now;
  let currentMs = initialMs;
  clock.now = () => currentMs;
  t.after(() => {
    clock.now = orig;
  });
  return (ms: number) => {
    currentMs = ms;
  };
}

test("pushTargets returns newest 200 manager registrations instead of dropping new owners/devices", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  // 8 managers x 30 devices = 240 total (> 200 cap). Insert deterministic ascending ULIDs so manager 7 has the newest 30.
  let seq = 0;
  for (let m = 0; m < 8; m++) {
    const sub = `mgr_${m}`;
    f.addMember("ws_1", sub, `${sub}@example.test`, m === 0 ? "owner" : "admin");
    for (let d = 0; d < 30; d++) {
      seq++;
      const id = encodeTime(1_700_000_000_000 + seq * 1000, 10) + "0000000000000000";
      f.db.run(
        "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, ?, ?, 'web', ?, 'k', 'a', ?, 'en', 'monoid')",
        id,
        sub,
        `sid_${m}_${d}`,
        `https://push.example/m${m}/d${d}`,
        1_700_000_000 + seq,
      );
    }
  }

  const targets = f.stations.pushTargets("st_1", [], "ws_1", true);
  assert.ok(targets?.managers);
  assert.equal(targets.managers.length, 200);
  const endpoints = new Set(targets.managers.map((r) => (r.kind === "web" ? r.endpoint : "")));
  // Manager 7's 30 newest devices must all be present; manager 0's oldest 30 must be the ones omitted.
  for (let d = 0; d < 30; d++) {
    assert.equal(endpoints.has(`https://push.example/m7/d${d}`), true, `missing newest manager device d${d}`);
    assert.equal(endpoints.has(`https://push.example/m0/d${d}`), false, `oldest manager device d${d} should be dropped`);
  }
});

test("pushTargets returns newest pushPerUser registrations when multiple accounts share an email", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "sub_old", "Alice@Example.test", "member");
  f.addMember("ws_1", "sub_new", "alice@example.test", "member");

  let seq = 0;
  for (let i = 0; i < 25; i++) {
    seq++;
    const id = encodeTime(1_700_000_000_000 + seq * 1000, 10) + "0000000000000000";
    f.db.run(
      "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, 'sub_old', ?, 'web', ?, 'k', 'a', ?, 'en', 'stillfail')",
      id,
      `old_${i}`,
      `https://push.example/old/${i}`,
      1_700_000_000 + seq,
    );
  }
  for (let i = 0; i < 15; i++) {
    seq++;
    const id = encodeTime(1_700_000_000_000 + seq * 1000, 10) + "0000000000000000";
    f.db.run(
      "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, 'sub_new', ?, 'web', ?, 'k', 'a', ?, 'en', 'monoid')",
      id,
      `new_${i}`,
      `https://push.example/new/${i}`,
      1_700_000_000 + seq,
    );
  }

  const targets = f.stations.pushTargets("st_1", ["alice@example.test"], "ws_1", false);
  assert.ok(targets);
  const list = targets.devices["alice@example.test"]!;
  assert.equal(list.length, LIMITS.pushPerUser);
  const endpoints = new Set(list.map((r) => (r.kind === "web" ? r.endpoint : "")));
  for (let i = 0; i < 15; i++) {
    assert.equal(endpoints.has(`https://push.example/new/${i}`), true, `missing newest shared-email device new/${i}`);
  }
  for (let i = 0; i < 8; i++) {
    assert.equal(endpoints.has(`https://push.example/old/${i}`), false, `oldest shared-email device old/${i} should be dropped`);
  }
});

test("registerPush keeps app only when kind, sandbox, and product match", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");
  const tok = "a1".repeat(32);

  f.stations.registerPush("u1", "s1", { kind: "apns", token: tok, sandbox: false }, "en", null, "stillfail");
  f.stations.pushApps([{ token: tok, app: "fail.still.iphone" }]);

  // Same kind + sandbox + product keeps cached app.
  f.stations.registerPush("u1", "s2", { kind: "apns", token: tok, sandbox: false }, "en", null, "stillfail");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, "fail.still.iphone");

  // Switching product clears stale app so appProduct() and credential selection do not use the old product.
  f.stations.registerPush("u1", "s3", { kind: "apns", token: tok, sandbox: false }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, null);

  // Switching sandbox clears stale app.
  f.stations.pushApps([{ token: tok, app: "ai.monoid.iphone" }]);
  f.stations.registerPush("u1", "s4", { kind: "apns", token: tok, sandbox: true }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, null);

  // Switching kind (apns -> fcm) clears stale app.
  f.stations.pushApps([{ token: tok, app: "ai.monoid.iphone" }]);
  f.stations.registerPush("u1", "s5", { kind: "fcm", token: tok }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, null);

  // Re-registering identical fcm + product preserves its Firebase project app.
  f.stations.pushApps([{ token: tok, app: "monoid-fcm-prod" }]);
  f.stations.registerPush("u1", "s6", { kind: "fcm", token: tok }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, "monoid-fcm-prod");
});

test("registerPush never evicts the newly registered device across backward clock jumps or same-ms bursts", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");

  // 1. Seed 32 existing rows with timestamps ahead of current clock (simulates backward clock step across DO restart).
  for (let i = 0; i < LIMITS.pushPerUser; i++) {
    const futureId = encodeTime(Date.now() + 60_000 + i * 10, 10) + "ZZZZZZZZZZZZZZZZ";
    f.db.run(
      "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang) VALUES (?, 'u1', ?, 'web', ?, 'k', 'a', 1700000060, 'en')",
      futureId,
      `s_${i}`,
      `https://push.example/future/${i}`,
    );
  }
  f.stations.registerPush(
    "u1",
    "s_newest",
    { kind: "web", endpoint: "https://push.example/newest", p256dh: "k", auth: "a" },
    "en",
    null,
    "monoid",
  );
  const rowsAfterJump = f.db.rows("SELECT endpoint FROM push WHERE sub = 'u1'");
  assert.equal(rowsAfterJump.length, LIMITS.pushPerUser);
  assert.equal(
    rowsAfterJump.some((r) => r.endpoint === "https://push.example/newest"),
    true,
    "newly registered device must not be immediately evicted",
  );

  // 2. Same-ms burst of 40 registrations at fixed clock.now() keeps the last 32 in strictly ascending ULID order.
  f.db.run("DELETE FROM push WHERE sub = 'u1'");
  for (let i = 0; i < 40; i++) {
    f.stations.registerPush(
      "u1",
      `burst_${i}`,
      { kind: "web", endpoint: `https://push.example/burst/${i}`, p256dh: "k", auth: "a" },
      "en",
      null,
      "monoid",
    );
  }
  const kept = f.db.rows("SELECT id, endpoint FROM push WHERE sub = 'u1' ORDER BY id ASC");
  assert.equal(kept.length, LIMITS.pushPerUser);
  assert.deepEqual(
    kept.map((r) => r.endpoint),
    Array.from({ length: LIMITS.pushPerUser }, (_, i) => `https://push.example/burst/${i + 8}`),
  );
});

test("dropPush scopes APNs and FCM deletions to matching kind and sandbox", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");
  f.addMember("ws_1", "u2", "u2@example.test", "member");
  f.addMember("ws_1", "u3", "u3@example.test", "member");
  const tok = "b2".repeat(32);

  f.stations.registerPush("u1", "s1", { kind: "apns", token: tok, sandbox: false }, "en", null, "monoid");
  f.stations.registerPush("u2", "s2", { kind: "apns", token: tok, sandbox: true }, "en", null, "monoid");
  f.stations.registerPush("u3", "s3", { kind: "fcm", token: tok }, "en", null, "monoid");

  f.stations.dropPush([{ kind: "apns", token: tok, sandbox: true }]);

  const remaining = f.db
    .rows("SELECT sub, kind, sandbox FROM push WHERE token = ? ORDER BY sub", tok)
    .map((r) => ({ sub: r.sub, kind: r.kind, sandbox: r.sandbox }));
  assert.deepEqual(remaining, [
    { sub: "u1", kind: "apns", sandbox: 0 },
    { sub: "u3", kind: "fcm", sandbox: null },
  ]);

  f.stations.dropPush([{ kind: "fcm", token: tok }]);
  const afterFcmDrop = f.db
    .rows("SELECT sub, kind, sandbox FROM push WHERE token = ? ORDER BY sub", tok)
    .map((r) => ({ sub: r.sub, kind: r.kind, sandbox: r.sandbox }));
  assert.deepEqual(afterFcmDrop, [{ sub: "u1", kind: "apns", sandbox: 0 }]);
});
