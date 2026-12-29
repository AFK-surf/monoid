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
  const kv = new Map();
  const ctx = {
    storage: {
      kv: { get: (key: string) => kv.get(key), put: (key: string, value: unknown) => kv.set(key, value) },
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

test("registerPush preserves provider-confirmed app across product changes on the same kind and sandbox", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");
  const tok = "a1".repeat(32);

  f.stations.registerPush("u1", "s1", { kind: "apns", token: tok, sandbox: false }, "en", null, "stillfail");
  const id1 = f.db.one("SELECT id FROM push WHERE sub = 'u1' AND token = ?", tok)?.id as string;
  f.stations.pushApps([{ id: id1, token: tok, app: "fail.still.iphone" }]);

  // Same kind + sandbox + product keeps provider-confirmed app.
  f.stations.registerPush("u1", "s2", { kind: "apns", token: tok, sandbox: false }, "en", null, "stillfail");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, "fail.still.iphone");

  // Re-registering via another product domain on the same kind + sandbox preserves provider-confirmed app.
  f.stations.registerPush("u1", "s3", { kind: "apns", token: tok, sandbox: false }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, "fail.still.iphone");

  // Switching sandbox clears stale app.
  f.stations.registerPush("u1", "s4", { kind: "apns", token: tok, sandbox: true }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, null);

  // Switching kind (apns -> fcm) clears stale app.
  const id4 = f.db.one("SELECT id FROM push WHERE sub = 'u1' AND token = ?", tok)?.id as string;
  f.stations.pushApps([{ id: id4, token: tok, app: "build.monoid.iphone" }]);
  f.stations.registerPush("u1", "s5", { kind: "fcm", token: tok }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, null);

  // Re-registering FCM via another product domain preserves provider-confirmed Firebase project app.
  const id5 = f.db.one("SELECT id FROM push WHERE sub = 'u1' AND token = ?", tok)?.id as string;
  f.stations.pushApps([{ id: id5, token: tok, app: "stillfail" }]);
  f.stations.registerPush("u1", "s6", { kind: "fcm", token: tok }, "en", null, "monoid");
  assert.equal(f.db.one("SELECT app FROM push WHERE sub = 'u1' AND token = ?", tok)?.app, "stillfail");
});

test("pushApps conditions app write-back on the registration ID used during send", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");
  const tok = "c3".repeat(32);

  f.stations.registerPush("u1", "s1", { kind: "apns", token: tok, sandbox: false }, "en", null, "monoid");
  const oldId = f.db.one("SELECT id FROM push WHERE sub = 'u1' AND token = ?", tok)?.id as string;

  // Device re-registers to sandbox before the earlier production send receipt returns.
  f.stations.registerPush("u1", "s2", { kind: "apns", token: tok, sandbox: true }, "en", null, "monoid");
  const newId = f.db.one("SELECT id FROM push WHERE sub = 'u1' AND token = ?", tok)?.id as string;
  assert.notEqual(newId, oldId);

  // Stale receipt for oldId must not write app onto newId.
  f.stations.pushApps([{ id: oldId, token: tok, app: "build.monoid.iphone" }]);
  assert.equal(f.db.one("SELECT app FROM push WHERE id = ?", newId)?.app, null);

  // Receipt for newId writes app cleanly.
  f.stations.pushApps([{ id: newId, token: tok, app: "build.monoid.iphone" }]);
  assert.equal(f.db.one("SELECT app FROM push WHERE id = ?", newId)?.app, "build.monoid.iphone");
});

test("registerPush preserves restart-safe order across clock rollbacks and back-to-back registrations", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");

  // 1. Seed 32 existing rows with timestamps ahead of current clock (simulates backward clock step across DO restart).
  let maxFutureId = "";
  for (let i = 0; i < LIMITS.pushPerUser; i++) {
    const futureId = encodeTime(Date.now() + 60_000 + i * 10, 10) + "ZZZZZZZZZZZZZZZZ";
    maxFutureId = futureId;
    f.db.run(
      "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang) VALUES (?, 'u1', ?, 'web', ?, 'k', 'a', 1700000060, 'en')",
      futureId,
      `s_${i}`,
      `https://push.example/future/${i}`,
    );
  }
  // Fresh DirectoryStations simulates a DO restart with cold in-memory state at a fixed older timestamp.
  const afterRestart1 = new DirectoryStations(f.db, {} as unknown as DirectoryHost);
  afterRestart1.registerPush(
    "u1",
    "s_newest_1",
    { kind: "web", endpoint: "https://push.example/newest/1", p256dh: "k", auth: "a" },
    "en",
    null,
    "monoid",
  );
  afterRestart1.registerPush(
    "u1",
    "s_newest_2",
    { kind: "web", endpoint: "https://push.example/newest/2", p256dh: "k", auth: "a" },
    "en",
    null,
    "monoid",
  );
  // A second DO restart at the exact same fixed older timestamp must still keep all newly registered devices in order.
  const afterRestart2 = new DirectoryStations(f.db, {} as unknown as DirectoryHost);
  afterRestart2.registerPush(
    "u1",
    "s_newest_3",
    { kind: "web", endpoint: "https://push.example/newest/3", p256dh: "k", auth: "a" },
    "en",
    null,
    "monoid",
  );

  const rowsAfterJump = f.db.rows("SELECT id, endpoint FROM push WHERE sub = 'u1' ORDER BY id DESC");
  assert.equal(rowsAfterJump.length, LIMITS.pushPerUser);
  assert.deepEqual(
    rowsAfterJump.slice(0, 3).map((r) => r.endpoint),
    ["https://push.example/newest/3", "https://push.example/newest/2", "https://push.example/newest/1"],
    "back-to-back registrations at a fixed older timestamp must stay newest and never evict each other",
  );
  assert.ok((rowsAfterJump[2]!.id as string) > maxFutureId, "post-rollback IDs must sort strictly after existing future IDs");

  const targets = afterRestart2.pushTargets("st_1", ["u1@example.test"], "ws_1", false);
  assert.ok(targets);
  assert.deepEqual(
    targets.devices["u1@example.test"]!.slice(0, 3).map((r) => (r.kind === "web" ? r.endpoint : "")),
    ["https://push.example/newest/3", "https://push.example/newest/2", "https://push.example/newest/1"],
  );

  // 2. Same-ms burst of 40 registrations at fixed clock.now() keeps the last 32 in strictly ascending ULID order.
  f.db.run("DELETE FROM push WHERE sub = 'u1'");
  for (let i = 0; i < 40; i++) {
    afterRestart2.registerPush(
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

test("unregister + restart under clock rollback never reuses a registration ID across prod/sandbox receipts", (t) => {
  const baseMs = 1_700_000_000_000;
  setClockMs(t, baseMs);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");
  f.addMember("ws_1", "u2", "u2@example.test", "member");

  // Surviving future-ID row F on another user forces allocation above F during clock rollback.
  const futureId = encodeTime(baseMs + 60_000, 10) + "0000000000000000";
  f.db.run(
    "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang) VALUES (?, 'u2', 's_future', 'web', 'https://push.example/future', 'k', 'a', 1700000060, 'en')",
    futureId,
  );

  const tok = "c3".repeat(32);
  f.stations.registerPush("u1", "s_prod", { kind: "apns", token: tok, sandbox: false }, "en", null, "stillfail");
  const prodRow = f.db.one("SELECT id FROM push WHERE sub = 'u1' AND token = ?", tok) as { id: string };
  assert.ok(prodRow.id > futureId, "prod registration ID must sort above future row F");

  // Unregister prod row, then simulate DO restart (cold #lastPushId) while clock is still behind F.
  f.stations.unregisterPush("u1", { token: tok });
  const afterRestart = new DirectoryStations(f.db, {} as unknown as DirectoryHost);
  afterRestart.registerPush("u1", "s_sandbox", { kind: "apns", token: tok, sandbox: true }, "en", null, "monoid");
  const sandboxRow = f.db.one("SELECT id, sandbox, app FROM push WHERE sub = 'u1' AND token = ?", tok) as {
    id: string;
    sandbox: number;
    app: string | null;
  };
  assert.ok(sandboxRow.id > prodRow.id, "sandbox re-registration after unregister + restart must not reuse prod registration ID");

  // Late APNs receipt from the prod send must NOT write fail.still.iphone onto the sandbox row.
  afterRestart.pushApps([{ id: prodRow.id, token: tok, app: "fail.still.iphone" }]);
  const finalRow = f.db.one("SELECT id, sandbox, app FROM push WHERE sub = 'u1' AND token = ?", tok) as {
    id: string;
    sandbox: number;
    app: string | null;
  };
  assert.deepEqual({ ...finalRow }, { id: sandboxRow.id, sandbox: 1, app: null });
});

test("pushTargets records sameToken peer IDs strictly by (token, kind, sandbox) and pushApps checks kind and sandbox", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "u1", "u1@example.test", "owner");
  f.addMember("ws_1", "u2", "u2@example.test", "member");
  f.addMember("ws_1", "u3", "u3@example.test", "member");
  f.addMember("ws_1", "u4", "u4@example.test", "member");

  const tok = "d4".repeat(32);
  f.stations.registerPush("u1", "s1", { kind: "apns", token: tok, sandbox: false }, "en", null, null);
  f.stations.registerPush("u2", "s2", { kind: "apns", token: tok, sandbox: false }, "en", null, "monoid");
  f.stations.registerPush("u3", "s3", { kind: "apns", token: tok, sandbox: true }, "en", null, "monoid");
  f.stations.registerPush("u4", "s4", { kind: "fcm", token: tok }, "en", null, "monoid");

  const id1 = (f.db.one("SELECT id FROM push WHERE sub = 'u1'") as { id: string }).id;
  const id2 = (f.db.one("SELECT id FROM push WHERE sub = 'u2'") as { id: string }).id;
  const id3 = (f.db.one("SELECT id FROM push WHERE sub = 'u3'") as { id: string }).id;
  const id4 = (f.db.one("SELECT id FROM push WHERE sub = 'u4'") as { id: string }).id;

  // Querying only u2 must attach both prod APNs rows (u1 and u2) and exclude u3 (sandbox) and u4 (fcm).
  const targets = f.stations.pushTargets("st_1", ["u2@example.test"], "ws_1", false);
  assert.ok(targets);
  const u2Dev = targets.devices["u2@example.test"]![0]!;
  assert.deepEqual(
    (u2Dev.sameToken ?? []).map((p) => p.id).sort(),
    [id1, id2].sort(),
  );

  // pushApps with mismatched sandbox or kind must not update u3 or u4.
  f.stations.pushApps([
    { id: id1, token: tok, app: "build.monoid.iphone", kind: "apns", sandbox: false },
    { id: id2, token: tok, app: "build.monoid.iphone", kind: "apns", sandbox: false },
    { id: id3, token: tok, app: "build.monoid.iphone", kind: "apns", sandbox: false },
    { id: id4, token: tok, app: "build.monoid.iphone", kind: "apns", sandbox: false },
  ]);
  const apps = new Map(
    f.db.rows("SELECT sub, app FROM push ORDER BY sub").map((r) => [r.sub as string, r.app as string | null]),
  );
  assert.equal(apps.get("u1"), "build.monoid.iphone");
  assert.equal(apps.get("u2"), "build.monoid.iphone");
  assert.equal(apps.get("u3"), null, "sandbox row must not be updated by prod receipt");
  assert.equal(apps.get("u4"), null, "fcm row must not be updated by apns receipt");
});

test("the pool cutoff remains authoritative after reassignment", (t) => {
  const f = makeFixture();
  t.after(() => f.sqlite.close());
  f.addWorkspaceWithStation("ws_new", "st_1");
  const old = f.db.nextSocketGeneration();
  const cutoff = f.db.invalidateStationSchedules("st_1");
  assert.equal(f.db.stationScheduleEpoch("st_1", old), null);
  assert.equal(f.stations.pushTargets("st_1", [], null, true, old), null);
  const fresh = f.db.nextSocketGeneration();
  assert.equal(f.db.stationScheduleEpoch("st_1", fresh), cutoff);
  assert.equal(f.stations.pushTargets("st_1", [], null, true, fresh)?.workspace, "ws_new");
});

test("pushTargets batches >96 unique emails, pre-initializes empty lists, and caps per email newest-first", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addWorkspaceWithStation("ws_other", "st_other");
  // Non-member with push rows must yield [] in ws_1.
  f.addMember("ws_other", "outsider", "outsider@example.test", "member");
  f.db.run(
    "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, 'outsider', 'so_0', 'web', 'https://push.example/outsider/0', 'k', 'a', 1700000001, 'en', 'monoid')",
    encodeTime(1_700_000_001_000, 10) + "0000000000000000",
  );

  let seq = 0;
  const expectedHeavy: string[] = [];
  const emails: string[] = [];
  for (let i = 0; i < 120; i++) {
    const email = i === 0 ? "outsider@example.test" : `user_${String(i).padStart(3, "0")}@example.test`;
    emails.push(email);
    if (i === 0) continue; // outsider in ws_other
    if (i === 1) continue; // unknown email with no users row
    const sub = `u_${i}`;
    f.addMember("ws_1", sub, i === 2 ? "User_002@Example.test" : email, "member");
    if (i === 2) continue; // member with zero push rows
    const count = i === 3 ? LIMITS.pushPerUser + 5 : 2;
    for (let d = 0; d < count; d++) {
      seq++;
      const id = encodeTime(1_700_000_010_000 + seq * 1000, 10) + "0000000000000000";
      const endpoint = `https://push.example/u${i}/d${d}`;
      f.db.run(
        "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, ?, ?, 'web', ?, 'k', 'a', ?, 'en', 'monoid')",
        id,
        sub,
        `s_${i}_${d}`,
        endpoint,
        1_700_000_010 + seq,
      );
      if (i === 3) expectedHeavy.push(endpoint);
    }
  }
  expectedHeavy.reverse();

  // Mixed-case duplicates must deduplicate into 120 unique emails and 2 batched queries.
  const input = [...emails, "USER_002@EXAMPLE.TEST", "USER_003@EXAMPLE.TEST"];
  const ran: { sql: string; argCount: number }[] = [];
  const origRows = f.db.rows.bind(f.db);
  f.db.rows = (query, ...args) => {
    ran.push({ sql: query, argCount: args.length });
    return origRows(query, ...args);
  };

  const targets = f.stations.pushTargets("st_1", input, "ws_1", false);
  assert.ok(targets);
  assert.equal(Object.keys(targets.devices).length, 120);
  for (const email of emails) {
    assert.equal(Object.hasOwn(targets.devices, email), true, `missing key for ${email}`);
  }
  assert.deepEqual(targets.devices["outsider@example.test"], []);
  assert.deepEqual(targets.devices["user_001@example.test"], []);
  assert.deepEqual(targets.devices["user_002@example.test"], []);
  assert.deepEqual(
    targets.devices["user_003@example.test"]!.map((r) => (r.kind === "web" ? r.endpoint : "")),
    expectedHeavy.slice(0, LIMITS.pushPerUser),
  );
  assert.equal(targets.devices["user_119@example.test"]!.length, 2);

  const batchQueries = ran.filter((r) => r.sql.includes("email_lower IN ("));
  assert.equal(batchQueries.length, 2, "120 unique emails must take ceil(120/96) = 2 queries");
  assert.equal(ran.length, 4, "expected memberships + lowerEmails + 2 batched device queries");
  for (const r of ran) {
    assert.ok(r.argCount <= 100, `query exceeded 100 bind params: ${r.argCount}`);
  }

  // Empty email list issues zero email_lower IN queries.
  ran.length = 0;
  const empty = f.stations.pushTargets("st_1", [], "ws_1", false);
  assert.deepEqual(empty?.devices, {});
  assert.equal(ran.filter((r) => r.sql.includes("email_lower IN (")).length, 0);
});

test("pushTargets keeps exact newest-first order across accounts sharing an email past pushPerUser", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  f.addMember("ws_1", "sub_a", "Shared@Example.test", "member");
  f.addMember("ws_1", "sub_b", "shared@example.test", "member");

  const expected: string[] = [];
  for (let i = 0; i < LIMITS.pushPerUser + 8; i++) {
    const sub = i % 2 === 0 ? "sub_a" : "sub_b";
    const id = encodeTime(1_700_000_000_000 + (i + 1) * 1000, 10) + "0000000000000000";
    const endpoint = `https://push.example/${sub}/${i}`;
    f.db.run(
      "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, ?, ?, 'web', ?, 'k', 'a', ?, 'en', 'monoid')",
      id,
      sub,
      `sid_${i}`,
      endpoint,
      1_700_000_000 + i,
    );
    expected.push(endpoint);
  }
  expected.reverse();

  const targets = f.stations.pushTargets("st_1", ["SHARED@example.test"], "ws_1", false);
  assert.ok(targets);
  assert.deepEqual(
    targets.devices["shared@example.test"]!.map((r) => (r.kind === "web" ? r.endpoint : "")),
    expected.slice(0, LIMITS.pushPerUser),
  );
});

test("pushTargets batches >96 superseded normalDevices emails, keeps displaced Monoid rows, and preserves empty keys", (t) => {
  setClockMs(t, 1_700_000_000_000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspaceWithStation("ws_1", "st_1");
  let seq = 0;
  const emails: string[] = [];
  const supersededEmails: string[] = [];
  const displacedMonoidIds: string[] = [];
  const displacedEmail = "sup_000@example.test";
  const vanishedEmail = "sup_001@example.test";

  // 100 superseded emails (crosses IN_BATCH = 96 in normalDevices too).
  for (let i = 0; i < 100; i++) {
    const email = `sup_${String(i).padStart(3, "0")}@example.test`;
    const sub = `sup_${i}`;
    emails.push(email);
    supersededEmails.push(email);
    f.addMember("ws_1", sub, email, "member");

    const monoidCount = i === 0 ? 2 : 1;
    for (let m = 0; m < monoidCount; m++) {
      seq++;
      const id = encodeTime(1_700_000_000_000 + seq * 10, 10) + "0000000000000000";
      f.db.run(
        "INSERT INTO push (id, sub, sid, kind, token, app, created, lang, product) VALUES (?, ?, ?, 'fcm', ?, 'monoid-build', ?, 'en', 'monoid')",
        id,
        sub,
        `sm_${i}_${m}`,
        `tok_m_${i}_${m}`,
        1_700_000_000 + seq,
      );
      if (i === 0) displacedMonoidIds.push(id);
    }

    const sfCount = i === 0 ? LIMITS.pushPerUser : 1;
    for (let s = 0; s < sfCount; s++) {
      seq++;
      const id = encodeTime(1_700_000_100_000 + seq * 10, 10) + "0000000000000000";
      f.db.run(
        "INSERT INTO push (id, sub, sid, kind, token, app, created, lang, product) VALUES (?, ?, ?, 'fcm', ?, 'stillfail', ?, 'en', 'stillfail')",
        id,
        sub,
        `ss_${i}_${s}`,
        `tok_s_${i}_${s}`,
        1_700_000_100 + seq,
      );
    }
  }
  displacedMonoidIds.reverse();

  // 10 normal web emails and 10 zero-row emails (must appear in devices, not normalDevices).
  for (let i = 0; i < 10; i++) {
    const email = `web_${i}@example.test`;
    const sub = `web_${i}`;
    emails.push(email);
    f.addMember("ws_1", sub, email, "member");
    seq++;
    const id = encodeTime(1_700_000_200_000 + seq * 10, 10) + "0000000000000000";
    f.db.run(
      "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, ?, ?, 'web', ?, 'k', 'a', ?, 'en', 'monoid')",
      id,
      sub,
      `sw_${i}`,
      `https://push.example/web/${i}`,
      1_700_000_200 + seq,
    );
  }
  for (let i = 0; i < 10; i++) {
    emails.push(`empty_${i}@example.test`);
  }

  const ran: { sql: string; argCount: number }[] = [];
  const origRows = f.db.rows.bind(f.db);
  f.db.rows = (query, ...args) => {
    ran.push({ sql: query, argCount: args.length });
    const rows = origRows(query, ...args);
    // Simulate sup_001 losing all registrations between the moved scan and the normalDevices query
    // so the test asserts normalDevices[vanishedEmail] stays pre-initialized to [].
    if (query.startsWith("SELECT DISTINCT sub, kind, app, product FROM push")) {
      f.db.run("DELETE FROM push WHERE sub = 'sup_1'");
    }
    return rows;
  };

  const targets = f.stations.pushTargets("st_1", emails, "ws_1", false);
  assert.ok(targets?.normalDevices);
  assert.equal(Object.keys(targets.devices).length, 120);
  assert.deepEqual(Object.keys(targets.normalDevices).sort(), [...supersededEmails].sort());

  // Displaced Monoid rows must re-enter normalDevices in newest-first order while devices keeps the 32 still.fail rows.
  assert.equal(targets.devices[displacedEmail]!.length, LIMITS.pushPerUser);
  assert.equal(targets.devices[displacedEmail]!.every((r) => r.kind === "fcm" && r.app === "stillfail"), true);
  assert.deepEqual(targets.normalDevices[displacedEmail]!.map((r) => r.id), displacedMonoidIds);
  assert.equal(targets.moved?.some((m) => m.kind === "fcm" && m.sub === "sup_0"), true);

  // An email whose normalDevices query yields zero rows must still keep an explicit [] entry.
  assert.equal(Object.hasOwn(targets.normalDevices, vanishedEmail), true);
  assert.deepEqual(targets.normalDevices[vanishedEmail], []);

  const deviceBatchQueries = ran.filter((r) => r.sql.includes("email_lower IN (") && !r.sql.includes("EXISTS"));
  const normalBatchQueries = ran.filter((r) => r.sql.includes("email_lower IN (") && r.sql.includes("EXISTS"));
  assert.equal(deviceBatchQueries.length, 2, "120 emails must take ceil(120/96) = 2 device queries");
  assert.equal(normalBatchQueries.length, 2, "100 superseded emails must take ceil(100/96) = 2 normalDevices queries");
  for (const r of ran) {
    assert.ok(r.argCount <= 100, `query exceeded 100 bind params: ${r.argCount}`);
  }
});
