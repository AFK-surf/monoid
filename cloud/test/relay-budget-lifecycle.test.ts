import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { TEST_CONNECTIONS } from "./relay-limit.ts";
import { LIMITS } from "../src/limits.ts";

const upgrade = { upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" };
const MIB = 1024 ** 2;

async function openRelay(h: Awaited<ReturnType<typeof harness>>) {
  const response = await h.fetch("/relay", { headers: upgrade });
  if (response.status === 101) response.webSocket!.accept();
  return response;
}

/** Forces workerd to evict and recreate the RelayBudget DO instance while keeping KV storage and alarms intact. */
async function recreateBudget(budgets: any, budget: any) {
  const beforeId = await budget.instanceId();
  await budget.evict().catch(() => {});
  const next = budgets.get(budgets.idFromName("primary"));
  const afterId = await next.instanceId();
  assert.ok(afterId > beforeId, `expected fresh DO instance (${afterId} > ${beforeId})`);
  return next;
}

test("cross-midnight destroy() with in-flight dial B resets process baseline without wiping B or undercounting new process", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Day D: establish 15,160 MiB used before a restart, then 200 MiB / 200k frames / 1 accept on the last process.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  await relay.carried(15_160 * MIB, 100_000);
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 15_160 * MIB);

  first.webSocket!.close();
  await relay.stopProcess();
  await budget.poll();

  const second = await openRelay(h);
  assert.equal(second.status, 101);
  await relay.carried(200 * MIB, 200_000);

  // Exhaust Day D (15,160 + 200 = 15,360 MiB) and pause destroy() in flight.
  await relay.slowDestroy(true);
  const pollDestroy = budget.poll();
  await relay.waitDestroyStarted();

  // Cross UTC midnight to Day D+1 while destroy() is still in flight, and admit dial B (held before reaching Relay).
  await budget.advanceClock(86_400);
  await relay.hold();
  const bPromise = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(1);

  // Complete yesterday's destroy() (zeroing the old container's counters), then let B connect to the new process.
  await relay.releaseDestroy();
  await pollDestroy;
  await relay.release();

  const bRes = await bPromise;
  assert.equal(bRes.status, 101);
  bRes.webSocket!.accept();

  // Even across DO eviction and a failed scrape right after destroy(), B's persisted reservation keeps monitoring armed.
  const freshBudget = await recreateBudget(budgets, budget);
  await relay.failReads(1);
  await freshBudget.poll();
  assert.notEqual(await freshBudget.alarmAt(), null, "dial B admitted during destroy() must survive eviction and keep monitoring armed");

  // New process carries 300 MiB / 300k frames (all 4 counters >= destroyed process's 200 MiB / 200k / 1 / 0).
  // Must count full 300 MiB (not 300 - 200 = 100 MiB) and shut off accurately at 15,360 MiB.
  await relay.carried(300 * MIB, 300_000);
  await freshBudget.poll();
  const after300 = await freshBudget.statistics();
  assert.equal(after300.bytes, 300 * MIB, "new process traffic after cross-midnight destroy() must not subtract dead process baseline");
  assert.equal(after300.frames, 300_000);
  assert.equal((await freshBudget.standing()).exhausted, false);

  await relay.carried(15_060 * MIB, 0);
  await freshBudget.poll();
  assert.equal((await freshBudget.standing()).exhausted, true, "Day D+1 must exhaust at 15,360 MiB (300 + 15,060)");
  assert.equal(await relay.destroyCount(), 2);
});

test("cross-midnight destroy() whose process already stopped and restarted does not clobber the new process's seen baseline", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  const first = await openRelay(h);
  assert.equal(first.status, 101);
  await relay.carried(LIMITS.bytesPerDay, 10_000);

  // Exhaust Day D and pause destroy() in flight.
  await relay.slowDestroy(false);
  const pollDestroy = budget.poll();
  await relay.waitDestroyStarted();

  // Suppose the container already stopped, clock crossed midnight, and a fresh Day D+1 process carried 50 MiB
  // (already observed by a poll) before the slow destroy() RPC reply finally returns.
  await relay.stopProcess();
  await budget.advanceClock(86_400);
  const bRes = await openRelay(h);
  assert.equal(bRes.status, 101);
  await relay.carried(50 * MIB, 500);
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 50 * MIB);

  // When yesterday's destroy() reply returns, processGen already advanced, so it must NOT reset seen and double-count 50 MiB.
  await relay.releaseDestroy();
  await pollDestroy;
  await relay.startIdle();
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 50 * MIB, "late destroy() reply must not clobber newer process baseline and double-count 50 MiB");
  bRes.webSocket!.close();
});

test("cross-midnight without destroy() keeps live process baseline so yesterday's cumulative counters are not double-counted", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  const conn = await openRelay(h);
  assert.equal(conn.status, 101);
  await relay.carried(1_000 * MIB, 10_000);
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 1_000 * MIB);

  // Cross UTC midnight with the same process still running and carrying 50 MiB more.
  await budget.advanceClock(86_400);
  await relay.carried(50 * MIB, 500);
  await budget.poll();
  const nextDay = await budget.statistics();
  assert.equal(nextDay.bytes, 50 * MIB, "live process crossing midnight must bill only post-midnight delta");
  assert.equal(nextDay.frames, 500);
  conn.webSocket!.close();
});

test("RelayBudget detects a process restart when accepts drop even if bytes and frames exceed prior seen", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets.push(r.webSocket!);
  }
  await relay.carried(100 * MIB, 500);
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 100 * MIB);
  for (const s of sockets) s.close();

  // Process restarts before any poll observes stopped, and immediately carries MORE bytes & frames with fewer accepts.
  await relay.stopProcess();
  await relay.startIdle();
  const after = await relay.fetch("http://relay/relay", { headers: upgrade });
  assert.equal(after.status, 101);
  after.webSocket!.accept();
  await relay.carried(150 * MIB, 800);
  await budget.poll();

  const stats = await budget.statistics();
  assert.equal(stats.bytes, 250 * MIB, "accepts drop must trigger restart detection and count full 150 MiB");
  assert.equal(stats.frames, 1300);
  after.webSocket!.close();
});

test("RelayBudget preserves unconfirmed reservations, retry alarm, and cap across DO eviction/recreation", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  let budget = budgets.get(budgets.idFromName("primary"));

  // 1. First admission on 0/0 followed by DO eviction and failed 60 s alarm must keep retry alarm scheduled.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  budget = await recreateBudget(budgets, budget);

  await budget.advanceClock(60);
  await relay.failReads(1);
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "recreated DO must keep retry alarm across failed 60 s first poll");

  await relay.carried(LIMITS.bytesPerDay, 100);
  await budget.poll();
  assert.equal(await relay.destroyCount(), 1);
  first.webSocket!.close();

  // 2. Pending dial in flight across DO eviction must still count toward TEST_CONNECTIONS cap.
  await budget.advanceClock(86_400);
  await relay.stopProcess();
  await budget.poll();

  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets.push(r.webSocket!);
  }
  await budget.poll();

  await relay.hold();
  const inFlight = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(1);

  budget = await recreateBudget(budgets, budget);
  const overflowPromise = h.fetch("/relay", { headers: upgrade });
  await Promise.race([overflowPromise, relay.arrived(2)]);
  await relay.release();

  const [heldRes, overflow] = await Promise.all([inFlight, overflowPromise]);
  assert.equal(overflow.status, 429, "recreated DO must not admit past cap while a dial is pending");
  assert.equal(heldRes.status, 101);
  heldRes.webSocket!.accept();
  sockets.push(heldRes.webSocket!);
  for (const s of sockets) s.close();
});

test("RelayBudget retains unconfirmed reservations past 20s DIAL_MS on scrape errors and enforces full-load cap without double counting", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  let budget = budgets.get(budgets.idFromName("primary"));

  // Fill to TEST_CONNECTIONS - 1 and confirm.
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets.push(r.webSocket!);
  }
  await budget.poll();

  // Admit TEST_CONNECTIONS-th connection (unconfirmed by poll), advance >= 20s, and fail scrapes.
  const last = await openRelay(h);
  assert.equal(last.status, 101);
  sockets.push(last.webSocket!);

  await budget.advanceClock(25);
  await relay.failReads(2);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "failed scrape at >=20s must not drop unconfirmed reservation");
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "failed alarm at >=20s must stay scheduled while reservation is unconfirmed");

  // Recreate DO past DIAL_MS and fail scrape again: reservation still holds.
  budget = await recreateBudget(budgets, budget);
  await relay.failReads(1);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "recreated DO past 20s with failed scrape must retain reservation");

  // Confirmed sample after closing one socket releases slot cleanly; full confirmed load + scrape error refuses without double counting.
  sockets.pop()!.close();
  await relay.disconnected(1);
  await budget.poll();
  const replacement = await openRelay(h);
  assert.equal(replacement.status, 101);
  sockets.push(replacement.webSocket!);
  await budget.poll();
  await relay.failReads(1);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "scrape failure at full confirmed load must refuse");

  // Explicit stop clears expired reservations past DIAL_MS and restores capacity.
  for (const s of sockets) s.close();
  await relay.stopProcess();
  await budget.advanceClock(25);
  await budget.poll();
  assert.equal(await budget.alarmAt(), null);
  const reopened = await openRelay(h);
  assert.equal(reopened.status, 101);
  reopened.webSocket!.close();
});

test("RelayBudget reconciles older reservation before pruning on restart and failed-poll recovery", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // 1. Restart sequence: confirmed 2/2 -> grant A at t=39s, B at t=49s -> restart at t=50s, A connects & closes (1/1)
  //    while B is in flight -> poll at t=60s (A 21s old, B 11s old) must keep alarm and enforce cap.
  for (let i = 0; i < 2; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    r.webSocket!.close();
  }
  await relay.disconnected(2);
  await budget.poll();

  await budget.advanceClock(39);
  assert.equal(await budget.admit(), null);
  await budget.advanceClock(10);
  assert.equal(await budget.admit(), null);

  await budget.advanceClock(1);
  await relay.stopProcess();
  await relay.startIdle();
  const aOnNew = await relay.fetch("http://relay/relay", { headers: upgrade });
  assert.equal(aOnNew.status, 101);
  aOnNew.webSocket!.accept();
  aOnNew.webSocket!.close();
  await relay.disconnected(1);

  await budget.advanceClock(10);
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "restart poll must keep alarm scheduled while newer dial B is in flight");

  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets.push(r.webSocket!);
  }
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "in-flight B across restart must enforce cap");
  for (const s of sockets) s.close();

  // 2. Failed-poll recovery sequence: confirmed TEST_CONNECTIONS - 2 -> grant A at t=0s (connects) ->
  //    at t=25s scrape fails and grant B (held in flight) -> at t=26s scrape recovers; C must be refused (429).
  await relay.stopProcess();
  await budget.advanceClock(25);
  await budget.poll();

  const sockets2: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 2; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets2.push(r.webSocket!);
  }
  await budget.poll();

  const aRes = await openRelay(h);
  assert.equal(aRes.status, 101);
  sockets2.push(aRes.webSocket!);

  await budget.advanceClock(25);
  await relay.failReads(1);
  await relay.hold();
  const bPromise = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(1);

  await budget.advanceClock(1);
  const cPromise = h.fetch("/relay", { headers: upgrade });
  await Promise.race([cPromise, relay.arrived(2)]);
  await relay.release();

  const [bRes, cRes] = await Promise.all([bPromise, cPromise]);
  assert.equal(cRes.status, 429, "failed-poll recovery must reconcile A before pruning so in-flight B blocks C");
  assert.equal(bRes.status, 101);
  bRes.webSocket!.accept();
  sockets2.push(bRes.webSocket!);
  for (const s of sockets2) s.close();
});

test("scraping stopped while a dial is still pending keeps the alarm scheduled", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Start and stop the relay container, then admit dial B at t=59.9s before it reaches the container.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  first.webSocket!.close();
  await relay.stopProcess();
  await budget.advanceClock(59.9);

  await relay.hold();
  const bPromise = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(1);

  // At t=60s the alarm scrapes stopped while B is still pending (0.1s < DIAL_MS).
  await budget.advanceClock(0.1);
  await budget.poll();
  assert.equal((await budget.statistics()).pending.length, 1, "pending dial B must remain tracked");
  assert.notEqual(await budget.alarmAt(), null, "scraping stopped while dialing > 0 must reschedule the alarm");

  // Once B connects and boots a new relay process, monitoring must remain active and stop at daily quota.
  await relay.release();
  const bRes = await bPromise;
  assert.equal(bRes.status, 101);
  bRes.webSocket!.accept();
  await relay.carried(LIMITS.bytesPerDay, 100);
  await budget.poll();
  assert.equal((await budget.standing()).exhausted, true);
  assert.equal(await relay.destroyCount(), 1);
  bRes.webSocket!.close();

  // If a pending dial never reaches a stopped container, the follow-up poll past DIAL_MS clears both pending and alarm.
  await budget.advanceClock(86_400);
  await relay.stopProcess();
  assert.equal(await budget.admit(), null);
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "fresh unconfirmed dial keeps alarm armed when scraping stopped");
  await budget.advanceClock(60);
  await budget.poll();
  assert.equal((await budget.statistics()).pending.length, 0);
  assert.equal(await budget.alarmAt(), null, "expired dial on stopped container clears alarm");
});

test("destroy() settles confirmed accepts while retaining unconfirmed in-flight dials and keeping the alarm scheduled", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Establish 1 confirmed connection and 15,350 MiB used on Day D, then advance to 23:59:58.9 UTC.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  await relay.carried(LIMITS.bytesPerDay - 10 * MIB, 100);
  await budget.poll();
  const nowSec = await budget.advanceClock(0);
  const toMidnight = 86_400 - (nowSec % 86_400);
  await budget.advanceClock(toMidnight - 1.1);

  // Admit A2 and B before shutdown: A2 reaches the old relay (confirmed accept), while B stays in transit.
  await relay.hold();
  const a2Promise = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(1);
  const bPromise = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(2);
  await relay.releaseOne();
  const a2Res = await a2Promise;
  assert.equal(a2Res.status, 101);
  a2Res.webSocket!.accept();

  // Exhaust Day D quota at 23:59:59 and destroy the old process while B is still in transit.
  await relay.carried(10 * MIB, 100);
  await budget.advanceClock(0.1);
  await relay.slowDestroy(true);
  const pollDestroy = budget.poll();
  await relay.waitDestroyStarted();
  await relay.releaseDestroy();
  await pollDestroy;

  // Confirmed A2 must be settled, unconfirmed B must survive in pending, and alarm must stay scheduled.
  assert.equal((await budget.statistics()).pending.length, 1, "destroy() must settle confirmed A2 and retain unconfirmed dial B");
  assert.notEqual(await budget.alarmAt(), null, "destroy() must keep the alarm scheduled while dial B remains pending");

  // Cross midnight to 00:00:00.1: at most TEST_CONNECTIONS - 1 additional dials may be admitted while B is pending.
  await budget.advanceClock(1.1);
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  const nextDayPromises: ReturnType<typeof h.fetch>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    nextDayPromises.push(h.fetch("/relay", { headers: upgrade }));
  }
  await relay.arrived(TEST_CONNECTIONS);
  const overflow = await h.fetch("/relay", { headers: upgrade });
  assert.equal(overflow.status, 429, "retaining pre-destroy dial B must prevent admitting TEST_CONNECTIONS + 1 total connections");

  await relay.release();
  const bRes = await bPromise;
  assert.equal(bRes.status, 101);
  bRes.webSocket!.accept();
  sockets.push(bRes.webSocket!);
  for (const r of await Promise.all(nextDayPromises)) {
    assert.equal(r.status, 101);
    r.webSocket!.accept();
    sockets.push(r.webSocket!);
  }
  for (const s of sockets) s.close();
  first.webSocket!.close();
  a2Res.webSocket!.close();
});

test("stale pre-destroy scrape resolving after destroy() is discarded instead of charging yesterday's 15 GiB to the new day", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Day D carries full daily quota (15 GiB) and triggers destroy(), paused before finishing.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  await relay.carried(LIMITS.bytesPerDay, 100_000);
  await relay.slowDestroy(true);
  const pollDestroy = budget.poll();
  await relay.waitDestroyStarted();

  // Cross UTC midnight to Day D+1 and start a concurrent admit() whose scrape captures the old 15 GiB process.
  await budget.advanceClock(86_400);
  await relay.slowRead();
  const bPromise = h.fetch("/relay", { headers: upgrade });
  await relay.waitSlowReadStarted();

  // Finish yesterday's destroy() (zeroing counters and resetting baseline to 0), then let the stale 15 GiB scrape return.
  await relay.releaseDestroy();
  await pollDestroy;
  await relay.releaseRead();

  const bRes = await bPromise;
  assert.equal(bRes.status, 101, "stale pre-destroy 15 GiB scrape must not exhaust Day D+1 or refuse dial B");
  bRes.webSocket!.accept();
  const afterStale = await budget.statistics();
  assert.equal(afterStale.bytes, 0, "stale pre-destroy scrape must not charge yesterday's 15 GiB to Day D+1");
  assert.equal(afterStale.frames, 0, "stale pre-destroy scrape must not charge yesterday's frames to Day D+1");
  assert.equal((await budget.standing()).exhausted, false);

  // Subsequent Day D+1 traffic on the fresh process is billed accurately from 0.
  await relay.carried(100 * MIB, 500);
  await budget.poll();
  const nextStats = await budget.statistics();
  assert.equal(nextStats.bytes, 100 * MIB);
  assert.equal(nextStats.frames, 500);
  assert.equal((await budget.standing()).exhausted, false);
  bRes.webSocket!.close();
  first.webSocket!.close();
});
