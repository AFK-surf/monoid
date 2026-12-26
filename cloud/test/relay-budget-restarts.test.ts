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
