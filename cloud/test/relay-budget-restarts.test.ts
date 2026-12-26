import assert from "node:assert/strict";
import test from "node:test";
import { LIMITS } from "../src/limits.ts";
import { harness } from "./harness.ts";
import { TEST_CONNECTIONS } from "./relay-limit.ts";

const upgrade = { upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" };

async function openRelay(h: Awaited<ReturnType<typeof harness>>) {
  const response = await h.fetch("/relay", { headers: upgrade });
  if (response.status === 101) response.webSocket!.accept();
  return response;
}

test("RelayBudget detects a process restart when accepts drop even if bytes and frames exceed prior seen", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));
  const mib = 1024 ** 2;

  const first = await openRelay(h);
  assert.equal(first.status, 101);
  const second = await openRelay(h);
  assert.equal(second.status, 101);
  await relay.carried(10 * mib, 100);
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 10 * mib);
  assert.equal((await budget.statistics()).frames, 100);

  // Relay process crashes and restarts between polls (no intervening stopped read), then carries more than prior baseline.
  await relay.stopProcess();
  await relay.startIdle();
  await relay.carried(15 * mib, 200);
  await budget.poll();

  const stats = await budget.statistics();
  assert.equal(stats.bytes, 25 * mib);
  assert.equal(stats.frames, 300);
  first.webSocket!.close();
  second.webSocket!.close();
});

test("RelayBudget re-anchors pending dials on restart so prior accepts do not inflate dialing and full capacity returns after DIAL_MS", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Advance accepts to 3, close all three, and poll so q.seen records accepts=3 and pending is empty.
  const warmup = [await openRelay(h), await openRelay(h), await openRelay(h)];
  for (const r of warmup) {
    assert.equal(r.status, 101);
    r.webSocket!.close();
  }
  await relay.disconnected(3);
  await budget.poll();

  // Admit one connection anchored at accepts=3, then restart the process directly (accepts drops back to 0).
  const beforeRestart = await openRelay(h);
  assert.equal(beforeRestart.status, 101);
  await relay.stopProcess();
  await relay.startIdle();

  // Immediately after restart (< DIAL_MS), re-anchoring holds only the 1 potentially in-flight slot instead of inflating dialing.
  const opened: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const response = await openRelay(h);
    assert.equal(response.status, 101, `connection ${i + 1} of ${TEST_CONNECTIONS - 1} should be admitted`);
    opened.push(response.webSocket!);
  }
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);

  // Once DIAL_MS (20s) passes, the unreachable pre-restart reservation expires and full capacity is available.
  await budget.advanceClock(20);
  const last = await openRelay(h);
  assert.equal(last.status, 101);
  opened.push(last.webSocket!);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);
  for (const socket of opened) socket.close();
});

test("RelayBudget retains reachable pending dials across stop until DIAL_MS expires, then clears alarms and restores capacity", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  const warmup = [await openRelay(h), await openRelay(h)];
  for (const r of warmup) {
    assert.equal(r.status, 101);
    r.webSocket!.close();
  }
  await relay.disconnected(2);
  await budget.poll();

  // Admit a connection anchored at accepts=2, then stop the running process before any poll sees it.
  const beforeStop = await openRelay(h);
  assert.equal(beforeStop.status, 101);
  await relay.stopProcess();

  // Within DIAL_MS, a stopped poll keeps a follow-up alarm in case the admitted dial still wakes the container.
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null);

  // Past DIAL_MS (20s), the stopped poll clears the expired reservation and stops alarms cleanly.
  await budget.advanceClock(20);
  await budget.poll();
  assert.equal(await budget.alarmAt(), null);

  // If the container later wakes idle and a metrics scrape fails, no alarm loops are rescheduled.
  await relay.startIdle();
  await relay.failReads(1);
  await budget.poll();
  assert.equal(await budget.alarmAt(), null);

  // Fresh connections reach full TEST_CONNECTIONS capacity.
  const opened: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS; i++) {
    const response = await openRelay(h);
    assert.equal(response.status, 101, `connection ${i + 1} of ${TEST_CONNECTIONS} should be admitted`);
    opened.push(response.webSocket!);
  }
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);
  for (const socket of opened) socket.close();
});

test("RelayBudget keeps cold-start pending dials while stopped to enforce connection capacity", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  await relay.stopProcess();
  await budget.poll();
  await relay.hold();

  const asked = Array.from({ length: TEST_CONNECTIONS + 1 }, () => h.fetch("/relay", { headers: upgrade }));
  await relay.arrived(TEST_CONNECTIONS);
  await relay.release();
  const responses = await Promise.all(asked);

  assert.equal(responses.filter((r) => r.status === 101).length, TEST_CONNECTIONS);
  assert.equal(responses.filter((r) => r.status === 429).length, 1);
  for (const response of responses) {
    response.webSocket?.accept();
    response.webSocket?.close();
  }
});

test("first scheduled alarm scrape failure at 60s keeps budget monitoring active until traffic hits the daily cap", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // First admission leaves q.seen at 0/0 and schedules the first alarm for 60s later.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  const closed = new Promise<number>((resolve) => first.webSocket!.addEventListener("close", (e) => resolve(e.code), { once: true }));
  assert.notEqual(await budget.alarmAt(), null);

  // Advance virtual clock to the real 60s first-alarm point (> DIAL_MS=20s) and fail the scrape.
  await budget.advanceClock(60);
  await relay.failReads(1);
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "failed first alarm at 60s must keep monitoring scheduled");
  assert.equal(await relay.destroyCount(), 0);

  // Next 60s scrape succeeds after traffic crosses the daily cap and destroys the relay.
  await budget.advanceClock(60);
  await relay.carried(LIMITS.bytesPerDay);
  await budget.poll();
  assert.equal(await relay.destroyCount(), 1);
  assert.equal(await closed, 1012);
  assert.equal(await budget.alarmAt(), null);
});

for (const mode of ["direct-restart", "stop-poll-restart"] as const) {
  test(`admitted-not-yet-forwarded dial across ${mode} cannot exceed connection capacity`, async (t) => {
    const h = await harness({ noGoogle: true });
    t.after(async () => {
      await h.close();
    });
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));

    // Warm up the first process so q.seen records accepts=2 and pending is empty.
    const warmup = [await openRelay(h), await openRelay(h)];
    for (const r of warmup) {
      assert.equal(r.status, 101);
      r.webSocket!.close();
    }
    await relay.disconnected(2);
    await budget.poll();

    // Hold upgrades in the admitted-not-yet-accepted gap before stopping/restarting the process.
    await relay.hold();
    const inFlight = h.fetch("/relay", { headers: upgrade });
    await relay.arrived(1);

    await relay.stopProcess();
    if (mode === "stop-poll-restart") await budget.poll();
    await relay.startIdle();

    // Fill the remaining TEST_CONNECTIONS - 1 slots on the restarted process while inFlight is still held.
    const rest: Promise<Awaited<ReturnType<typeof h.fetch>>>[] = [];
    for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
      rest.push(h.fetch("/relay", { headers: upgrade }));
      await relay.arrived(i + 2);
    }

    // One more connection must be refused (429) rather than exceeding TEST_CONNECTIONS once inFlight arrives.
    const overflow = h.fetch("/relay", { headers: upgrade });
    await Promise.race([overflow, relay.arrived(TEST_CONNECTIONS + 1)]);
    await relay.release();

    const [firstRes, ...otherRes] = await Promise.all([inFlight, ...rest, overflow]);
    const all = [firstRes, ...otherRes];
    assert.equal(firstRes.status, 101, "in-flight admitted dial reaches the restarted process");
    assert.equal(all.filter((r) => r.status === 101).length, TEST_CONNECTIONS);
    assert.equal(all.filter((r) => r.status === 429).length, 1);
    for (const response of all) {
      response.webSocket?.accept();
      response.webSocket?.close();
    }
  });
}

test("scrape failure at full confirmed load refuses new admissions without double-counting pending dials", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Fill to full capacity and confirm via poll so pending is cleared and q.seen holds TEST_CONNECTIONS open.
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS; i++) {
    const response = await openRelay(h);
    assert.equal(response.status, 101);
    sockets.push(response.webSocket!);
  }
  await budget.poll();

  // A transient scrape error at full load must still refuse new admissions.
  await relay.failReads(1);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);

  // Close one connection and confirm TEST_CONNECTIONS - 1 open, then fail two scrapes:
  // exactly one new connection is admitted and the next is refused (no double-counting).
  sockets.pop()!.close();
  await relay.disconnected(1);
  await budget.poll();

  await relay.failReads(2);
  const admitted = await openRelay(h);
  assert.equal(admitted.status, 101);
  sockets.push(admitted.webSocket!);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);

  // Close two connections, confirm TEST_CONNECTIONS - 2 open, open one normally (leaving 1 pending anchored at seen.accepts),
  // then fail two scrapes: the final slot is still admitted without double-counting and the next overflows with 429.
  sockets.pop()!.close();
  sockets.pop()!.close();
  await relay.disconnected(3);
  await budget.poll();

  const oneMore = await openRelay(h);
  assert.equal(oneMore.status, 101);
  sockets.push(oneMore.webSocket!);

  await relay.failReads(2);
  const finalSlot = await openRelay(h);
  assert.equal(finalSlot.status, 101);
  sockets.push(finalSlot.webSocket!);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);

  for (const socket of sockets) socket.close();
});

async function recreateBudget(budgets: any, prior: any) {
  const beforeId = await prior.instanceId();
  await prior.evict().catch(() => {});
  const fresh = budgets.get(budgets.idFromName("primary"));
  const afterId = await fresh.instanceId();
  assert.ok(afterId > beforeId, `expected fresh RelayBudget DO instance (${afterId} > ${beforeId})`);
  return fresh;
}

test("RelayBudget preserves unconfirmed reservations and retry alarm across DO eviction/recreation", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  let budget = budgets.get(budgets.idFromName("primary"));

  // 1. First admission leaves q.seen at 0/0; recreate the DO instance (preserving storage), then fail the 60s poll.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  const closed = new Promise<number>((resolve) => first.webSocket!.addEventListener("close", (e) => resolve(e.code), { once: true }));
  assert.notEqual(await budget.alarmAt(), null);

  budget = await recreateBudget(budgets, budget);
  await budget.advanceClock(60);
  await relay.failReads(1);
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "failed 60s poll after DO recreation must keep monitoring alarm scheduled");

  // Confirm next successful poll after crossing daily cap destroys the relay.
  await budget.advanceClock(60);
  await relay.carried(LIMITS.bytesPerDay);
  await budget.poll();
  assert.equal(await relay.destroyCount(), 1);
  assert.equal(await closed, 1012);
});

test("RelayBudget enforces capacity for pending dials across DO eviction/recreation", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  let budget = budgets.get(budgets.idFromName("primary"));

  // Fill to TEST_CONNECTIONS - 1 and confirm via poll.
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const response = await openRelay(h);
    assert.equal(response.status, 101);
    sockets.push(response.webSocket!);
  }
  await budget.poll();

  // Hold the TEST_CONNECTIONS-th dial in flight, then recreate the RelayBudget DO instance before it reaches Relay.
  await relay.hold();
  const inFlight = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(1);

  budget = await recreateBudget(budgets, budget);

  // While the pending dial is still in flight, a fresh DO instance must refuse TEST_CONNECTIONS + 1.
  const overflowPromise = h.fetch("/relay", { headers: upgrade });
  await Promise.race([overflowPromise, relay.arrived(2)]);
  await relay.release();

  const [heldRes, overflow] = await Promise.all([inFlight, overflowPromise]);
  assert.equal(overflow.status, 429, "recreated RelayBudget DO must not admit past cap while a dial is pending");
  assert.equal(heldRes.status, 101);
  heldRes.webSocket!.accept();
  sockets.push(heldRes.webSocket!);
  for (const socket of sockets) socket.close();
});

test("RelayBudget retains unconfirmed reservations past the 20s DIAL_MS boundary when scrapes fail, clearing only on confirmed sample or stop", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  let budget = budgets.get(budgets.idFromName("primary"));

  // Confirm TEST_CONNECTIONS - 1 open connections via poll.
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const response = await openRelay(h);
    assert.equal(response.status, 101);
    sockets.push(response.webSocket!);
  }
  await budget.poll();

  // Admit the TEST_CONNECTIONS-th connection (succeeds on Relay) without any subsequent successful poll.
  const last = await openRelay(h);
  assert.equal(last.status, 101);
  sockets.push(last.webSocket!);

  // Advance >= 20s (past DIAL_MS) and fail scrapes without DO recreation first, then across DO recreation too.
  await budget.advanceClock(25);
  await relay.failReads(2);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "failed scrape at >=20s must not drop unconfirmed reservation and admit past cap");
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "failed alarm at >=20s must stay scheduled while reservation is unconfirmed");

  // Recreate DO while still past DIAL_MS and fail scrape again: reservation must still hold.
  budget = await recreateBudget(budgets, budget);
  await relay.failReads(1);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "recreated DO with failed scrape at >=20s must retain unconfirmed reservation");

  // Once a confirmed sample succeeds after closing a socket, the slot is released cleanly.
  sockets.pop()!.close();
  await relay.disconnected(1);
  await budget.poll();
  const replacement = await openRelay(h);
  assert.equal(replacement.status, 101);
  sockets.push(replacement.webSocket!);
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);

  // Explicit stop clears expired reservations past DIAL_MS and restores full capacity.
  for (const socket of sockets) socket.close();
  await relay.stopProcess();
  await budget.advanceClock(25);
  await budget.poll();
  assert.equal(await budget.alarmAt(), null);
  const reopened = await openRelay(h);
  assert.equal(reopened.status, 101);
  reopened.webSocket!.close();
});

test("RelayBudget reconciles older reservation before pruning on restart so newer in-flight dial keeps alarm and enforces cap", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Establish confirmed counters 2/2.
  for (let i = 0; i < 2; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    r.webSocket!.close();
  }
  await relay.disconnected(2);
  await budget.poll();

  // Grant A at t=39s and B at t=49s (both admitted and not yet forwarded to Relay).
  await budget.advanceClock(39);
  assert.equal(await budget.admit(), null);
  await budget.advanceClock(10);
  assert.equal(await budget.admit(), null);

  // At t=50s the relay restarts; A connects on the new process and closes (1/1), while B stays in flight.
  await budget.advanceClock(1);
  await relay.stopProcess();
  await relay.startIdle();
  const aOnNew = await relay.fetch("http://relay/relay", { headers: upgrade });
  assert.equal(aOnNew.status, 101);
  aOnNew.webSocket!.accept();
  aOnNew.webSocket!.close();
  await relay.disconnected(1);

  // At t=60s (A is 21s old, B is 11s old), poll reads 1/1.
  // A's accept must reconcile against A (not B), so B remains dialing (alarm stays set and cap holds).
  await budget.advanceClock(10);
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "poll after restart must keep alarm scheduled while newer dial B is in flight");

  // With B still in flight, opening TEST_CONNECTIONS - 1 connections must fill capacity so the next dial is refused.
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets.push(r.webSocket!);
  }
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "in-flight B across restart must prevent exceeding cap");
  for (const socket of sockets) socket.close();
});

test("RelayBudget reconciles older reservation before pruning on poll recovery after a failed scrape", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));

  // Confirm TEST_CONNECTIONS - 2 open connections.
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 2; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets.push(r.webSocket!);
  }
  await budget.poll();

  // Grant A at t=0s (connects on Relay -> accepts = TEST_CONNECTIONS - 1) without polling.
  const aRes = await openRelay(h);
  assert.equal(aRes.status, 101);
  sockets.push(aRes.webSocket!);

  // At t=25s scrape fails; grant B (held in flight on Relay -> accepts stays TEST_CONNECTIONS - 1).
  await budget.advanceClock(25);
  await relay.failReads(1);
  await relay.hold();
  const bPromise = h.fetch("/relay", { headers: upgrade });
  await relay.arrived(1);

  // At t=26s scrape recovers reading TEST_CONNECTIONS - 1.
  // A (26s old) must consume the +1 accept delta before expiring so in-flight B blocks C at cap.
  await budget.advanceClock(1);
  const cPromise = h.fetch("/relay", { headers: upgrade });
  await Promise.race([cPromise, relay.arrived(2)]);
  await relay.release();

  const [bRes, cRes] = await Promise.all([bPromise, cPromise]);
  assert.equal(cRes.status, 429, "poll recovery after failed scrape must reconcile A before pruning so in-flight B blocks C");
  assert.equal(bRes.status, 101);
  bRes.webSocket!.accept();
  sockets.push(bRes.webSocket!);
  for (const socket of sockets) socket.close();
});

test("RelayBudget keeps a new UTC day's dial admitted while destroy() is in flight", async (t) => {
  const h = await harness({ noGoogle: true });
  t.after(async () => {
    await h.close();
  });
  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  let budget = budgets.get(budgets.idFromName("primary"));

  // Exhaust today's budget while a connection is open, then hold destroy() in flight.
  const first = await openRelay(h);
  assert.equal(first.status, 101);
  await budget.exhaustBudget();
  await relay.holdDestroy();

  const destroyPoll = budget.poll();
  await relay.destroyArrived();

  // Roll UTC midnight while destroy() is suspended and admit a new day's dial B.
  await budget.advanceClock(86_400);
  assert.equal(await budget.admit(), null, "new UTC day must admit dial B while yesterday's destroy() is in flight");
  assert.equal((await budget.statistics()).pending.length, 1);

  await relay.releaseDestroy();
  await destroyPoll;
  first.webSocket!.close();

  // Dial B must survive in persisted pending (even across DO eviction) and keep a failed poll rescheduling.
  assert.equal((await budget.statistics()).pending.length, 1, "post-destroy cleanup must not wipe new-day dial B");
  budget = await recreateBudget(budgets, budget);
  assert.equal((await budget.statistics()).pending.length, 1, "new-day dial B must remain persisted after DO recreation");

  await relay.startIdle();
  await relay.failReads(1);
  await budget.poll();
  assert.notEqual(await budget.alarmAt(), null, "failed poll must still reschedule while new-day dial B is in flight");

  // With B still in flight, opening TEST_CONNECTIONS - 1 connections fills capacity so the next dial is refused.
  await relay.stopProcess();
  await relay.startIdle();
  const sockets: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
  for (let i = 0; i < TEST_CONNECTIONS - 1; i++) {
    const r = await openRelay(h);
    assert.equal(r.status, 101);
    sockets.push(r.webSocket!);
  }
  assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429, "in-flight dial B must count toward capacity");
  for (const socket of sockets) socket.close();
});
