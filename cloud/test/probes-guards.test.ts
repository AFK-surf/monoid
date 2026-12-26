// Probes guards: measurement ID path/query rejection, non-negative timings and ASNs,
// duplicate relay deduplication, empty/malformed results omission, and plain-object validation.
import assert from "node:assert/strict";
import test from "node:test";
import { classifyProbeError, LOCATIONS, probeRelays, probeRelaysHttp, summarizeCnProbe } from "../src/probes.ts";

test("probeRelays and probeRelaysHttp reject path, query, fragment, traversal, and whitespace measurement IDs", async () => {
  const badIds = ["../other", "a/b", "m-1?x=1", "m-1#frag", "bad id", "..", ".", "x".repeat(129)];
  const postLocations: unknown[] = [];
  const getUrls: string[] = [];
  let idx = 0;

  const scheduledFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { target: string; locations: unknown };
      postLocations.push(body.locations);
      if (idx < badIds.length) return Response.json({ id: badIds[idx++] }, { status: 202 });
      return Response.json({ id: "m-good.relay" }, { status: 202 });
    }
    getUrls.push(input);
    return Response.json({
      id: "m-good.relay",
      status: "finished",
      results: [
        {
          probe: { country: "CN", state: null, city: "Shanghai", asn: 4134, network: "Chinanet" },
          result: { status: "finished", statusCode: 200, timings: { total: 45, tcp: 15, tls: 20 } },
        },
      ],
    });
  };

  const relays = [...badIds.map((_, i) => `https://bad-${i}.relay.example`), "https://good.relay.example"];
  const found = await probeRelays(relays, scheduledFetch, async () => {});
  assert.deepEqual([...found.keys()], ["https://good.relay.example"]);
  assert.deepEqual(getUrls, ["https://api.globalping.io/v1/measurements/m-good.relay"]);
  assert.equal(postLocations.length, relays.length);
  for (const loc of postLocations) {
    assert.deepEqual(loc, LOCATIONS, "rejected measurement IDs must not become `locations` for later relays");
  }

  let httpWaited = false;
  const httpGets: string[] = [];
  const httpFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") return Response.json({ id: "../escape?k=v", probesCount: 1 }, { status: 202 });
    httpGets.push(input);
    return Response.json({ status: "finished", results: [] });
  };
  const httpFound = await probeRelaysHttp(["https://bad.relay.example"], httpFetch, async () => {
    httpWaited = true;
  });
  assert.equal(httpFound.size, 0);
  assert.equal(httpWaited, false);
  assert.deepEqual(httpGets, []);
});

test("negative timing sentinels and invalid ASNs are ignored and do not misclassify TCP resets as tls_reset", async () => {
  assert.equal(classifyProbeError("read ECONNRESET", undefined, { tcp_ms: -1, protocol: "HTTPS" }), "tcp_reset");

  const scheduledFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") return Response.json({ id: "m-neg" }, { status: 202 });
    return Response.json({
      id: "m-neg",
      status: "finished",
      results: [
        {
          probe: { country: "CN", state: null, city: "Shanghai", asn: -1, network: "Chinanet" },
          result: {
            status: "failed",
            failureSource: "target",
            rawOutput: "read ECONNRESET",
            timings: { total: 40, tcp: -1, tls: null },
          },
        },
        {
          probe: { country: "HK", state: null, city: "Hong Kong", asn: 9269.5, network: "HKBN" },
          result: {
            status: "finished",
            statusCode: 200,
            timings: { total: -5, dns: -1, tcp: -2, tls: -3, firstByte: -4 },
          },
        },
      ],
    });
  };

  const found = await probeRelays(["https://neg.relay.example"], scheduledFetch, async () => {});
  const lines = found.get("https://neg.relay.example")!;
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.probe_asn, 0);
  assert.equal(lines[0]!.tcp_ms, undefined);
  assert.equal(lines[0]!.error_kind, "tcp_reset");
  assert.equal(summarizeCnProbe(lines)?.cn_tls_reset, 0);

  assert.equal(lines[1]!.probe_asn, 0);
  assert.equal(lines[1]!.total_ms, undefined);
  assert.equal(lines[1]!.tcp_ms, undefined);
  assert.equal(lines[1]!.rtt_avg, undefined);

  const httpFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") return Response.json({ id: "h-neg", probesCount: 1 }, { status: 202 });
    return Response.json({
      id: "h-neg",
      status: "finished",
      results: [
        {
          probe: { country: "JP", state: null, city: "Tokyo", asn: -42, network: "IIJ" },
          result: { status: "finished", statusCode: 200, timings: { total: -10 } },
        },
      ],
    });
  };
  const httpFound = await probeRelaysHttp(["https://neg.relay.example"], httpFetch, async () => {});
  const httpLines = httpFound.get("https://neg.relay.example")!;
  assert.equal(httpLines.length, 1);
  assert.equal(httpLines[0]!.probe_asn, 0);
  assert.equal(httpLines[0]!.rtt_ms, undefined);
});

test("probeRelays and probeRelaysHttp deduplicate duplicate relay URLs before creating measurements", async () => {
  let scheduledPosts = 0;
  let scheduledGets = 0;
  const scheduledFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      scheduledPosts++;
      return Response.json({ id: `m-${scheduledPosts}` }, { status: 202 });
    }
    scheduledGets++;
    return Response.json({
      status: "finished",
      results: [
        {
          probe: { country: "HK", state: null, city: "Hong Kong", asn: 9269, network: "HKBN" },
          result: { status: "finished", statusCode: 200, timings: { total: 50, tcp: 20 } },
        },
      ],
    });
  };
  const found = await probeRelays(["https://dup.relay.example", "https://dup.relay.example"], scheduledFetch, async () => {});
  assert.equal(scheduledPosts, 1);
  assert.equal(scheduledGets, 1);
  assert.deepEqual([...found.keys()], ["https://dup.relay.example"]);

  let httpPosts = 0;
  let httpGets = 0;
  const httpFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      httpPosts++;
      return Response.json({ id: `h-${httpPosts}`, probesCount: 1 }, { status: 202 });
    }
    httpGets++;
    return Response.json({
      status: "finished",
      results: [
        {
          probe: { country: "US", state: null, city: "San Jose", asn: 13335, network: "Cloudflare" },
          result: { status: "finished", statusCode: 200, timings: { total: 30 } },
        },
      ],
    });
  };
  const httpFound = await probeRelaysHttp(["https://dup.relay.example", "https://dup.relay.example"], httpFetch, async () => {});
  assert.equal(httpPosts, 1);
  assert.equal(httpGets, 1);
  assert.deepEqual([...httpFound.keys()], ["https://dup.relay.example"]);
});

test("probeRelays omits relays whose measurement returns empty or malformed results", async () => {
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { target: string };
      return Response.json({ id: `m-${body.target}` }, { status: 202 });
    }
    if (input.endsWith("/m-empty.relay.example")) {
      return Response.json({ status: "finished", results: [] });
    }
    return Response.json({ status: "finished", results: [null, "bad", { probe: null, result: null }] });
  };

  const found = await probeRelays(["https://empty.relay.example", "https://bad.relay.example"], fetch, async () => {});
  assert.equal(found.size, 0, "relays with zero valid parsed lines must be omitted from the map");
});

test("lineOf and httpLineOf reject array-shaped probe and result entries", async () => {
  const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") return Response.json({ id: "h-arr", probesCount: 2 }, { status: 202 });
    return Response.json({
      id: "h-arr",
      status: "finished",
      results: [
        {
          probe: { country: "CN", state: null, city: "Shanghai", asn: 4134, network: "Chinanet" },
          result: { status: "failed", failureSource: "target" },
        },
        { probe: [], result: [] },
      ],
    });
  };

  const httpFound = await probeRelaysHttp(["https://arr.relay.example"], fetch, async () => {});
  assert.equal(httpFound.size, 0, "array-shaped probe/result must be dropped so partial failures cannot settle");

  const scheduledFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") return Response.json({ id: "m-arr" }, { status: 202 });
    return Response.json({
      id: "m-arr",
      status: "finished",
      results: [[], { probe: [], result: [] }],
    });
  };
  const scheduledFound = await probeRelays(["https://arr.relay.example"], scheduledFetch, async () => {});
  assert.equal(scheduledFound.size, 0);
});
