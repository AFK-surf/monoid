import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { TEST_CONNECTIONS } from "./relay-limit.ts";

const upgrade = { upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" };

async function openRelay(h: Awaited<ReturnType<typeof harness>>) {
  const response = await h.fetch("/relay", { headers: upgrade });
  if (response.status === 101) response.webSocket!.accept();
  return response;
}

test("RelayBudget detects a process restart when accepts drop even if bytes and frames exceed prior seen", async () => {
  const h = await harness({ noGoogle: true });
  try {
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
  } finally {
    await h.close();
  }
});

test("RelayBudget drops stale pending dials on process restart so fresh connections reach full capacity", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));

    // Advance accepts to 2, close both connections, and poll so q.seen records accepts=2 and pending is empty.
    const warmup = [await openRelay(h), await openRelay(h)];
    for (const r of warmup) {
      assert.equal(r.status, 101);
      r.webSocket!.close();
    }
    await relay.disconnected(2);
    await budget.poll();

    // Admit one connection anchored at accepts=2, then restart the process directly (accepts drops back to 0).
    const beforeRestart = await openRelay(h);
    assert.equal(beforeRestart.status, 101);
    await relay.stopProcess();
    await relay.startIdle();

    // Fresh process must admit all TEST_CONNECTIONS without stale pending dials causing spurious 429s.
    const opened: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
    for (let i = 0; i < TEST_CONNECTIONS; i++) {
      const response = await openRelay(h);
      assert.equal(response.status, 101, `connection ${i + 1} of ${TEST_CONNECTIONS} should be admitted`);
      opened.push(response.webSocket!);
    }
    assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);
    for (const socket of opened) socket.close();
  } finally {
    await h.close();
  }
});

test("RelayBudget drops stale pending dials when a running process stops, preventing alarm loops and spurious 429s", async () => {
  const h = await harness({ noGoogle: true });
  try {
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

    // Admit a connection anchored at accepts=2, then stop the running process.
    const beforeStop = await openRelay(h);
    assert.equal(beforeStop.status, 101);
    await relay.stopProcess();

    // Polling observes the stopped container and clears stale pending dials and alarm.
    await budget.poll();
    assert.equal(await budget.alarmAt(), null);

    // If the container wakes idle and a metrics scrape fails, stale pending dials must not reschedule alarms.
    await relay.startIdle();
    await relay.failReads(1);
    await budget.poll();
    assert.equal(await budget.alarmAt(), null);

    // Fresh connections must still reach full TEST_CONNECTIONS capacity.
    const opened: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>[] = [];
    for (let i = 0; i < TEST_CONNECTIONS; i++) {
      const response = await openRelay(h);
      assert.equal(response.status, 101, `connection ${i + 1} of ${TEST_CONNECTIONS} should be admitted`);
      opened.push(response.webSocket!);
    }
    assert.equal((await h.fetch("/relay", { headers: upgrade })).status, 429);
    for (const socket of opened) socket.close();
  } finally {
    await h.close();
  }
});

test("RelayBudget keeps cold-start pending dials while stopped to enforce connection capacity", async () => {
  const h = await harness({ noGoogle: true });
  try {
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
  } finally {
    await h.close();
  }
});
