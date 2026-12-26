import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as esbuild from "esbuild";
import { exportPKCS8, generateKeyPair } from "jose";
import type { Env } from "../src/env.ts";

type TracingModule = typeof import("../src/tracing.ts");

let tracingPromise: Promise<TracingModule> | null = null;
function loadTracing(): Promise<TracingModule> {
  if (!tracingPromise) {
    tracingPromise = (async () => {
      const entry = fileURLToPath(new URL("../src/tracing.ts", import.meta.url));
      const built = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "node",
        write: false,
        plugins: [
          {
            name: "stub-cloudflare",
            setup(build) {
              build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cf-stub" }));
              build.onLoad({ filter: /.*/, namespace: "cf-stub" }, () => ({
                contents: "export class DurableObject {}",
                loader: "js",
              }));
            },
          },
        ],
      });
      const code = built.outputFiles[0]!.text;
      return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as Promise<TracingModule>;
    })();
  }
  return tracingPromise;
}

let cachedServiceAccountJson: Promise<string> | null = null;
function makeServiceAccountJson(): Promise<string> {
  if (!cachedServiceAccountJson) {
    cachedServiceAccountJson = (async () => {
      const { privateKey } = await generateKeyPair("RS256", { extractable: true });
      return JSON.stringify({
        project_id: "test-proj",
        client_email: "telemetry@test-proj.iam.gserviceaccount.com",
        private_key: await exportPKCS8(privateKey),
      });
    })();
  }
  return cachedServiceAccountJson;
}

function makeMockEnv(overrides: Partial<Env> = {}): Env {
  return {
    PUBLIC_ORIGIN: "https://app.still.fail",
    TELEMETRY_LIMITS: {
      getByName() {
        return {
          async consume() {
            return true;
          },
        };
      },
    },
    RELAY_LOAD: {
      getByName() {
        return {
          async recordClientMetrics() {},
        };
      },
    },
    ...overrides,
  } as unknown as Env;
}

async function withTelemetryFetch(
  run: (captured: Array<{ url: string; init: RequestInit | undefined; body: any }>) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const captured: Array<{ url: string; init: RequestInit | undefined; body: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify({ access_token: "test-access-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://telemetry.googleapis.com/v1/")) {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      captured.push({ url, init, body });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    await run(captured);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("receiveTraces() and receiveLogs() accept normalized Content-Type and return 400 for missing bodies", async () => {
  const { receiveLogs, receiveTraces } = await loadTracing();
  const env = makeMockEnv();
  const emptySpans = JSON.stringify({ resourceSpans: [] });

  for (const ct of ["Application/JSON; charset=utf-8", "  application/json ; charset=utf-8"]) {
    const res = await receiveTraces(
      new Request("https://app.still.fail/v1/telemetry/traces", {
        method: "POST",
        headers: { "content-type": ct },
        body: emptySpans,
      }),
      env,
      "acc_1",
    );
    assert.equal(res.status, 202, `content-type=${ct}`);
  }

  const missingTracesBody = await receiveTraces(
    new Request("https://app.still.fail/v1/telemetry/traces", {
      method: "POST",
      headers: { "content-type": "application/json" },
    }),
    env,
    "acc_1",
  );
  assert.equal(missingTracesBody.status, 400);
  assert.deepEqual(await missingTracesBody.json(), { error: "invalid_request" });

  const bigTracesBody = await receiveTraces(
    new Request("https://app.still.fail/v1/telemetry/traces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(512 * 1024 + 1),
    }),
    env,
    "acc_1",
  );
  assert.equal(bigTracesBody.status, 413);
  assert.deepEqual(await bigTracesBody.json(), { error: "too_large" });

  const missingLogsBody = await receiveLogs(
    new Request("https://app.still.fail/v1/telemetry/logs", {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=utf-8" },
    }),
    env,
  );
  assert.equal(missingLogsBody.status, 400);
  assert.deepEqual(await missingLogsBody.json(), { error: "invalid_request" });

  const bigLogsBody = await receiveLogs(
    new Request("https://app.still.fail/v1/telemetry/logs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(512 * 1024 + 1),
    }),
    env,
  );
  assert.equal(bigLogsBody.status, 413);
  assert.deepEqual(await bigLogsBody.json(), { error: "too_large" });
});

test("toGoogle() passes AbortSignal timeout and manual redirect to Google Telemetry API", async () => {
  const { recordRootSpan } = await loadTracing();
  const env = makeMockEnv({ GCP_TELEMETRY: await makeServiceAccountJson() });
  await withTelemetryFetch(async (captured) => {
    await recordRootSpan(env, "test.timeout", 1000, 1050, { ok: true }, false);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.init?.redirect, "manual");
    assert.ok(captured[0]!.init?.signal instanceof AbortSignal, "expected AbortSignal timeout on Telemetry API fetch");
    assert.equal(captured[0]!.init?.signal.aborted, false);
  });
});

test("recordCall() and recordRootSpan() guard non-finite or reversed timestamps and invalid Content-Length", async () => {
  const { recordCall, recordRootSpan } = await loadTracing();
  const env = makeMockEnv({ GCP_TELEMETRY: await makeServiceAccountJson() });
  const parent = { trace: "a".repeat(32), span: "b".repeat(16), sampled: true };

  await withTelemetryFetch(async (captured) => {
    await recordCall(
      env,
      parent,
      new Request("https://app.still.fail/v1/me"),
      new Response("", { status: 200, headers: { "content-length": "" } }),
      Number.NaN,
      Number.NaN,
      { bad: Number.NaN, good: 7 },
    );
    await recordCall(
      env,
      parent,
      new Request("https://app.still.fail/v1/me"),
      new Response("", { status: 200, headers: { "content-length": "-5" } }),
      2000,
      1500,
    );
    await recordRootSpan(env, "clock.step", 5000, 4000, { inf: Number.POSITIVE_INFINITY, ok: "yes" }, false);

    assert.equal(captured.length, 3);
    for (const item of captured) {
      const span = item.body.resourceSpans[0].scopeSpans[0].spans[0];
      assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano), "endTimeUnixNano must be >= startTimeUnixNano");
      for (const attr of span.attributes as Array<{ key: string; value: Record<string, unknown> }>) {
        assert.notEqual(attr.value.doubleValue, null, `non-finite double serialized as null for ${attr.key}`);
      }
    }

    const firstAttrs = captured[0]!.body.resourceSpans[0].scopeSpans[0].spans[0].attributes as Array<{ key: string; value: Record<string, unknown> }>;
    assert.equal(firstAttrs.some((a) => a.key === "http.response.body.size"), false);
    assert.equal(firstAttrs.some((a) => a.key === "bad"), false);
    assert.deepEqual(firstAttrs.find((a) => a.key === "good"), { key: "good", value: { intValue: "7" } });

    const secondAttrs = captured[1]!.body.resourceSpans[0].scopeSpans[0].spans[0].attributes as Array<{ key: string; value: Record<string, unknown> }>;
    assert.equal(secondAttrs.some((a) => a.key === "http.response.body.size"), false);

    const thirdAttrs = captured[2]!.body.resourceSpans[0].scopeSpans[0].spans[0].attributes as Array<{ key: string; value: Record<string, unknown> }>;
    assert.equal(thirdAttrs.some((a) => a.key === "inf"), false);
    assert.deepEqual(thirdAttrs.find((a) => a.key === "ok"), { key: "ok", value: { stringValue: "yes" } });
  });
});

test("cloudLogToTelemetry() drops non-finite numeric fields instead of emitting null doubleValue", async () => {
  const { cloudLogToTelemetry } = await loadTracing();
  const env = makeMockEnv({ GCP_TELEMETRY: await makeServiceAccountJson() });
  await withTelemetryFetch(async (captured) => {
    await cloudLogToTelemetry(env, "WARN", "test", "hello", {
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      ok: 1.5,
      count: 3,
    });
    assert.equal(captured.length, 1);
    const attrs = captured[0]!.body.resourceLogs[0].scopeLogs[0].logRecords[0].attributes as Array<{ key: string; value: Record<string, unknown> }>;
    assert.equal(attrs.some((a) => a.key === "log.nan"), false);
    assert.equal(attrs.some((a) => a.key === "log.inf"), false);
    assert.deepEqual(attrs.find((a) => a.key === "log.ok"), { key: "log.ok", value: { doubleValue: 1.5 } });
    assert.deepEqual(attrs.find((a) => a.key === "log.count"), { key: "log.count", value: { intValue: "3" } });
  });
});

test("relayToTelemetry() does not throw on malformed url and drops non-finite numeric fields", async () => {
  const { relayToTelemetry } = await loadTracing();
  const env = makeMockEnv({ GCP_TELEMETRY: await makeServiceAccountJson() });
  await withTelemetryFetch(async (captured) => {
    await relayToTelemetry(env, "not-a-valid-url", { conns: 5, rate: Number.NaN });
    assert.equal(captured.length, 1);
    const resourceAttrs = captured[0]!.body.resourceLogs[0].resource.attributes as Array<{ key: string; value: Record<string, unknown> }>;
    assert.deepEqual(resourceAttrs.find((a) => a.key === "stillfail.relay"), {
      key: "stillfail.relay",
      value: { stringValue: "not-a-valid-url" },
    });
    const recordAttrs = captured[0]!.body.resourceLogs[0].scopeLogs[0].logRecords[0].attributes as Array<{ key: string; value: Record<string, unknown> }>;
    assert.equal(recordAttrs.some((a) => a.key === "log.rate"), false);
    assert.deepEqual(recordAttrs.find((a) => a.key === "log.conns"), { key: "log.conns", value: { intValue: "5" } });
  });
});
