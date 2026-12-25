import assert from "node:assert/strict";
import test from "node:test";
import {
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
import { evaluateRelayQuarantine } from "../src/relay-registry.ts";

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
                timings: { total: target === "47.76.247.168" ? 138.6 : 11.8, dns: 2, tcp: 5, tls: 4, firstByte: 0.8 },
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

test("scheduled probeRelays performs real TLS + GET /ping from the same probes and stays within 250/h free budget", async () => {
  const probesPerRelay = LOCATIONS.reduce((sum, loc) => sum + loc.limit, 0);
  const roundsPerHour = 60 / PROBE_EVERY_MIN;
  // 12 relays * probesPerRelay * roundsPerHour must fit within Globalping's 250/h free quota.
  assert.ok(probesPerRelay <= 8, `expected <= 8 probes/relay to fit 250/h free quota, got ${probesPerRelay}`);
  assert.ok(12 * probesPerRelay * roundsPerHour <= 250, `12 relays exceed 250/h budget: ${12 * probesPerRelay * roundsPerHour}`);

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
  // CN ECONNRESET: normalized error_kind = "tls_reset", loss = 100, no rtt_avg, no rawOutput/IP leaked.
  assert.equal(zjLines[0]!.status, "failed");
  assert.equal(zjLines[0]!.loss, 100);
  assert.equal(zjLines[0]!.rtt_avg, undefined);
  assert.equal(zjLines[0]!.error_kind, "tls_reset");
  assert.equal(zjLines[0]!.tcp_ms, 16);
  assert.equal(JSON.stringify(zjLines[0]).includes("198.51.100.10"), false);
  // CN SSL alert: normalized error_kind = "tls_alert".
  assert.equal(zjLines[1]!.error_kind, "tls_alert");
  // HK 200: rtt_avg + timings preserved, loss = 0.
  assert.equal(zjLines[2]!.status, "finished");
  assert.equal(zjLines[2]!.status_code, 200);
  assert.equal(zjLines[2]!.rtt_avg, 185);
  assert.equal(zjLines[2]!.tls_ms, 80);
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

test("summarizeCnProbe excludes probe-side internal/resolver/offline failures and returns null when no valid CN probe", () => {
  assert.equal(summarizeCnProbe([]), null);
  assert.deepEqual(
    summarizeCnProbe([
      { probe_country: "CN", probe_region: "", probe_city: "Shanghai", probe_asn: 4134, probe_network: "Chinanet", status: "finished", status_code: 200, rtt_avg: 50, loss: 0 },
      { probe_country: "CN", probe_region: "", probe_city: "Beijing", probe_asn: 4808, probe_network: "Unicom", status: "failed", failure_source: "internal", loss: 100 },
      { probe_country: "CN", probe_region: "", probe_city: "Shenzhen", probe_asn: 9808, probe_network: "Mobile", status: "offline" },
      { probe_country: "CN", probe_region: "", probe_city: "Hangzhou", probe_asn: 4134, probe_network: "Chinanet", status: "failed", failure_source: "target", error_kind: "tls_reset", loss: 100 },
      { probe_country: "CN", probe_region: "", probe_city: "Wuhan", probe_asn: 4837, probe_network: "Unicom", status: "finished", status_code: 200, rtt_avg: 60, loss: 0 },
    ]),
    { cn_total: 3, cn_ok: 2, cn_failed: 1, cn_tls_reset: 1, cn_rate: 66.7 },
  );
});

test("auto-quarantine policy remains unchanged: active relay with 0% CN TLS reachability is NOT quarantined", () => {
  const now = 2_000_000;
  const changes = evaluateRelayQuarantine(
    "https://app.monoid.build",
    [
      { url: "https://zj1.relay.example:43340", target: null, added_at: now - 86_400, quarantined_at: null },
      { url: "https://35.213.0.124", target: null, added_at: now - 86_400, quarantined_at: null },
    ],
    {
      lastSampled: {
        "https://zj1.relay.example:43340": now - 60, // active load reporter
        "https://35.213.0.124": now - 60,
      },
      probes: {
        "https://zj1.relay.example:43340": {
          at: now - 60,
          lines: [
            { probe_country: "CN", probe_region: "", probe_city: "Shanghai", probe_asn: 4134, probe_network: "Chinanet", status: "failed", failure_source: "target", error_kind: "tls_reset", loss: 100 },
          ],
        },
        "https://35.213.0.124": {
          at: now - 60,
          lines: [
            { probe_country: "CN", probe_region: "", probe_city: "Shanghai", probe_asn: 4134, probe_network: "Chinanet", status: "finished", status_code: 200, rtt_avg: 120, loss: 0 },
          ],
        },
      },
    },
    now,
  );
  assert.deepEqual(changes, []);
});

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
