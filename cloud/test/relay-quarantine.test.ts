import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateRelayQuarantine,
  isHttpProbeFailed,
  isHttpProbeReachable,
  isProbeFailed,
  isProbeReachable,
  QUARANTINE_GRACE_SEC,
  QUARANTINE_PROBE_MAX_AGE_SEC,
  QUARANTINE_SILENT_SEC,
  type RelayHealthSnapshot,
  type RelayQuarantineRow,
  relaysToProbeHttp,
} from "../src/relay-registry.ts";
import { probeRelaysHttp, type HttpProbeLine, type ProbeLine } from "../src/probes.ts";

const OWN = "https://app.still.fail";
const DEAD = "https://203.0.113.10";
const LIVE = "https://203.0.113.20";
const OSAKA = "https://203.0.113.30";
const SILENT_OK = "https://203.0.113.40";
const ENTRY_DEAD = "https://203.0.113.11:8443";

const probe = (over: Partial<ProbeLine> = {}): ProbeLine => ({
  probe_country: "CN",
  probe_region: "East",
  probe_city: "Shanghai",
  probe_asn: 4134,
  probe_network: "Chinanet",
  status: "finished",
  loss: 0,
  rtt_avg: 30,
  ...over,
});

const deadProbe = (): ProbeLine => ({
  probe_country: "CN",
  probe_region: "East",
  probe_city: "Shanghai",
  probe_asn: 4134,
  probe_network: "Chinanet",
  status: "finished",
  loss: 100,
});

const ping = (over: Partial<HttpProbeLine> = {}): HttpProbeLine => ({
  probe_country: "JP",
  probe_region: "",
  probe_city: "Tokyo",
  probe_asn: 2497,
  probe_network: "IIJ",
  status: "finished",
  status_code: 200,
  rtt_ms: 140,
  ...over,
});
// A TCP or TLS timeout: Globalping's `failed`, no status.
const pingTimeout = (country = "HK"): HttpProbeLine => ({ probe_country: country, probe_region: "", probe_city: "", probe_asn: 9269, probe_network: "HKBN", status: "failed" });
// What a relay behind a SYN proxy gives every TCP probe: the first handshake of 16 answered, the rest not.
const synProxied = (country = "CN"): ProbeLine => probe({ probe_country: country, loss: 93.75, rtt_avg: 61 });

test("only a 2xx or 3xx answer to /ping says a relay serves", () => {
  assert.equal(isHttpProbeReachable(ping()), true);
  assert.equal(isHttpProbeReachable(ping({ status_code: 301 })), true);
  assert.equal(isHttpProbeReachable(ping({ status_code: 502 })), false);
  assert.equal(isHttpProbeReachable(ping({ status_code: undefined })), false);
  assert.equal(isHttpProbeReachable(ping({ status: "failed" })), false);
  assert.equal(isHttpProbeReachable(pingTimeout()), false);
});

test("only the relay's own failure to answer /ping counts against it", () => {
  assert.equal(isHttpProbeFailed(pingTimeout()), true);
  assert.equal(isHttpProbeFailed({ ...pingTimeout(), failure_source: "network" }), true);
  assert.equal(isHttpProbeFailed(ping({ status_code: 502 })), true);
  assert.equal(isHttpProbeFailed(ping({ status_code: 404 })), true);
  assert.equal(isHttpProbeFailed(ping()), false);
  assert.equal(isHttpProbeFailed({ ...pingTimeout(), failure_source: "internal" }), false);
  assert.equal(isHttpProbeFailed({ ...pingTimeout(), failure_source: "resolver" }), false);
  assert.equal(isHttpProbeFailed(ping({ status_code: undefined })), false);
  assert.equal(isHttpProbeFailed(ping({ status: "offline", status_code: undefined })), false);
  assert.equal(isHttpProbeFailed(ping({ status: "in-progress", status_code: undefined })), false);
});

test("/ping lines that settle nothing leave the relay to TCP", () => {
  const now = 1_700_000_000;
  const row = (url: string, quarantined_at: number | null = null): RelayQuarantineRow => ({ url, target: null, added_at: now - 7200, quarantined_at });
  const silent = now - QUARANTINE_SILENT_SEC - 10;
  const unsettled: HttpProbeLine[][] = [
    [pingTimeout(), { ...pingTimeout("CN"), status: "offline" }],
    [{ ...pingTimeout(), failure_source: "internal" }, { ...pingTimeout(), failure_source: "resolver" }],
    [ping({ status_code: undefined })],
    [pingTimeout(), ping({ status: "in-progress", status_code: undefined })],
  ];
  for (const lines of unsettled) {
    const http = { [DEAD]: { at: now - 300, lines } };
    // TCP through (93.75%): kept. TCP dead: quarantined. Quarantined and TCP through: back.
    const health = (tcp: ProbeLine[]): RelayHealthSnapshot => ({
      lastSampled: { [DEAD]: silent, [LIVE]: now - 60 },
      probes: { [DEAD]: { at: now - 300, lines: tcp }, [LIVE]: { at: now - 300, lines: [probe()] } },
      httpProbes: http,
    });
    assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], health([synProxied()]), now), [], JSON.stringify(lines));
    assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], health([deadProbe()]), now), [{ url: DEAD, quarantined_at: now }]);
    assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD, now - 600), row(LIVE)], health([synProxied()]), now), [{ url: DEAD, quarantined_at: null }]);
  }
});

// Globalping's measurements as they come back, through probeRelaysHttp and the policy: only one that settles the question
// is taken; any other leaves what was found before, and TCP's say where nothing was.
test("only a settled /ping measurement decides, from Globalping's own answers", async () => {
  const now = 1_700_000_000;
  const silent = now - QUARANTINE_SILENT_SEC - 10;
  const gp = (country: string) => ({ country, state: null, city: "", asn: 1, network: "n" });
  const timeout = (country: string) => ({ probe: gp(country), result: { status: "failed", failureSource: "network", rawOutput: "connect ETIMEDOUT" } });
  const ok = (country: string) => ({ probe: gp(country), result: { status: "finished", statusCode: 200, timings: { total: 90 } } });
  const at = (status: string, country: string, extra: object = {}) => ({ probe: gp(country), result: { status, ...extra } });
  const measured = async (body: object) => {
    const fetch = async (_input: string, init?: RequestInit): Promise<Response> =>
      init?.method === "POST" ? Response.json({ id: "h1", probesCount: 4 }, { status: 202 }) : Response.json({ id: "h1", ...body });
    return probeRelaysHttp([DEAD], fetch, async () => {});
  };
  const decide = (found: Map<string, HttpProbeLine[]>, quarantined: boolean, before?: HttpProbeLine[]) => {
    const lines = found.get(DEAD);
    const httpProbes: RelayHealthSnapshot["httpProbes"] = lines ? { [DEAD]: { at: now - 60, lines } } : before ? { [DEAD]: { at: now - 1800, lines: before } } : {};
    return evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - 7200, quarantined_at: quarantined ? now - 3600 : null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      { lastSampled: { [DEAD]: silent, [LIVE]: now - 60 }, probes: { [DEAD]: { at: now - 60, lines: [synProxied()] }, [LIVE]: { at: now - 60, lines: [probe()] } }, httpProbes },
      now,
    );
  };
  const four = (country: string) => ["CN", "HK", "JP", "US"].map((c) => (c === country ? null : c));

  const unsettled = [
    { status: "in-progress", probesCount: 4, results: ["CN", "HK", "JP", "US"].map((c) => at("in-progress", c)) },
    { status: "in-progress", probesCount: 4, results: [timeout("CN"), timeout("HK"), at("in-progress", "JP"), at("in-progress", "US")] },
    { status: "in-progress", probesCount: 4, results: [timeout("CN"), timeout("HK")] },
    { status: "finished", probesCount: 4, results: [timeout("CN"), timeout("HK"), timeout("JP")] },
    { status: "finished", probesCount: 4, results: ["CN", "HK", "JP", "US"].map((c) => at("offline", c)) },
    { status: "finished", probesCount: 4, results: [timeout("CN"), at("failed", "HK", { failureSource: "internal" }), at("failed", "JP", { failureSource: "resolver" }), timeout("US")] },
    { status: "finished", probesCount: 4, results: [timeout("CN"), timeout("HK"), timeout("JP"), at("finished", "US", { statusCode: null })] },
  ];
  for (const body of unsettled) {
    const found = await measured(body);
    assert.equal(found.size, 0, JSON.stringify(body));
    // A relay that TCP still reaches is not quarantined by it.
    assert.deepEqual(decide(found, false), []);
    // Nor does it overwrite what settled before: one quarantined by /ping stays so, one /ping reached stays out.
    assert.deepEqual(decide(found, true, [pingTimeout()]), []);
    assert.deepEqual(decide(found, false, [ping()]), []);
  }

  // Every probe in, each timed out at the relay: quarantined.
  const dead = await measured({ status: "finished", probesCount: 4, results: [timeout("CN"), timeout("HK"), timeout("JP"), timeout("US")] });
  assert.equal(dead.get(DEAD)?.length, 4);
  assert.deepEqual(decide(dead, false), [{ url: DEAD, quarantined_at: now }]);
  assert.deepEqual(decide(dead, true), []);

  // One probe answered 200 while the others are offline or still at it: taken, the relay kept or brought back.
  for (const country of ["CN", "US"]) {
    const answered = await measured({ status: "in-progress", probesCount: 4, results: four(country).map((c, i) => (c === null ? ok(country) : at(i % 2 ? "offline" : "in-progress", c))) });
    assert.equal(answered.size, 1);
    assert.deepEqual(decide(answered, false), []);
    assert.deepEqual(decide(answered, true, [pingTimeout()]), [{ url: DEAD, quarantined_at: null }]);
  }
});

test("only quarantined relays and silent ones past grace are asked for /ping", () => {
  const now = 1_700_000_000;
  const rows: RelayQuarantineRow[] = [
    { url: OWN, target: null, added_at: now - 7200, quarantined_at: null },
    { url: DEAD, target: null, added_at: now - 7200, quarantined_at: null },
    { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
    { url: OSAKA, target: null, added_at: now - 7200, quarantined_at: now - 600 },
    { url: SILENT_OK, target: null, added_at: now - QUARANTINE_GRACE_SEC + 10, quarantined_at: null },
    { url: ENTRY_DEAD, target: DEAD, added_at: now - 7200, quarantined_at: null },
  ];
  const lastSampled = { [OWN]: null, [DEAD]: now - QUARANTINE_SILENT_SEC, [LIVE]: now - 60, [OSAKA]: now - 30, [SILENT_OK]: null, [ENTRY_DEAD]: null };
  assert.deepEqual(relaysToProbeHttp(OWN, rows, lastSampled, now), [DEAD, OSAKA]);
});

test("a relay behind a SYN proxy is quarantined by /ping, stays so, and nothing else is", () => {
  const now = 1_700_000_000;
  const old = now - 7200;
  const silent = now - QUARANTINE_SILENT_SEC - 10;
  const row = (url: string, quarantined_at: number | null = null): RelayQuarantineRow => ({ url, target: null, added_at: old, quarantined_at });
  const tcp = (...lines: ProbeLine[]) => ({ at: now - 300, lines });
  const http = (...lines: HttpProbeLine[]) => ({ at: now - 300, lines });

  // Silent, 93.75% lost by TCP everywhere (so reachable by TCP alone), /ping timing out everywhere: quarantined.
  // LIVE reports and SILENT_OK answers /ping though its counters stopped: neither.
  const health: RelayHealthSnapshot = {
    lastSampled: { [DEAD]: silent, [LIVE]: now - 60, [SILENT_OK]: silent },
    probes: { [DEAD]: tcp(synProxied(), synProxied("HK")), [LIVE]: tcp(probe()), [SILENT_OK]: tcp(synProxied()) },
    httpProbes: { [DEAD]: http(pingTimeout(), pingTimeout("CN")), [SILENT_OK]: http(pingTimeout(), ping()) },
  };
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE), row(SILENT_OK)], health, now), [{ url: DEAD, quarantined_at: now }]);
  // Without the HTTP probes TCP alone keeps it (the case before them).
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE), row(SILENT_OK)], { ...health, httpProbes: undefined }, now), []);

  // Quarantined, TCP still 93.75% and /ping still timing out: stays quarantined (no flapping on TCP).
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD, now - 1800), row(LIVE)], health, now), []);
  // /ping answering 200 from one probe: recovered at once.
  assert.deepEqual(
    evaluateRelayQuarantine(OWN, [row(DEAD, now - 1800), row(LIVE)], { ...health, httpProbes: { [DEAD]: http(pingTimeout(), ping({ probe_country: "US" })) } }, now),
    [{ url: DEAD, quarantined_at: null }],
  );
  // Reporting again: recovered though /ping still fails.
  assert.deepEqual(
    evaluateRelayQuarantine(OWN, [row(DEAD, now - 1800), row(LIVE)], { ...health, lastSampled: { ...health.lastSampled, [DEAD]: now - 30 } }, now),
    [{ url: DEAD, quarantined_at: null }],
  );

  // A relay that reports is never quarantined, whatever /ping found of it.
  assert.deepEqual(
    evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], { ...health, httpProbes: { ...health.httpProbes, [LIVE]: http(pingTimeout(), pingTimeout("CN")) } }, now),
    [{ url: DEAD, quarantined_at: now }],
  );

  // A stale /ping probe, or one from before the relay's last sample, gives way to TCP.
  const staleHttp = { [DEAD]: { at: now - QUARANTINE_PROBE_MAX_AGE_SEC - 1, lines: [pingTimeout()] } };
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], { ...health, httpProbes: staleHttp }, now), []);
  const beforeSample = { [DEAD]: { at: silent - 60, lines: [pingTimeout()] } };
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], { ...health, httpProbes: beforeSample }, now), []);
  // One with no lines too.
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], { ...health, httpProbes: { [DEAD]: http() } }, now), []);

  // /ping answering while TCP lost everything (a TCP probe network blocked): not quarantined.
  assert.deepEqual(
    evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], { ...health, probes: { ...health.probes, [DEAD]: tcp(deadProbe()) }, httpProbes: { [DEAD]: http(ping()) } }, now),
    [],
  );

  // The fail-open floor still holds: every candidate dead by /ping quarantines none.
  assert.deepEqual(
    evaluateRelayQuarantine(OWN, [row(DEAD), row(SILENT_OK)], { ...health, httpProbes: { [DEAD]: http(pingTimeout()), [SILENT_OK]: http(pingTimeout()) } }, now),
    [],
  );
});

test("evaluateRelayQuarantine only quarantines long-term disconnected relays, never regional packet loss", () => {
  const now = 1_700_000_000;
  const rows: RelayQuarantineRow[] = [
    { url: DEAD, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
    { url: LIVE, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
    // Regional loss (e.g. GCP Osaka): 99% CN loss but 1 reachable HK probe and/or active overseas load
    { url: OSAKA, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
    // Silent relay-load reporter but reachable on probes
    { url: SILENT_OK, target: null, added_at: now - QUARANTINE_GRACE_SEC - 60, quarantined_at: null },
  ];
  const health: RelayHealthSnapshot = {
    lastSampled: {
      [DEAD]: now - QUARANTINE_SILENT_SEC - 10,
      [LIVE]: now - 60,
      [OSAKA]: now - QUARANTINE_SILENT_SEC - 10, // even if load silent, partial probe reachability protects it
      [SILENT_OK]: null,
    },
    probes: {
      [DEAD]: { at: now - 300, lines: [deadProbe(), { ...deadProbe(), probe_country: "HK" }] },
      [LIVE]: { at: now - 300, lines: [probe()] },
      [OSAKA]: { at: now - 300, lines: [deadProbe(), probe({ probe_country: "HK", loss: 93.75, rtt_avg: 80 })] },
      [SILENT_OK]: { at: now - 300, lines: [probe({ loss: 0, rtt_avg: 25 })] },
    },
  };
  const changes = evaluateRelayQuarantine(OWN, rows, health, now);
  assert.deepEqual(changes, [{ url: DEAD, quarantined_at: now }]);
});

test("evaluateRelayQuarantine respects grace period, probe freshness, active load, and fail-open floor", () => {
  const now = 1_700_000_000;
  // Within grace period: not quarantined
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - QUARANTINE_GRACE_SEC + 10, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: now - 30 },
        probes: { [DEAD]: { at: now - 60, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [],
  );

  // Stale probe (> QUARANTINE_PROBE_MAX_AGE_SEC): not quarantined
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - 7200, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: now - 30 },
        probes: { [DEAD]: { at: now - QUARANTINE_PROBE_MAX_AGE_SEC - 1, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [],
  );

  // Active load sample protects a relay even if all CN/HK probes fail (e.g. overseas-only relay)
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: OSAKA, target: null, added_at: now - 7200, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [OSAKA]: now - 120, [LIVE]: now - 30 },
        probes: { [OSAKA]: { at: now - 60, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [],
  );

  // Fail-open safety floor: if every candidate relay would be quarantined simultaneously, quarantine none
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - 7200, quarantined_at: null },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: null },
        probes: { [DEAD]: { at: now - 60, lines: [deadProbe()] }, [LIVE]: { at: now - 60, lines: [deadProbe()] } },
      },
      now,
    ),
    [],
  );

  // Quarantined relay recovers immediately when either load sample is fresh OR a probe succeeds
  assert.deepEqual(
    evaluateRelayQuarantine(
      OWN,
      [
        { url: DEAD, target: null, added_at: now - 7200, quarantined_at: now - 600 },
        { url: LIVE, target: null, added_at: now - 7200, quarantined_at: null },
      ],
      {
        lastSampled: { [DEAD]: null, [LIVE]: now - 30 },
        probes: { [DEAD]: { at: now - 60, lines: [deadProbe(), probe({ probe_country: "HK" })] }, [LIVE]: { at: now - 60, lines: [probe()] } },
      },
      now,
    ),
    [{ url: DEAD, quarantined_at: null }],
  );
});

test("scheduled HTTP 2xx/3xx probe without tcp_ms counts as reachable and prevents false quarantine", () => {
  const now = 1_700_000_000;
  const silent = now - QUARANTINE_SILENT_SEC - 10;
  const row = (url: string, quarantined_at: number | null = null): RelayQuarantineRow => ({ url, target: null, added_at: now - 7200, quarantined_at });
  const httpOkNoTcp = (status_code = 200): ProbeLine => ({
    probe_country: "HK",
    probe_region: "",
    probe_city: "Hong Kong",
    probe_asn: 9269,
    probe_network: "HKBN",
    status: "finished",
    status_code,
    total_ms: 90,
    loss: 0,
  });
  const http502NoTcp: ProbeLine = { ...httpOkNoTcp(502), loss: 100 };

  assert.equal(isProbeReachable(httpOkNoTcp(200)), true);
  assert.equal(isProbeReachable(httpOkNoTcp(302)), true);
  assert.equal(isProbeReachable(http502NoTcp), false);

  const health: RelayHealthSnapshot = {
    lastSampled: { [DEAD]: silent, [LIVE]: now - 60 },
    probes: { [DEAD]: { at: now - 300, lines: [deadProbe(), httpOkNoTcp(200)] }, [LIVE]: { at: now - 300, lines: [probe()] } },
  };
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], health, now), []);
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD, now - 600), row(LIVE)], health, now), [{ url: DEAD, quarantined_at: null }]);
});

test("probe-side scheduled faults never quarantine a silent relay while conclusive failures still do", () => {
  const now = 1_700_000_000;
  const silent = now - QUARANTINE_SILENT_SEC - 10;
  const row = (url: string): RelayQuarantineRow => ({ url, target: null, added_at: now - 7200, quarantined_at: null });
  const base: Omit<ProbeLine, "status"> = {
    probe_country: "CN",
    probe_region: "East",
    probe_city: "Shanghai",
    probe_asn: 4134,
    probe_network: "Chinanet",
  };
  assert.equal(isProbeFailed({ ...base, status: "offline" }), false);
  assert.equal(isProbeFailed({ ...base, status: "in-progress" }), false);
  assert.equal(isProbeFailed({ ...base, status: "failed", failure_source: "internal", loss: 100 }), false);
  assert.equal(isProbeFailed({ ...base, status: "failed", failure_source: "resolver" }), false);
  assert.equal(isProbeFailed({ ...base, status: "failed", failure_source: "target", tcp_ms: 16, loss: 100 }), false);
  assert.equal(isProbeFailed({ ...base, status: "finished" }), false);
  assert.equal(isProbeFailed(deadProbe()), true);
  assert.equal(isProbeFailed({ ...base, status: "failed", failure_source: "target", loss: 100 }), true);
  assert.equal(isProbeFailed({ ...base, status: "finished", status_code: 502, loss: 100 }), true);
  const unsettled: ProbeLine[][] = [
    [{ ...base, status: "offline" }],
    [{ ...base, status: "in-progress" }],
    [{ ...base, status: "failed", failure_source: "internal" }],
    [{ ...base, status: "failed", failure_source: "resolver" }],
    [{ ...base, status: "finished" }],
    [deadProbe(), { ...base, status: "failed", failure_source: "internal" }],
    [deadProbe(), { ...base, status: "offline" }],
  ];
  for (const lines of unsettled) {
    const health: RelayHealthSnapshot = {
      lastSampled: { [DEAD]: silent, [LIVE]: now - 60 },
      probes: { [DEAD]: { at: now - 300, lines }, [LIVE]: { at: now - 300, lines: [probe()] } },
      httpProbes: { [DEAD]: { at: now - 300, lines: [{ ...pingTimeout(), status: "offline" }] } },
    };
    assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], health, now), [], JSON.stringify(lines));
  }

  // Conclusive scheduled failures (target timeout, HTTP 502 without tcp_ms, or legacy 100% loss) still quarantine.
  const conclusive: ProbeLine[][] = [
    [deadProbe(), { ...base, status: "failed", failure_source: "target", loss: 100 }],
    [{ ...base, status: "finished", status_code: 502, loss: 100 }],
  ];
  for (const lines of conclusive) {
    const health: RelayHealthSnapshot = {
      lastSampled: { [DEAD]: silent, [LIVE]: now - 60 },
      probes: { [DEAD]: { at: now - 300, lines }, [LIVE]: { at: now - 300, lines: [probe()] } },
    };
    assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], health, now), [{ url: DEAD, quarantined_at: now }], JSON.stringify(lines));
  }
});

test("scheduled probes recorded before a relay's last load sample are ignored", () => {
  const now = 1_700_000_000;
  const silent = now - QUARANTINE_SILENT_SEC - 10;
  const row = (url: string, quarantined_at: number | null = null): RelayQuarantineRow => ({ url, target: null, added_at: now - 7200, quarantined_at });

  // Dead scheduled probe older than lastSampled must not quarantine (relay reported healthy load after the probe).
  const beforeDead: RelayHealthSnapshot = {
    lastSampled: { [DEAD]: silent, [LIVE]: now - 60 },
    probes: { [DEAD]: { at: silent - 60, lines: [deadProbe()] }, [LIVE]: { at: now - 300, lines: [probe()] } },
  };
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], beforeDead, now), []);

  // Reachable scheduled probe older than lastSampled must not un-quarantine a relay when httpProbes is unsettled.
  const beforeLive: RelayHealthSnapshot = {
    lastSampled: { [DEAD]: silent, [LIVE]: now - 60 },
    probes: { [DEAD]: { at: silent - 60, lines: [probe()] }, [LIVE]: { at: now - 300, lines: [probe()] } },
    httpProbes: { [DEAD]: { at: now - 300, lines: [{ ...pingTimeout(), status: "offline" }] } },
  };
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD, now - 600), row(LIVE)], beforeLive, now), []);

  // Dead scheduled probe at or after lastSampled still quarantines.
  const afterDead: RelayHealthSnapshot = {
    lastSampled: { [DEAD]: silent, [LIVE]: now - 60 },
    probes: { [DEAD]: { at: silent, lines: [deadProbe()] }, [LIVE]: { at: now - 300, lines: [probe()] } },
  };
  assert.deepEqual(evaluateRelayQuarantine(OWN, [row(DEAD), row(LIVE)], afterDead, now), [{ url: DEAD, quarantined_at: now }]);
});
