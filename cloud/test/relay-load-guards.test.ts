// Real Miniflare regression tests for RelayLoad, sampleOwnRelay, and RelayBudget:
// invalid/partial scrape rejection on both stats and budget paths, malformed probe filtering,
// post-commit official-relay cache updates, and alarm resilience on Directory.tellAdmins failure.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { evaluateRelayQuarantine, QUARANTINE_GRACE_SEC, QUARANTINE_SILENT_SEC } from "../src/relay-registry.ts";

const EVERY_MINUTE_ONLY = new Date(Date.UTC(2026, 0, 1, 0, 1));
const UPGRADE = { upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" };

function fullMetrics(
  counts: Partial<
    Record<
      | "bytes_sent"
      | "bytes_recv"
      | "send_packets_sent"
      | "send_packets_recv"
      | "other_packets_sent"
      | "other_packets_recv"
      | "got_ping"
      | "sent_pong"
      | "accepts"
      | "disconnects",
      number | null
    >
  >,
): string {
  const defaults: Record<string, number> = {
    bytes_sent: 0,
    bytes_recv: 0,
    send_packets_sent: 0,
    send_packets_recv: 0,
    other_packets_sent: 0,
    other_packets_recv: 0,
    got_ping: 0,
    sent_pong: 0,
    accepts: 0,
    disconnects: 0,
  };
  const lines: string[] = [];
  for (const [k, def] of Object.entries(defaults)) {
    const v = counts[k as keyof typeof counts];
    if (v === null) continue;
    lines.push(`relayserver_${k}_total ${v ?? def}`);
  }
  return `${lines.join("\n")}\n`;
}

function lastRelayMinute(batches: unknown[]): Record<string, unknown> {
  const lines = batches
    .flatMap((b) => ((b as { resourceLogs?: unknown[] }).resourceLogs ?? []) as Array<{ scopeLogs: Array<{ logRecords: Array<{ body: { stringValue?: string }; attributes: Array<{ key: string; value: Record<string, unknown> }> }> }> }>)
    .flatMap((r) => r.scopeLogs[0]!.logRecords)
    .filter((l) => l.body.stringValue === "relay minute");
  const last = lines.at(-1)!;
  return Object.fromEntries(last.attributes.map((a) => [a.key, a.value.intValue ?? a.value.doubleValue ?? a.value.boolValue ?? a.value.stringValue]));
}

test("sampleOwnRelay rejects HTML, unrelated, and partial scrapes while preserving valid zeros and stopped semantics", async () => {
  const got: unknown[] = [];
  const h = await harness({ telemetry: async (request) => (got.push(JSON.parse(await request.text())), new Response("{}")) });
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  const cron = async () => assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: EVERY_MINUTE_ONLY })).outcome, "ok");
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const dir = await h.object("DIRECTORY", "primary");
    const load = await h.object("RELAY_LOAD", "primary");

    // 1. Valid all-zero fresh relay scrape is accepted and recorded with running=true.
    await cron();
    assert.equal(lastRelayMinute(got)["log.running"], true);
    assert.equal(lastRelayMinute(got)["log.scrape_error"], undefined);
    assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 1);

    // 2. Valid scrape at 50,000 bytes / 500 frames.
    await dir.advanceClock(60);
    await relay.carried(50_000, 500);
    await cron();
    assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 2);

    // 3. Invalid scrapes (HTML, unrelated metric, partial scrape with only accepts, NaN counter) must NOT record zero samples.
    const badBodies = [
      "<html>502 Bad Gateway</html>",
      "process_cpu_seconds_total 42\n",
      "relayserver_accepts_total 5\n",
      "relayserver_bytes_sent_total 50000\nrelayserver_bytes_recv_total 0\nrelayserver_accepts_total 5\nrelayserver_disconnects_total 1\n",
      "relayserver_bytes_sent_total NaN\nrelayserver_bytes_recv_total 0\nrelayserver_send_packets_recv_total 500\nrelayserver_accepts_total 5\nrelayserver_disconnects_total 1\n",
    ];
    for (const body of badBodies) {
      await dir.advanceClock(60);
      await relay.returnMetrics(body);
      await cron();
      const rec = lastRelayMinute(got);
      assert.equal(rec["log.scrape_error"], "invalid_metrics", `expected invalid_metrics for: ${body}`);
      assert.equal(rec["log.running"], undefined);
    }
    assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 2, "bad scrapes must not insert zero samples");

    // 4. Next valid scrape (+10,000 bytes / +100 frames) counts only the delta (60,000 total today, not 50,000 + 60,000).
    await dir.advanceClock(60);
    await relay.carried(10_000, 100);
    await cron();
    assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 3);
    const today = await load.today(h.origin);
    assert.deepEqual({ bytes: today.bytes, frames: today.frames }, { bytes: 60_000, frames: 600 });

    // 5. Stopped container (metrics() === null) still reports running=false without scrape_error.
    await dir.advanceClock(60);
    await relay.stopProcess();
    await cron();
    assert.equal(lastRelayMinute(got)["log.running"], false);
    assert.equal(lastRelayMinute(got)["log.scrape_error"], undefined);
  } finally {
    await h.close();
  }
});

test("RelayBudget rejects 2xx bad/partial scrapes without resetting baseline, losing monitoring, or triggering false 429", async () => {
  const h = await harness({ noGoogle: true });
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const budget = budgets.get(budgets.idFromName("primary"));
    const gib = 1024 ** 3;

    // Relay process already carried 17 GiB before today's first read (past the 15 GiB daily cap if falsely reset to 0).
    await relay.carried(17 * gib, 1_000);
    const first = await h.fetch("/relay", { headers: UPGRADE });
    assert.equal(first.status, 101);
    const ws1 = first.webSocket!;
    ws1.accept();
    await budget.poll();
    assert.equal((await budget.statistics()).bytes, 0);
    assert.equal((await budget.statistics()).seen.bytes, 17 * gib);
    assert.notEqual(await budget.alarmAt(), null, "active connection keeps polling alarm armed");

    // 2xx HTML body, unrelated metric, and partial scrape must route through the error path (keep seen + keep alarm armed).
    for (const bad of [
      "<html>502 Bad Gateway</html>",
      "process_cpu_seconds_total 42\n",
      "relayserver_accepts_total 1\n",
    ]) {
      await relay.returnMetrics(bad);
      await budget.poll();
      const stats = await budget.statistics();
      assert.equal(stats.bytes, 0, `bad body must not add bytes: ${bad}`);
      assert.equal(stats.seen.bytes, 17 * gib, `bad body must not reset baseline seen: ${bad}`);
      assert.notEqual(await budget.alarmAt(), null, `bad body must not stop active-connection monitoring: ${bad}`);
    }

    // Subsequent valid scrape (+10 KiB) counts only 10 KiB and admits a new connection with 101 (NOT false 429).
    await relay.carried(10 * 1024, 10);
    await budget.poll();
    assert.equal((await budget.statistics()).bytes, 10 * 1024);
    const second = await h.fetch("/relay", { headers: UPGRADE });
    assert.equal(second.status, 101, "must not reject with false 429 daily cap after transient bad scrape");
    const ws2 = second.webSocket!;
    ws2.accept();
    await budget.poll();

    // Stopped container (metrics() === null) still preserves stopped-process reset semantics, and fresh all-zero process is accepted.
    ws1.close();
    ws2.close();
    await relay.stopProcess();
    await budget.poll();
    assert.deepEqual((await budget.statistics()).seen, { bytes: 0, frames: 0, accepts: 0, disconnects: 0 });
    assert.equal(await budget.alarmAt(), null, "stopped idle process stops polling");

    await relay.startIdle();
    await budget.poll();
    assert.deepEqual((await budget.statistics()).seen, { bytes: 0, frames: 0, accepts: 0, disconnects: 0 });
  } finally {
    await h.close();
  }
});

test("RelayLoad skips malformed probe elements ([null], mixed arrays) and keeps official relay cache rolled back on SQL error", async () => {
  const h = await harness();
  try {
    const load = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    const GOOD = "https://good.relay.example";
    const NULL_ONLY = "https://null-only.relay.example";
    const NULL_FIELDS = "https://null-fields.relay.example";
    const MIXED = "https://mixed.relay.example";
    const CORRUPT = "https://corrupt.relay.example";
    const okLine = {
      probe_country: "CN",
      probe_region: "",
      probe_city: "Shanghai",
      probe_asn: 4134,
      probe_network: "Chinanet",
      status: "finished",
      status_code: 200,
      rtt_avg: 25,
      loss: 0,
    };

    await load.recordProbes({ [GOOD]: [okLine] });
    await load.recordHttpProbes({ [GOOD]: [{ ...okLine, rtt_ms: 40 }] });

    // Inject corrupt JSON, [null], explicit null numeric probe fields, and mixed valid+malformed arrays directly into probes and http_probes.
    const nullFieldProbe = { probe_country: "CN", status: "finished", tcp_ms: null, status_code: null };
    const nullFieldHttpProbe = { probe_country: "CN", status: "finished", status_code: null, rtt_ms: null };
    await load.sqlRows("INSERT OR REPLACE INTO probes (relay, at, lines) VALUES (?, ?, ?)", CORRUPT, now, "{not-json");
    await load.sqlRows("INSERT OR REPLACE INTO probes (relay, at, lines) VALUES (?, ?, ?)", NULL_ONLY, now, "[null]");
    await load.sqlRows("INSERT OR REPLACE INTO probes (relay, at, lines) VALUES (?, ?, ?)", NULL_FIELDS, now, JSON.stringify([nullFieldProbe]));
    await load.sqlRows(
      "INSERT OR REPLACE INTO probes (relay, at, lines) VALUES (?, ?, ?)",
      MIXED,
      now,
      JSON.stringify([null, 42, { missing_status: true }, nullFieldProbe, okLine]),
    );
    await load.sqlRows("INSERT OR REPLACE INTO http_probes (relay, at, lines) VALUES (?, ?, ?)", NULL_ONLY, now, "[null]");
    await load.sqlRows("INSERT OR REPLACE INTO http_probes (relay, at, lines) VALUES (?, ?, ?)", NULL_FIELDS, now, JSON.stringify([nullFieldHttpProbe]));
    await load.sqlRows(
      "INSERT OR REPLACE INTO http_probes (relay, at, lines) VALUES (?, ?, ?)",
      MIXED,
      now,
      JSON.stringify([null, "bad", nullFieldHttpProbe, { ...okLine, rtt_ms: 35 }]),
    );

    const snapshot = await load.healthSnapshot([CORRUPT, NULL_ONLY, NULL_FIELDS, MIXED, GOOD]);
    assert.equal(snapshot.probes[CORRUPT], undefined);
    assert.equal(snapshot.probes[NULL_ONLY], undefined, "[null] must not produce a crashing probe entry");
    assert.equal(snapshot.httpProbes?.[NULL_ONLY], undefined, "[null] must not produce a crashing http probe entry");
    assert.equal(snapshot.probes[NULL_FIELDS], undefined, "explicit null numeric probe fields must be skipped");
    assert.equal(snapshot.httpProbes?.[NULL_FIELDS], undefined, "explicit null numeric http probe fields must be skipped");
    assert.equal(snapshot.probes[MIXED]?.lines.length, 1, "mixed array keeps only valid probe elements");
    assert.equal(snapshot.httpProbes?.[MIXED]?.lines.length, 1, "mixed http array keeps only valid probe elements");
    assert.equal(snapshot.probes[GOOD]?.lines.length, 1);

    // Downstream quarantine evaluation must succeed without throwing on any of these relays.
    const rows = [CORRUPT, NULL_ONLY, NULL_FIELDS, MIXED, GOOD].map((url) => ({
      url,
      target: null,
      added_at: now - QUARANTINE_GRACE_SEC - QUARANTINE_SILENT_SEC - 60,
      quarantined_at: null,
    }));
    assert.doesNotThrow(() => evaluateRelayQuarantine(h.origin, rows, snapshot, now));

    // view() + summarizeCnProbe must succeed on mixed arrays and omit [null]/null-field/corrupt rows.
    const views = await load.view([CORRUPT, NULL_ONLY, NULL_FIELDS, MIXED, GOOD]);
    assert.equal(views[0]?.probes, undefined);
    assert.equal(views[1]?.probes, undefined);
    assert.equal(views[2]?.probes, undefined);
    assert.equal(views[3]?.probes?.lines.length, 1);
    assert.equal(views[3]?.probes?.cn?.cn_ok, 1);
    assert.equal(views[4]?.probes?.cn?.cn_ok, 1);

    // Populate #officialRelays in DO memory before the rollback so pre-commit cache pollution would stick.
    await load.clientMetricsView();

    // Transaction rollback in recordProbes must not pollute the in-memory #officialRelays cache.
    const ROLLED_BACK = "https://rolled-back.relay.example";
    const ABORT_TX = "https://abort-tx.relay.example";
    await load.sqlRows(
      `CREATE TRIGGER test_abort_probe BEFORE INSERT ON probes WHEN NEW.relay = '${ABORT_TX}' BEGIN SELECT RAISE(ABORT, 'simulated sqlite error'); END`,
    );
    await assert.rejects(() => load.recordProbes({ [ROLLED_BACK]: [okLine], [ABORT_TX]: [okLine] }));
    await load.sqlRows("DROP TRIGGER test_abort_probe");

    // Because GOOD is in #officialRelays and ROLLED_BACK rolled back, client metrics must normalize ROLLED_BACK to "custom".
    await load.recordClientMetrics({
      metrics: { counts: {}, histograms: {} },
      dims: [
        { kind: "via", dim: "good.relay.example", samples: 1, bytes: 100, ms: 10 },
        { kind: "via", dim: "rolled-back.relay.example", samples: 1, bytes: 100, ms: 10 },
      ],
    });
    const dims = (await load.clientMetricsRows()).dims.map((r: { dim: string }) => r.dim).sort();
    assert.deepEqual(dims, ["custom", "good.relay.example"], "rolled-back relay host must not enter #officialRelays cache");
  } finally {
    await h.close();
  }
});

test("RelayLoad.alarm resolves cleanly and keeps the next refresh alarm scheduled when Directory.tellAdmins fails", async () => {
  const h = await harness();
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const load = await h.object("RELAY_LOAD", "primary");

    await load.recordClientMetrics({
      metrics: { counts: { hangs: 1 }, histograms: {} },
      dims: [{ kind: "platform", dim: "web", samples: 1, bytes: 0, ms: 0 }],
    });
    const firstAlarm = await load.hubAlarmAt();
    assert.notEqual(firstAlarm, null);

    await dir.failTellAdmins(1);
    await dir.advanceClock(120);
    await assert.doesNotReject(() => load.runHubAlarm());

    assert.equal(await dir.tellAdminsCalls(), 1, "alarm attempted Directory.tellAdmins");
    const nextAlarm = await load.hubAlarmAt();
    assert.ok(nextAlarm !== null && nextAlarm > firstAlarm!, "next refresh alarm must still be scheduled after tellAdmins error");
  } finally {
    await h.close();
  }
});

test("omitting one non-zero frame counter (complete -> missing one -> complete) does not trigger false restart on budget or stats paths", async (t) => {
  const got: unknown[] = [];
  const h = await harness({
    noGoogle: true,
    telemetry: async (request) => (got.push(JSON.parse(await request.text())), new Response("{}")),
  });
  t.after(async () => {
    await h.close();
  });
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  const cron = async () => assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: EVERY_MINUTE_ONLY })).outcome, "ok");

  const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
  const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
  const relay = relays.get(relays.idFromName("primary"));
  const budget = budgets.get(budgets.idFromName("primary"));
  const dir = await h.object("DIRECTORY", "primary");
  const load = await h.object("RELAY_LOAD", "primary");
  const gib = 1024 ** 3;

  // --- Path 1: RelayBudget usage/budget ---
  // Complete scrape #1: 17 GiB bytes_sent, 1,000 total frames (400 send_packets_sent + 600 send_packets_recv).
  const initialComplete = fullMetrics({
    bytes_sent: 17 * gib,
    bytes_recv: 1000,
    send_packets_sent: 400,
    send_packets_recv: 600,
    accepts: 1,
    disconnects: 0,
  });
  await relay.returnMetrics(initialComplete);
  const first = await h.fetch("/relay", { headers: UPGRADE });
  assert.equal(first.status, 101);
  const ws1 = first.webSocket!;
  ws1.accept();
  assert.equal((await budget.statistics()).bytes, 0);
  assert.equal((await budget.statistics()).seen.bytes, 17 * gib);
  assert.equal((await budget.statistics()).seen.frames, 1_000);

  // Partial scrape #2: omits the 400-frame send_packets_sent line (only 5 of 6 frame counters present).
  const missingOneFrame = fullMetrics({
    bytes_sent: 17 * gib,
    bytes_recv: 1000,
    send_packets_sent: null,
    send_packets_recv: 600,
    accepts: 1,
    disconnects: 0,
  });
  await relay.returnMetrics(missingOneFrame);
  await budget.poll();
  const afterMissing = await budget.statistics();
  assert.equal(afterMissing.bytes, 0, "missing one frame counter must not trigger restart reset and add 17 GiB");
  assert.equal(afterMissing.seen.bytes, 17 * gib);
  assert.equal(afterMissing.seen.frames, 1_000);
  assert.equal(await relay.destroyCount(), 0, "relay container must not be destroyed by false daily-cap exhaustion");
  assert.notEqual(await budget.alarmAt(), null, "monitoring alarm must remain armed");

  // Duplicate frame counter line is also rejected as invalid.
  await relay.returnMetrics(`${initialComplete}relayserver_send_packets_sent_total 400\n`);
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 0);
  assert.equal(await relay.destroyCount(), 0);

  // Complete scrape #3: +10 KiB bytes and +10 frames -> counts only the delta, and new connections succeed with 101.
  const nextComplete = fullMetrics({
    bytes_sent: 17 * gib + 10 * 1024,
    bytes_recv: 1500,
    send_packets_sent: 405,
    send_packets_recv: 605,
    accepts: 1,
    disconnects: 0,
  });
  await relay.returnMetrics(nextComplete);
  await budget.poll();
  assert.equal((await budget.statistics()).bytes, 10 * 1024);
  assert.equal((await budget.statistics()).frames, 10);

  await relay.returnMetrics(nextComplete);
  const second = await h.fetch("/relay", { headers: UPGRADE });
  assert.equal(second.status, 101, "new connection must not receive false 429 after transient partial scrape");
  const ws2 = second.webSocket!;
  ws2.accept();
  ws1.close();
  ws2.close();

  // --- Path 2: sampleOwnRelay / RelayLoad stats ---
  // Complete scrape #1: 50,000 bytes, 1,000 frames (400 send_packets_sent + 600 send_packets_recv).
  const statsComplete1 = fullMetrics({
    bytes_sent: 50_000,
    bytes_recv: 20_000,
    send_packets_sent: 400,
    send_packets_recv: 600,
    accepts: 2,
    disconnects: 0,
  });
  await relay.returnMetrics(statsComplete1);
  await cron();
  assert.equal(lastRelayMinute(got)["log.scrape_error"], undefined);
  assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 1);

  // Partial scrape #2: omits send_packets_sent -> rejected with invalid_metrics and no sample recorded.
  await dir.advanceClock(60);
  await relay.returnMetrics(
    fullMetrics({
      bytes_sent: 50_000,
      bytes_recv: 20_000,
      send_packets_sent: null,
      send_packets_recv: 600,
      accepts: 2,
      disconnects: 0,
    }),
  );
  await cron();
  assert.equal(lastRelayMinute(got)["log.scrape_error"], "invalid_metrics");
  assert.equal(lastRelayMinute(got)["log.running"], undefined);
  assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 1);

  // Duplicate frame counter scrape is also rejected on stats path.
  await dir.advanceClock(60);
  await relay.returnMetrics(`${statsComplete1}relayserver_send_packets_sent_total 400\n`);
  await cron();
  assert.equal(lastRelayMinute(got)["log.scrape_error"], "invalid_metrics");
  assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 1);

  // Complete scrape #3: +10,000 bytes and +100 frames -> today counts only the 10,000 / 100 delta.
  await dir.advanceClock(60);
  await relay.returnMetrics(
    fullMetrics({
      bytes_sent: 60_000,
      bytes_recv: 25_000,
      send_packets_sent: 450,
      send_packets_recv: 650,
      accepts: 2,
      disconnects: 0,
    }),
  );
  await cron();
  assert.equal(lastRelayMinute(got)["log.scrape_error"], undefined);
  assert.equal((await load.sqlRows("SELECT COUNT(*) AS n FROM samples"))[0]!.n, 2);
  const today = await load.today(h.origin);
  assert.deepEqual({ bytes: today.bytes, frames: today.frames }, { bytes: 10_000, frames: 100 });
});
