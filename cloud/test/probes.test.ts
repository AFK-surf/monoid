import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyProbeError,
  endpointOf,
  HTTP_PROBE_LOCATIONS,
  HTTP_SETTLE_MS,
  LOCATIONS,
  PROBE_EVERY_MIN,
  probeRelays,
  probeRelaysHttp,
  SETTLE_MS,
  summarizeCnProbe,
} from "../src/probes.ts";
import { evaluateRelayQuarantine, isProbeReachable, QUARANTINE_SILENT_SEC } from "../src/relay-registry.ts";

// Globalping as the scheduled TLS + `GET /ping` probes see it: a measurement made for each relay,
// its results read once the probes had time.
function fakeGlobalping(fail: string[] = []) {
  const made: { type: string; target: string; locations: unknown; options: unknown }[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      made.push({ type: body.type, target: body.target, locations: body.locations, options: body.measurementOptions });
      if (fail.includes(body.target)) return new Response("{}", { status: 429 });
      return Response.json({ id: `m-${body.target}`, probesCount: 3 }, { status: 202 });
    }
    const target = input.split("/m-")[1]!;
    const probe = (country: string, city: string, network: string, asn: number) => ({
      country,
      state: null,
      city,
      asn,
      network,
      region: "Eastern Asia",
    });
    const results =
      target === "zj1.relay.example"
        ? [
            {
              probe: probe("CN", "Shanghai", "Chinanet", 4134),
              result: {
                status: "failed",
                failureSource: "target",
                rawOutput: "read ECONNRESET 198.51.100.10:43340",
                timings: { total: 42, dns: 8, tcp: 16, tls: null, firstByte: null },
              },
            },
            {
              probe: probe("CN", "Beijing", "China Mobile", 56048),
              result: {
                status: "failed",
                failureSource: "target",
                rawOutput: "00434CB8:error:SSL routines:tlsv1 alert internal error:SSL alert number 80",
                timings: { total: 64, dns: 6, tcp: 31, tls: null, firstByte: null },
              },
            },
            {
              probe: probe("HK", "Hong Kong", "HKBN", 9269),
              result: {
                status: "finished",
                statusCode: 200,
                timings: { total: 185, dns: 10, tcp: 45, tls: 80, firstByte: 50 },
              },
            },
          ]
        : [
            {
              probe: probe("CN", "Guangzhou", "Chinanet Backbone", 4134),
              result: {
                status: "finished",
                statusCode: 200,
                timings: { total: target === "47.76.247.168" ? 410 : 52, dns: 2, tcp: target === "47.76.247.168" ? 138.6 : 11.8, tls: 28, firstByte: 10 },
              },
            },
            {
              probe: probe("CN", "Wuhan", "CHINA UNICOM China169 Backbone", 4837),
              result: {
                status: "failed",
                failureSource: "target",
                rawOutput: "connect ETIMEDOUT",
                timings: { total: null },
              },
            },
            {
              probe: probe("CN", "Hangzhou", "Chinanet", 4134),
              result: {
                status: "failed",
                failureSource: "internal",
                rawOutput: "probe internal error",
                timings: { total: null },
              },
            },
          ];
    return Response.json({ id: `m-${target}`, status: "finished", results });
  };
  return { made, fetch };
}

// 2026-10-30, by hand: Guangzhou's China Telecom reached Hong Kong's relay in 139 ms and Shenzhen's in 12. The relays are
// probed from the same probes (the first measurement's), each probe's result a line of its relay; a probe that got no
// answer says so, with no round trip.
test("scheduled probeRelays performs real TLS + GET /ping from the same probes and stays within 250/h free budget", async () => {
  const probesPerRelay = LOCATIONS.reduce((sum, loc) => sum + loc.limit, 0);
  const httpProbesPerSilent = HTTP_PROBE_LOCATIONS.reduce((sum, loc) => sum + loc.limit, 0);
  const roundsPerHour = 60 / PROBE_EVERY_MIN;
  // Budget accounts for BOTH scheduled probes (16/relay/h) and silent/quarantined HTTP probes (8/silent/h).
  // 12 relays + 4 silent = 224/h <= 250/h; 14 relays + 3 silent = 248/h <= 250/h.
  assert.ok(probesPerRelay <= 8, `expected <= 8 probes/relay to fit 250/h free quota, got ${probesPerRelay}`);
  assert.ok(
    (12 * probesPerRelay + 4 * httpProbesPerSilent) * roundsPerHour <= 250,
    `12 relays + 4 silent exceed 250/h budget: ${(12 * probesPerRelay + 4 * httpProbesPerSilent) * roundsPerHour}`,
  );
  assert.ok(
    (14 * probesPerRelay + 3 * httpProbesPerSilent) * roundsPerHour <= 250,
    `14 relays + 3 silent exceed 250/h budget: ${(14 * probesPerRelay + 3 * httpProbesPerSilent) * roundsPerHour}`,
  );

  const g = fakeGlobalping();
  const waited: number[] = [];
  const found = await probeRelays(["https://app.still.fail", "https://47.76.247.168", "https://zj1.relay.example:43340"], g.fetch, async (ms) => void waited.push(ms));
  const ping = (protocol: string, port: number) => ({ protocol, port, request: { path: "/ping", method: "GET" } });
  assert.deepEqual(g.made, [
    { type: "http", target: "app.still.fail", locations: LOCATIONS, options: ping("HTTPS", 443) },
    { type: "http", target: "47.76.247.168", locations: "m-app.still.fail", options: ping("HTTPS", 443) },
    { type: "http", target: "zj1.relay.example", locations: "m-app.still.fail", options: ping("HTTPS", 43340) },
  ]);
  assert.deepEqual(waited, [SETTLE_MS]);
  assert.deepEqual([...found.keys()], ["https://app.still.fail", "https://47.76.247.168", "https://zj1.relay.example:43340"]);

  const zjLines = found.get("https://zj1.relay.example:43340")!;
  assert.equal(zjLines.length, 3);
  // CN ECONNRESET after TCP connected (tcp_ms set, tls_ms unset): error_kind = "tls_reset", loss = 100, no rtt_avg, no rawOutput/IP leaked.
  assert.equal(zjLines[0]!.status, "failed");
  assert.equal(zjLines[0]!.loss, 100);
  assert.equal(zjLines[0]!.rtt_avg, undefined);
  assert.equal(zjLines[0]!.error_kind, "tls_reset");
  assert.equal(zjLines[0]!.tcp_ms, 16);
  assert.equal(zjLines[0]!.total_ms, 42);
  assert.equal(JSON.stringify(zjLines[0]).includes("198.51.100.10"), false);
  // CN SSL alert: normalized error_kind = "tls_alert".
  assert.equal(zjLines[1]!.error_kind, "tls_alert");
  // HK 200: rtt_avg records TCP RTT (tcp_ms = 45), full DNS+TCP+TLS+HTTP duration is in total_ms = 185.
  assert.equal(zjLines[2]!.status, "finished");
  assert.equal(zjLines[2]!.status_code, 200);
  assert.equal(zjLines[2]!.rtt_avg, 45);
  assert.equal(zjLines[2]!.tcp_ms, 45);
  assert.equal(zjLines[2]!.tls_ms, 80);
  assert.equal(zjLines[2]!.total_ms, 185);
  assert.equal(zjLines[2]!.loss, 0);

  // CN reachability summary: 0/2 reachable in CN, 1 tls_reset, 0.0% rate (HK excluded from CN rate).
  assert.deepEqual(summarizeCnProbe(zjLines), {
    cn_total: 2,
    cn_ok: 0,
    cn_failed: 2,
    cn_tls_reset: 1,
    cn_rate: 0,
  });

  // 1/2 reachable in CN -> 50.0% rate (probe-side `internal` fault has no `loss` or `error_kind` and is excluded).
  const okLines = found.get("https://47.76.247.168")!;
  assert.equal(okLines.length, 3);
  assert.equal(okLines[0]!.rtt_avg, 138.6);
  assert.equal(okLines[0]!.total_ms, 410);
  assert.equal(okLines[2]!.failure_source, "internal");
  assert.equal(okLines[2]!.loss, undefined);
  assert.equal(okLines[2]!.error_kind, undefined);
  assert.deepEqual(summarizeCnProbe(okLines), {
    cn_total: 2,
    cn_ok: 1,
    cn_failed: 1,
    cn_tls_reset: 0,
    cn_rate: 50,
  });
});

test("classifyProbeError only reports tls_reset for HTTPS when tcp_ms is set and tls_ms is absent", () => {
  // HTTPS: TCP connected, TLS failed before completing -> tls_reset.
  assert.equal(classifyProbeError("read ECONNRESET 198.51.100.10:43340", undefined, { tcp_ms: 16, protocol: "HTTPS" }), "tls_reset");
  // Plain HTTP: no TLS handshake exists, so a post-TCP ECONNRESET must NOT be classified as tls_reset.
  assert.equal(classifyProbeError("read ECONNRESET", undefined, { tcp_ms: 16, protocol: "HTTP" }), "other");
  assert.equal(classifyProbeError("read ECONNRESET", undefined, { protocol: "HTTP" }), "tcp_reset");
  // TCP-stage reset before TCP handshake completed (tcp_ms absent) -> tcp_reset, NOT tls_reset.
  assert.equal(classifyProbeError("read ECONNRESET", undefined, { protocol: "HTTPS" }), "tcp_reset");
  assert.equal(classifyProbeError("connect ECONNRESET", undefined, undefined), "tcp_reset");
  // Post-TLS reset after TLS already completed (tls_ms set) -> other, NOT tls_reset.
  assert.equal(classifyProbeError("socket hang up", undefined, { tcp_ms: 16, tls_ms: 40, protocol: "HTTPS" }), "other");
  assert.equal(classifyProbeError("connect ECONNREFUSED", undefined, { protocol: "HTTPS" }), "refused");
  assert.equal(classifyProbeError("connect ETIMEDOUT", undefined, { protocol: "HTTPS" }), "timeout");
  assert.equal(classifyProbeError("ok", 502, { tcp_ms: 16, tls_ms: 40, protocol: "HTTPS" }), "http_error");
});

test("probeRelays on plain http:// relay does not classify post-TCP ECONNRESET as tls_reset", async () => {
  const fetch = async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ id: "m-http" }, { status: 202 });
    assert.equal(url, "https://api.globalping.io/v1/measurements/m-http");
    return Response.json({
      results: [
        {
          probe: { country: "CN", state: "", city: "Shanghai", asn: 4134, network: "Chinanet" },
          result: { status: "failed", failureSource: "target", rawOutput: "read ECONNRESET", timings: { total: 40, dns: 5, tcp: 15 } },
        },
      ],
    });
  };
  const found = await probeRelays(["http://198.51.100.20:8080"], fetch, async () => {});
  const lines = found.get("http://198.51.100.20:8080")!;
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.error_kind, "other");
  assert.equal(summarizeCnProbe(lines)?.cn_tls_reset, 0);
});

test("summarizeCnProbe excludes probe-side internal/resolver/offline failures and returns null when no valid CN probe", () => {
  assert.equal(summarizeCnProbe([]), null);
  assert.deepEqual(
    summarizeCnProbe([
      { probe_country: "CN", probe_region: "", probe_city: "Shanghai", probe_asn: 4134, probe_network: "Chinanet", status: "finished", status_code: 200, rtt_avg: 50, loss: 0 },
      { probe_country: "CN", probe_region: "", probe_city: "Beijing", probe_asn: 4808, probe_network: "Unicom", status: "failed", failure_source: "internal", loss: 100 },
      { probe_country: "CN", probe_region: "", probe_city: "Shenzhen", probe_asn: 9808, probe_network: "Mobile", status: "offline" },
      { probe_country: "CN", probe_region: "", probe_city: "Hangzhou", probe_asn: 4134, probe_network: "Chinanet", status: "failed", failure_source: "target", error_kind: "tls_reset", tcp_ms: 14, loss: 100 },
      { probe_country: "CN", probe_region: "", probe_city: "Wuhan", probe_asn: 4837, probe_network: "Unicom", status: "finished", status_code: 200, rtt_avg: 60, loss: 0 },
    ]),
    { cn_total: 3, cn_ok: 2, cn_failed: 1, cn_tls_reset: 1, cn_rate: 66.7 },
  );
});

test("auto-quarantine preserves TCP-reachability semantics: silent relay with no conclusive httpProbe and TCP-up TLS-reset is NOT quarantined", () => {
  const now = 2_000_000;
  const silent = now - QUARANTINE_SILENT_SEC - 60;
  const tcpUpTlsReset = {
    probe_country: "CN",
    probe_region: "",
    probe_city: "Shanghai",
    probe_asn: 4134,
    probe_network: "Chinanet",
    status: "failed",
    failure_source: "target",
    error_kind: "tls_reset" as const,
    tcp_ms: 16,
    loss: 100,
  };
  const tcpDown = {
    probe_country: "CN",
    probe_region: "",
    probe_city: "Shanghai",
    probe_asn: 4134,
    probe_network: "Chinanet",
    status: "failed",
    failure_source: "target",
    error_kind: "timeout" as const,
    loss: 100,
  };
  assert.equal(isProbeReachable(tcpUpTlsReset), true);
  assert.equal(isProbeReachable(tcpDown), false);

  // Silent relay + no conclusive httpProbes + TCP connected (tcp_ms present) while TLS reset -> NOT quarantined.
  const kept = evaluateRelayQuarantine(
    "https://app.monoid.build",
    [
      { url: "https://zj1.relay.example:43340", target: null, added_at: now - 86_400, quarantined_at: null },
      { url: "https://35.213.0.124", target: null, added_at: now - 86_400, quarantined_at: null },
    ],
    {
      lastSampled: {
        "https://zj1.relay.example:43340": silent,
        "https://35.213.0.124": now - 60,
      },
      probes: {
        "https://zj1.relay.example:43340": { at: now - 60, lines: [tcpUpTlsReset] },
        "https://35.213.0.124": {
          at: now - 60,
          lines: [{ probe_country: "CN", probe_region: "", probe_city: "Shanghai", probe_asn: 4134, probe_network: "Chinanet", status: "finished", status_code: 200, tcp_ms: 45, rtt_avg: 45, loss: 0 }],
        },
      },
    },
    now,
  );
  assert.deepEqual(kept, []);

  // Silent relay + no conclusive httpProbes + TCP actually unreachable (no tcp_ms) -> quarantined as before.
  const quarantined = evaluateRelayQuarantine(
    "https://app.monoid.build",
    [
      { url: "https://zj1.relay.example:43340", target: null, added_at: now - 86_400, quarantined_at: null },
      { url: "https://35.213.0.124", target: null, added_at: now - 86_400, quarantined_at: null },
    ],
    {
      lastSampled: {
        "https://zj1.relay.example:43340": silent,
        "https://35.213.0.124": now - 60,
      },
      probes: {
        "https://zj1.relay.example:43340": { at: now - 60, lines: [tcpDown] },
        "https://35.213.0.124": {
          at: now - 60,
          lines: [{ probe_country: "CN", probe_region: "", probe_city: "Shanghai", probe_asn: 4134, probe_network: "Chinanet", status: "finished", status_code: 200, tcp_ms: 45, rtt_avg: 45, loss: 0 }],
        },
      },
    },
    now,
  );
  assert.deepEqual(quarantined, [{ url: "https://zj1.relay.example:43340", quarantined_at: now }]);
});

// Globalping refusing one (its hourly allowance used up): that relay has no lines, the others theirs; none made, nothing
// waited for.
test("a relay whose measurement was refused has no lines", async () => {
  const g = fakeGlobalping(["app.still.fail"]);
  const found = await probeRelays(["https://app.still.fail", "https://120.24.233.158"], g.fetch, async () => {});
  assert.deepEqual(g.made.map((m) => m.locations), [LOCATIONS, LOCATIONS]);
  assert.deepEqual([...found.keys()], ["https://120.24.233.158"]);
  const none = fakeGlobalping(["app.still.fail"]);
  let waited = false;
  assert.equal((await probeRelays(["https://app.still.fail"], none.fetch, async () => void (waited = true))).size, 0);
  assert.equal(waited, false);
});

// Relays on the list listen on 24444 and 8445: each is probed on the port and scheme its URL names (443 there was
// whatever else the machine serves), an IPv6 one by its bare address, from the first measurement's probes; what is no
// relay's URL is skipped, asked of nobody.
test("each relay is probed on the port and scheme it listens on", async () => {
  const g = fakeGlobalping();
  const relays = ["https://app.monoid.build", "https://216.152.148.168:24444", "https://relay.pvg.office.afk.surf:8445", "https://[2001:db8::1]:8445", "http://192.0.2.7", "not a url", "ftp://192.0.2.8:21", "https://192.0.2.9:0"];
  const found = await probeRelays(relays, g.fetch, async () => {});
  const ping = (protocol: string, port: number) => ({ protocol, port, request: { path: "/ping", method: "GET" } });
  assert.deepEqual(g.made, [
    { type: "http", target: "app.monoid.build", locations: LOCATIONS, options: ping("HTTPS", 443) },
    { type: "http", target: "216.152.148.168", locations: "m-app.monoid.build", options: ping("HTTPS", 24444) },
    { type: "http", target: "relay.pvg.office.afk.surf", locations: "m-app.monoid.build", options: ping("HTTPS", 8445) },
    { type: "http", target: "2001:db8::1", locations: "m-app.monoid.build", options: ping("HTTPS", 8445) },
    { type: "http", target: "192.0.2.7", locations: "m-app.monoid.build", options: ping("HTTP", 80) },
  ]);
  assert.deepEqual([...found.keys()], relays.slice(0, 5));
  assert.deepEqual(endpointOf("https://147.93.128.125:24444"), { target: "147.93.128.125", port: 24444 });
  assert.equal(endpointOf("https://:443"), null);
});

// Globalping's HTTP measurements as the probes see them: a `GET /ping` made for each relay, each probe's response (or its
// TCP or TLS timeout) read once the probes had time.
function fakeGlobalpingHttp(fail: string[] = []) {
  const made: { type: string; target: string; locations: unknown; options: unknown }[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      made.push({ type: body.type, target: body.target, locations: body.locations, options: body.measurementOptions });
      if (fail.includes(body.target)) return new Response("{}", { status: 429 });
      return Response.json({ id: `h-${body.target}`, probesCount: 2 }, { status: 202 });
    }
    const target = input.split("/h-")[1]!;
    const probe = (country: string, city: string, network: string, asn: number) => ({ country, state: null, city, asn, network });
    const results =
      target === "203.0.113.10"
        ? [
            { probe: probe("HK", "Hong Kong", "HKBN", 9269), result: { status: "failed", rawOutput: "connect ETIMEDOUT", statusCode: null, timings: { total: null } } },
            { probe: probe("CN", "Shanghai", "Chinanet", 4134), result: { status: "failed", failureSource: "network", rawOutput: "TLS handshake timeout" } },
          ]
        : [
            { probe: probe("JP", "Tokyo", "IIJ", 2497), result: { status: "finished", statusCode: 200, timings: { total: 143, firstByte: 120 } } },
            { probe: probe("US", "Ashburn", "AWS", 14618), result: { status: "finished", statusCode: 502.5, timings: { total: "slow" } } },
          ];
    return Response.json({ id: `h-${target}`, status: "finished", results });
  };
  return { made, fetch };
}

// 2026-12: a relay behind a SYN proxy answered one TCP handshake of 16 from every probe while no request to it got an
// answer. Each silent relay is asked for `/ping` over its own scheme and port, each from fresh probes; a
// response is a line with its status and time, a timeout a failed line with neither.
test("silent relays are asked for /ping over their own scheme and port", async () => {
  const g = fakeGlobalpingHttp();
  const waited: number[] = [];
  const relays = ["https://203.0.113.10", "http://203.0.113.40:8080", "https://relay.example.com:43340", "not a url"];
  const found = await probeRelaysHttp(relays, g.fetch, async (ms) => void waited.push(ms));
  const ping = (protocol: string, port: number) => ({ protocol, port, request: { path: "/ping", method: "GET" } });
  assert.deepEqual(g.made, [
    { type: "http", target: "203.0.113.10", locations: HTTP_PROBE_LOCATIONS, options: ping("HTTPS", 443) },
    { type: "http", target: "203.0.113.40", locations: HTTP_PROBE_LOCATIONS, options: ping("HTTP", 8080) },
    { type: "http", target: "relay.example.com", locations: HTTP_PROBE_LOCATIONS, options: ping("HTTPS", 43340) },
  ]);
  assert.deepEqual(waited, [HTTP_SETTLE_MS]);
  assert.deepEqual([...found.keys()], relays.slice(0, 3));
  assert.deepEqual(found.get("https://203.0.113.10"), [
    { probe_country: "HK", probe_region: "", probe_city: "Hong Kong", probe_asn: 9269, probe_network: "HKBN", status: "failed" },
    { probe_country: "CN", probe_region: "", probe_city: "Shanghai", probe_asn: 4134, probe_network: "Chinanet", status: "failed", failure_source: "network" },
  ]);
  assert.deepEqual(found.get("http://203.0.113.40:8080"), [
    { probe_country: "JP", probe_region: "", probe_city: "Tokyo", probe_asn: 2497, probe_network: "IIJ", status: "finished", status_code: 200, rtt_ms: 143 },
    { probe_country: "US", probe_region: "", probe_city: "Ashburn", probe_asn: 14618, probe_network: "AWS", status: "finished" },
  ]);
});

// No relay silent: Globalping is asked nothing and nothing waited for; one refused has no lines.
test("no silent relay asks Globalping nothing; a refused one has no lines", async () => {
  const g = fakeGlobalpingHttp(["203.0.113.10"]);
  let waited = false;
  assert.equal((await probeRelaysHttp([], g.fetch, async () => void (waited = true))).size, 0);
  assert.equal((await probeRelaysHttp(["https://203.0.113.10"], g.fetch, async () => void (waited = true))).size, 0);
  assert.equal(waited, false);
  const found = await probeRelaysHttp(["https://203.0.113.10", "https://203.0.113.40"], g.fetch, async () => {});
  assert.deepEqual(g.made.map((m) => m.locations), [HTTP_PROBE_LOCATIONS, HTTP_PROBE_LOCATIONS, HTTP_PROBE_LOCATIONS]);
  assert.deepEqual([...found.keys()], ["https://203.0.113.40"]);
});

test("probeRelays and probeRelaysHttp cancel unread bodies on non-ok Globalping POST and GET responses", async () => {
  let cancelled = 0;
  const unreadResponse = (status: number) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("error body"));
        },
        cancel() {
          cancelled++;
        },
      }),
      { status },
    );

  const scheduledFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { target: string };
      if (body.target === "rate-limited.example") return unreadResponse(429);
      return Response.json({ id: "m-ok", probesCount: 1 }, { status: 202 });
    }
    assert.equal(input, "https://api.globalping.io/v1/measurements/m-ok");
    return unreadResponse(502);
  };
  const scheduled = await probeRelays(["https://rate-limited.example", "https://get-failed.example"], scheduledFetch, async () => {});
  assert.equal(scheduled.size, 0);
  assert.equal(cancelled, 2, "both non-ok POST and GET bodies in probeRelays must be cancelled");

  const httpFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { target: string };
      if (body.target === "rate-limited.example") return unreadResponse(429);
      return Response.json({ id: "h-ok", probesCount: 2 }, { status: 202 });
    }
    assert.equal(input, "https://api.globalping.io/v1/measurements/h-ok");
    return unreadResponse(503);
  };
  const httpFound = await probeRelaysHttp(["https://rate-limited.example", "https://get-failed.example"], httpFetch, async () => {});
  assert.equal(httpFound.size, 0);
  assert.equal(cancelled, 4, "both non-ok POST and GET bodies in probeRelaysHttp must be cancelled");
});

test("probeRelaysHttp enforces POST probesCount when GET omits it or reports 0, while keeping reachable results", async () => {
  const probe = (country: string, city: string) => ({ country, state: null, city, asn: 4134, network: "Net" });
  const failItem = (country: string, city: string) => ({
    probe: probe(country, city),
    result: { status: "failed", failureSource: "target", rawOutput: "connect ETIMEDOUT" },
  });

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { target: string };
      return Response.json({ id: `h-${body.target}`, probesCount: 4 }, { status: 202 });
    }
    const target = input.split("/h-")[1]!;
    if (target === "omitted-count.example") {
      // GET omits probesCount and returns only 2 of 4 allocated probes -> must NOT settle as failed.
      return Response.json({ id: "h-omitted-count.example", status: "finished", results: [failItem("CN", "Shanghai"), failItem("HK", "Hong Kong")] });
    }
    if (target === "zero-count.example") {
      // GET reports invalid probesCount: 0 with only 1 of 4 allocated probes -> must NOT settle as failed.
      return Response.json({ id: "h-zero-count.example", status: "finished", probesCount: 0, results: [failItem("CN", "Beijing")] });
    }
    // Partial results containing a reachable 200 MUST still settle so recovery works immediately.
    return Response.json({
      id: "h-reachable.example",
      status: "finished",
      results: [{ probe: probe("JP", "Tokyo"), result: { status: "finished", statusCode: 200, timings: { total: 45 } } }],
    });
  };

  const found = await probeRelaysHttp(
    ["https://omitted-count.example", "https://zero-count.example", "https://reachable.example"],
    fetch,
    async () => {},
  );
  assert.deepEqual([...found.keys()], ["https://reachable.example"]);
});

test("probeRelaysHttp rejects finished failure measurements with malformed dropped entries", async () => {
  const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      return Response.json({ id: "h-malformed" }, { status: 202 });
    }
    return Response.json({
      id: "h-malformed",
      status: "finished",
      results: [
        { probe: { country: "CN", state: null, city: "Shanghai", asn: 4134, network: "Chinanet" }, result: { status: "failed", failureSource: "target" } },
        { probe: null, result: null },
      ],
    });
  };
  const found = await probeRelaysHttp(["https://malformed.example"], fetch, async () => {});
  assert.equal(found.size, 0, "dropped malformed entries must not allow partial failures to settle");
});

test("probeRelays and probeRelaysHttp ignore empty or whitespace measurement IDs", async () => {
  const scheduledPosts: unknown[] = [];
  const scheduledGets: string[] = [];
  const scheduledFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { target: string; locations: unknown };
      scheduledPosts.push(body.locations);
      if (body.target === "empty-id.example") return Response.json({ id: "" }, { status: 202 });
      return Response.json({ id: "m-valid", probesCount: 1 }, { status: 202 });
    }
    scheduledGets.push(input);
    return Response.json({
      id: "m-valid",
      status: "finished",
      results: [{ probe: { country: "HK", state: null, city: "Hong Kong", asn: 9269, network: "HKBN" }, result: { status: "finished", statusCode: 200, timings: { total: 50, tcp: 20 } } }],
    });
  };
  const scheduled = await probeRelays(["https://empty-id.example", "https://valid.example"], scheduledFetch, async () => {});
  assert.deepEqual(scheduledPosts, [LOCATIONS, LOCATIONS], "empty id must not poison locations for subsequent relays");
  assert.deepEqual(scheduledGets, ["https://api.globalping.io/v1/measurements/m-valid"]);
  assert.deepEqual([...scheduled.keys()], ["https://valid.example"]);

  let httpWaited = false;
  const httpGets: string[] = [];
  const httpFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") return Response.json({ id: "   ", probesCount: 2 }, { status: 202 });
    httpGets.push(input);
    return Response.json({ status: "finished", results: [] });
  };
  const httpFound = await probeRelaysHttp(["https://blank-id.example"], httpFetch, async () => void (httpWaited = true));
  assert.equal(httpFound.size, 0);
  assert.equal(httpWaited, false, "whitespace-only measurement ID must be ignored before waiting");
  assert.deepEqual(httpGets, []);
});
