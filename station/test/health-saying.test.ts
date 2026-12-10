// run/health.json in a handover (ops/health.ts `healthSaying`, main.ts): the process handed over writes nothing once
// the handover began, what was in flight waited for; the next one says it before it is ready and again once the one
// before is gone, whatever that one wrote or removed meanwhile; a write that fails or does not return holds neither
// the ready nor the handover past HEALTH_WAIT_MS.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HEALTH_WAIT_MS, healthPath, healthSaying, writeHealth, type Health } from "../src/ops/health.ts";

const said = (pid: number, updatedAt = 1): Health => ({ pid, updatedAt, heldMaxMs: 0, front: "direct", presenceOnline: true }) as Health;

/// A write the test lets end, and the writes begun, in order.
function writes() {
  const begun: number[] = [];
  const ends: (() => void)[] = [];
  const write = (h: Health) => {
    begun.push(h.updatedAt);
    return new Promise<void>((resolve) => ends.push(resolve));
  };
  return { begun, ends, write };
}

/// A clock whose HEALTH_WAIT_MS the test lets pass.
function sleeps() {
  const asked: number[] = [];
  const pass: (() => void)[] = [];
  const sleep = (ms: number) => {
    asked.push(ms);
    return new Promise<void>((resolve) => pass.push(resolve));
  };
  return { asked, pass, sleep };
}

test("the process handed over starts no write once it stopped saying health.json, the one in flight waited for", async () => {
  const w = writes();
  const s = sleeps();
  const health = healthSaying(w.write, s.sleep, () => {});
  health.say(said(7, 1));
  health.say(said(7, 2));
  await Promise.resolve();
  assert.deepEqual(w.begun, [1]);
  let stopped = false;
  const stop = health.stop().then(() => (stopped = true));
  health.say(said(7, 3));
  await Promise.resolve();
  assert.equal(stopped, false, "the handover waits for the write in flight");
  w.ends[0]!();
  await stop;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(w.begun, [1], "the write queued before the handover and the one asked after it never start");
  assert.equal(health.saying, false);
});

test("a write that does not return holds the handover and the ready HEALTH_WAIT_MS at most", async () => {
  const w = writes();
  const s = sleeps();
  const health = healthSaying(w.write, s.sleep, () => {});
  health.say(said(7));
  let ready = false;
  const settled = health.settled().then(() => (ready = true));
  await Promise.resolve();
  assert.equal(ready, false);
  assert.deepEqual(s.asked, [HEALTH_WAIT_MS]);
  s.pass[0]!();
  await settled;
  let carried = false;
  const stop = health.stop().then(() => (carried = true));
  await Promise.resolve();
  assert.equal(carried, false);
  s.pass[1]!();
  await stop;
  assert.equal(carried, true, "what is carried is given HEALTH_WAIT_MS on, the write still hanging");
});

test("a write that fails is said in the log and holds up nothing", async () => {
  const s = sleeps();
  const warned: string[] = [];
  const health = healthSaying(() => Promise.reject(new Error("ENOSPC: no space left on device")), s.sleep, (e) => warned.push(e.message));
  health.say(said(7));
  await health.settled();
  assert.deepEqual(warned, ["ENOSPC: no space left on device"]);
  // (the handover after a failed write goes on at once; the write asked before it never starts)
  health.say(said(7, 2));
  await health.stop();
  assert.equal(warned.length, 1);
});

test("health.json is the next process's once the one before is gone, whatever that one wrote or removed meanwhile", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "health-saying-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "run"));
  const next = 2000;
  const health = healthSaying((h) => writeHealth(data, h), () => new Promise(() => {}), (e) => assert.fail(e.message));
  health.say(said(next, 1));
  await health.settled();
  // (the one before, from before this rule: its heartbeat writes its own pid over the next one's, then its stop
  // removes the file as its own)
  writeFileSync(healthPath(data), JSON.stringify(said(1000, 2)) + "\n");
  assert.equal(JSON.parse(readFileSync(healthPath(data), "utf8")).pid, 1000);
  rmSync(healthPath(data));
  // (main.ts: `Previous.gone` -> said again)
  health.say(said(next, 3));
  await health.settled();
  assert.equal(JSON.parse(readFileSync(healthPath(data), "utf8")).pid, next);
});

test("a corrupt health.json is written over at the next saying", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "health-saying-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "run"));
  for (const bad of ["", "{\"pid\":", "null"]) {
    writeFileSync(healthPath(data), bad);
    const health = healthSaying((h) => writeHealth(data, h), () => new Promise(() => {}), (e) => assert.fail(e.message));
    health.say(said(3000));
    await health.settled();
    assert.equal(JSON.parse(readFileSync(healthPath(data), "utf8")).pid, 3000, `over ${JSON.stringify(bad)}`);
  }
});
