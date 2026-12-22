import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { lost, requestLoss, startup } from "../src/vault/attribution.ts";
import { requestRefusalCode } from "../src/vault/refusal-codes.ts";

test("startup tolerates 120 seconds of clock drift and audits at most 64 distinct workspaces", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE vault_meta(k TEXT PRIMARY KEY,v TEXT);
    CREATE TABLE vaults(ws TEXT,id TEXT,PRIMARY KEY(ws,id));
    CREATE TABLE vault_audit(ws,at,request,vault,item,session,kind,detail);`);
  for (let i = 0; i < 70; i++) db.prepare("INSERT INTO vaults VALUES(?,?)").run("w" + i, "v");
  assert.equal(startup(db, 500, false, "uptime:200").cause, "station_cold");
  const marker = () => db.prepare("SELECT v FROM vault_meta WHERE k='last_boot'").get()!.v;
  assert.equal(marker(), "uptime:200");
  assert.equal(startup(db, 500, true, "uptime:260").cause, "handover");
  assert.equal(startup(db, 500, true, "uptime:300").cause, "handover");
  assert.equal(startup(db, 501, false, "uptime:320").cause, "process_cold");
  assert.equal(marker(), "uptime:200");
  assert.equal(startup(db, 502, false, "uptime:200").cause, "process_cold");
  assert.equal(startup(db, 503, false, "uptime:321").cause, "host_reboot");
  assert.equal(startup(db, 504, true, "").cause, "handover");
  assert.equal(startup(db, 505, false, "").cause, "station_cold");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM vault_audit WHERE kind='cold_start' AND vault=''").get()!.n, 192);
  assert.equal(marker(), "uptime:321");
  db.prepare("UPDATE vault_meta SET v=? WHERE k='last_boot'").run(JSON.stringify({ boot: "legacy" }));
  assert.equal(startup(db, 506, false, "legacy").cause, "process_cold");
  db.close();
});

test("a cold start with no vaults and the same boot takes no write lock", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE vault_meta(k TEXT PRIMARY KEY,v TEXT);
    CREATE TABLE vaults(ws TEXT,id TEXT,PRIMARY KEY(ws,id));
    CREATE TABLE vault_audit(ws,at,request,vault,item,session,kind,detail);`);
  assert.equal(startup(db, 500, false, "a").cause, "station_cold");
  db.exec("PRAGMA query_only = ON");
  assert.equal(startup(db, 501, false, "a").cause, "process_cold");
  db.exec("PRAGMA query_only = OFF");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM vault_audit").get()!.n, 0);
  db.close();
});

test("lost request boxes, unsaved values and notices distinguish a reboot from a process restart", () => {
  for (const [cause, key, words] of [
    ["host_reboot", "lostOnReboot", "host machine rebooted"],
    ["process_cold", "lostOnColdStart", "station process restarted cold"],
    ["station_cold", "lostOnRestart", "restarted"],
    ["handover", "lostOnRestart", "restarted"],
  ] as const) {
    for (const kind of ["box", "secret"] as const) {
      assert.equal(requestRefusalCode(lost(cause, kind))?.key, "station.refused.request." + key);
      assert.ok(lost(cause, kind).includes(words));
    }
    assert.ok(lost(cause, "save").includes(words));
  }
});

test("only a request from before startup can be lost in that restart", () => {
  for (const cause of ["host_reboot", "process_cold"] as const) {
    const start = { cause, at: 100, boot: "boot" };
    for (const what of ["box", "secret", "save"] as const) {
      assert.equal(requestLoss(start, 99, what), lost(cause, what));
      for (const at of [0, 100, 101]) assert.equal(requestLoss(start, at, what), lost("station_cold", what));
    }
  }
});
