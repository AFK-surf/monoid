// RelayLoad DO and sampleOwnRelay guards: invalid metrics scrape rejection, zero-limit
// exhaustion ratios, stale alarm deletion, corrupt probe JSON tolerance, and alarm tellAdmins resilience.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

interface RelayLoadBundle {
  RelayLoad: new (ctx: unknown, env: unknown) => {
    record: (relay: string, load: Record<string, unknown>) => Record<string, unknown> | null;
    today: (relay: string) => { bytes: number; frames: number };
    recordHubLoad: (load: Record<string, unknown>) => Promise<void>;
    recordClientMetrics: (delta: Record<string, unknown>) => Promise<void>;
    recordProbes: (found: Record<string, unknown[]>) => void;
    recordHttpProbes: (found: Record<string, unknown[]>) => void;
    healthSnapshot: (relays: string[]) => {
      lastSampled: Record<string, number | null>;
      probes: Record<string, { at: number; lines: unknown[] }>;
      httpProbes: Record<string, { at: number; lines: unknown[] }>;
    };
    view: (relays: string[]) => Array<{ url: string; probes?: { at: number; lines: unknown[]; cn?: unknown } }>;
    alarm: () => Promise<void>;
  };
  sampleOwnRelay: (env: unknown) => Promise<string[]>;
  clock: { now: () => number };
  LIMITS: { bytesPerDay: number; framesPerDay: number; connections: number; connectsPerMinute: number };
}

let cachedBundle: Promise<RelayLoadBundle> | null = null;
let bundleDir: string | null = null;

after(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

function loadBundle(): Promise<RelayLoadBundle> {
  if (!cachedBundle) {
    cachedBundle = (async () => {
      const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
      const cfStubPlugin: esbuild.Plugin = {
        name: "cf-stubs",
        setup(build) {
          build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
            path: args.path,
            namespace: "cf-stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "cf-stub" }, () => ({
            loader: "js",
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
          }));
        },
      };
      const built = await esbuild.build({
        stdin: {
          contents: `
            export { RelayLoad, sampleOwnRelay } from "./relay-load.ts";
            export { clock } from "./auth.ts";
            export { LIMITS } from "./limits.ts";
          `,
          resolveDir: cloudSrc,
          loader: "ts",
        },
        bundle: true,
        write: false,
        platform: "node",
        format: "esm",
        banner: {
          js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");',
        },
        plugins: [cfStubPlugin],
      });
      bundleDir = mkdtempSync(join(tmpdir(), "stillfail-relay-load-guards-"));
      copyFileSync(resolve(cloudSrc, "../../pion/rules/js/rules.wasm"), join(bundleDir, "rules.wasm"));
      const file = join(bundleDir, "bundle.mjs");
      writeFileSync(file, built.outputFiles[0]!.text, "utf8");
      return (await import(pathToFileURL(file).href)) as RelayLoadBundle;
    })();
  }
  return cachedBundle;
}

function makeSqliteCtx() {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  let deleteAlarmCalls = 0;
  let txDepth = 0;
  let pendingInit: Promise<unknown> = Promise.resolve();

  const exec = (query: string, ...params: unknown[]) => {
    const trimmed = query.trim();
    if (params.length === 0 && trimmed.includes(";") && !/^\s*SELECT\b/i.test(trimmed)) {
      db.exec(trimmed);
      return {
        toArray: () => [],
        one: () => {
          throw new Error("no rows");
        },
        [Symbol.iterator]: function* () {},
      };
    }
    const stmt = db.prepare(trimmed);
    const returnsRows = /^\s*(?:SELECT|PRAGMA|WITH)\b|\bRETURNING\b/i.test(trimmed);
    const rows = returnsRows ? (stmt.all(...(params as never[])) as Record<string, unknown>[]) : (stmt.run(...(params as never[])), []);
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
        return rows[0]!;
      },
      [Symbol.iterator]: function* () {
        yield* rows;
      },
    };
  };

  const ctx = {
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const p = Promise.resolve().then(fn);
      pendingInit = p.catch(() => undefined);
      return p;
    },
    storage: {
      sql: { exec },
      transactionSync: <T>(fn: () => T): T => {
        const sp = `sp_${++txDepth}`;
        db.exec(txDepth === 1 ? "BEGIN" : `SAVEPOINT ${sp}`);
        try {
          const out = fn();
          db.exec(txDepth === 1 ? "COMMIT" : `RELEASE SAVEPOINT ${sp}`);
          return out;
        } catch (err) {
          db.exec(txDepth === 1 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${sp}`);
          throw err;
        } finally {
          txDepth--;
        }
      },
      getAlarm: async () => alarm,
      setAlarm: async (ts: number) => {
        alarm = ts;
      },
      deleteAlarm: async () => {
        deleteAlarmCalls++;
        alarm = null;
      },
    },
  };

  return {
    db,
    ctx,
    ready: () => pendingInit,
    getAlarm: () => alarm,
    setRawAlarm: (ts: number | null) => {
      alarm = ts;
    },
    deleteAlarmCalls: () => deleteAlarmCalls,
  };
}

function makeMetrics(bytesSent: number, packetsSent: number, accepts = 5, disconnects = 1): string {
  return [
    `relayserver_bytes_sent_total ${bytesSent}`,
    "relayserver_bytes_recv_total 1000",
    `relayserver_send_packets_sent_total ${packetsSent}`,
    "relayserver_send_packets_recv_total 0",
    "relayserver_send_packets_dropped_total 0",
    `relayserver_accepts_total ${accepts}`,
    `relayserver_disconnects_total ${disconnects}`,
  ].join("\n");
}

test("sampleOwnRelay ignores non-metric scrape bodies instead of recording an all-zero reset sample", async () => {
  const { RelayLoad, sampleOwnRelay, clock } = await loadBundle();
  const origNow = clock.now;
  let nowSec = 1_800_000_000;
  clock.now = () => nowSec * 1000;
  const sqlite = makeSqliteCtx();
  const telemetryLogs: Array<Record<string, unknown>> = [];
  const origFetch = globalThis.fetch;
  const gcpTelemetry = JSON.stringify({
    project_id: "stillfail-test",
    client_email: "relay-load-test@stillfail-test.iam.gserviceaccount.com",
    private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
  });

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url.includes("oauth2.googleapis.com")) {
      return Response.json({ access_token: "tok", expires_in: 3600 });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      resourceLogs?: Array<{ scopeLogs?: Array<{ logRecords?: Array<{ attributes?: Array<{ key: string; value: Record<string, unknown> }> }> }> }>;
    };
    const rec = body.resourceLogs?.[0]?.scopeLogs?.[0]?.logRecords?.[0];
    if (rec?.attributes) {
      telemetryLogs.push(
        Object.fromEntries(
          rec.attributes.map((a) => [a.key, a.value.intValue ?? a.value.doubleValue ?? a.value.boolValue ?? a.value.stringValue]),
        ),
      );
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  try {
    const own = "https://app.still.fail";
    let nextMetrics: string | null = makeMetrics(50_000, 500, 5, 1);
    const loadDo = new RelayLoad(sqlite.ctx, { PUBLIC_ORIGIN: own });
    await sqlite.ready();
    const env = {
      PUBLIC_ORIGIN: own,
      GCP_TELEMETRY: gcpTelemetry,
      RELAY: { getByName: () => ({ metrics: async () => nextMetrics }) },
      RELAY_LOAD: { getByName: () => loadDo },
      RELAY_BUDGET: {
        getByName: () => ({
          standing: async () => ({
            bytes: 0,
            frames: 0,
            limitBytes: 100_000_000,
            limitFrames: 100_000_000,
            exhausted: false,
          }),
        }),
      },
    };

    // 1. Valid scrape at t=0.
    await sampleOwnRelay(env);
    // 2. Corrupt/non-Prometheus scrape at t=60: must be treated as scrape_error, NOT recorded as all-zero sample!
    nowSec += 60;
    nextMetrics = "<html>502 Bad Gateway</html>";
    await sampleOwnRelay(env);
    // 3. Valid scrape at t=120 with +10,000 bytes and +100 frames.
    nowSec += 60;
    nextMetrics = makeMetrics(60_000, 600, 6, 1);
    await sampleOwnRelay(env);

    const sampleCount = (sqlite.db.prepare("SELECT COUNT(*) AS n FROM samples").get() as { n: number }).n;
    assert.equal(sampleCount, 2, "invalid metrics scrape must not write an all-zero sample");
    assert.deepEqual(loadDo.today(own), { bytes: 10_000, frames: 100 }, "daily totals must not double-count via a fake zero reset");
    assert.equal(telemetryLogs[1]?.["log.scrape_error"], "invalid_metrics");
    assert.equal(telemetryLogs[1]?.["log.running"], undefined);
  } finally {
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlite.db.close();
  }
});

test("sampleOwnRelay guards zero budget limits in legacy admit fallback and exhaustion ratio checks", async () => {
  const { RelayLoad, sampleOwnRelay, clock, LIMITS } = await loadBundle();
  const origNow = clock.now;
  clock.now = () => 1_800_000_000_000;
  const sqlite = makeSqliteCtx();
  try {
    const own = "https://app.still.fail";
    const loadDo = new RelayLoad(sqlite.ctx, { PUBLIC_ORIGIN: own });
    await sqlite.ready();

    // Case A: legacy RelayBudget without standing(), admit() refuses with bytes near limit and frames === 0.
    const legacyFull = await sampleOwnRelay({
      PUBLIC_ORIGIN: own,
      RELAY: { getByName: () => ({ metrics: async () => null }) },
      RELAY_LOAD: { getByName: () => loadDo },
      RELAY_BUDGET: {
        getByName: () => ({
          standing: async () => {
            throw new TypeError("standing not implemented");
          },
          admit: async () => ({
            open: 0,
            dialing: 0,
            connects: 0,
            bytes: Math.floor(LIMITS.bytesPerDay * 0.9),
            frames: 0,
            running: false,
          }),
        }),
      },
    });
    assert.deepEqual(legacyFull, ["bytes"], "legacy fallback with frames=0 must not set limitFrames=0 and falsely report frames");

    // Case B: standing() reports exhausted with limitFrames === 0 and bytes > 0.
    const zeroLimitFull = await sampleOwnRelay({
      PUBLIC_ORIGIN: own,
      RELAY: { getByName: () => ({ metrics: async () => null }) },
      RELAY_LOAD: { getByName: () => loadDo },
      RELAY_BUDGET: {
        getByName: () => ({
          standing: async () => ({
            bytes: 500,
            frames: 0,
            limitBytes: 1000,
            limitFrames: 0,
            exhausted: true,
          }),
        }),
      },
    });
    assert.deepEqual(zeroLimitFull, ["bytes"], "zero limitFrames must not trigger 0>=0 or 0/0 NaN frames exhaustion");
  } finally {
    clock.now = origNow;
    sqlite.db.close();
  }
});

test("RelayLoad.#scheduleAlarm deletes a stale DO alarm when alarm_due becomes empty after pruning", async () => {
  const { RelayLoad, clock } = await loadBundle();
  const origNow = clock.now;
  let nowSec = 1_800_000_000;
  clock.now = () => nowSec * 1000;
  const sqlite = makeSqliteCtx();
  try {
    const loadDo = new RelayLoad(sqlite.ctx, {
      PUBLIC_ORIGIN: "https://app.still.fail",
      DIRECTORY: { getByName: () => ({ tellAdmins: async () => {} }) },
    });
    await sqlite.ready();
    await loadDo.recordClientMetrics({
      metrics: { counts: { hangs: 1 }, histograms: {} },
      dims: [{ kind: "platform", dim: "web", samples: 1, bytes: 0, ms: 0 }],
    });
    assert.notEqual(sqlite.getAlarm(), null);

    // Advance past 8-day retention and keep an existing pending alarm armed before running alarm().
    nowSec += 9 * 86_400;
    sqlite.setRawAlarm((nowSec + 600) * 1000);
    await loadDo.alarm();

    const remaining = (sqlite.db.prepare("SELECT COUNT(*) AS n FROM alarm_due").get() as { n: number }).n;
    assert.equal(remaining, 0);
    assert.equal(sqlite.getAlarm(), null, "stale DO alarm must be deleted when alarm_due is empty");
    assert.equal(sqlite.deleteAlarmCalls(), 1);
  } finally {
    clock.now = origNow;
    sqlite.db.close();
  }
});

test("RelayLoad.healthSnapshot and view ignore corrupt or non-array probe rows without breaking healthy relays", async () => {
  const { RelayLoad, clock } = await loadBundle();
  const origNow = clock.now;
  const nowSec = 1_800_000_000;
  clock.now = () => nowSec * 1000;
  const sqlite = makeSqliteCtx();
  try {
    const GOOD = "https://good.relay.example";
    const CORRUPT = "https://corrupt.relay.example";
    const NON_ARRAY = "https://nonarray.relay.example";
    const loadDo = new RelayLoad(sqlite.ctx, { PUBLIC_ORIGIN: "https://app.still.fail" });
    await sqlite.ready();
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
    loadDo.recordProbes({ [GOOD]: [okLine] });
    loadDo.recordHttpProbes({ [GOOD]: [{ ...okLine, rtt_ms: 40 }] });

    // Inject corrupt JSON and non-array JSON rows directly into SQLite.
    sqlite.db.prepare("INSERT OR REPLACE INTO probes (relay, at, lines) VALUES (?, ?, ?)").run(CORRUPT, nowSec, "{not-json");
    sqlite.db.prepare("INSERT OR REPLACE INTO probes (relay, at, lines) VALUES (?, ?, ?)").run(NON_ARRAY, nowSec, '{"not":"array"}');
    sqlite.db.prepare("INSERT OR REPLACE INTO http_probes (relay, at, lines) VALUES (?, ?, ?)").run(CORRUPT, nowSec, "{not-json");

    const snapshot = loadDo.healthSnapshot([CORRUPT, NON_ARRAY, GOOD]);
    assert.equal(snapshot.probes[CORRUPT], undefined);
    assert.equal(snapshot.probes[NON_ARRAY], undefined);
    assert.equal(snapshot.httpProbes[CORRUPT], undefined);
    assert.equal(snapshot.probes[GOOD]?.lines.length, 1);
    assert.equal(snapshot.httpProbes[GOOD]?.lines.length, 1);

    const views = loadDo.view([CORRUPT, NON_ARRAY, GOOD]);
    assert.equal(views.length, 3);
    assert.equal(views[0]?.probes, undefined);
    assert.equal(views[1]?.probes, undefined);
    assert.equal(views[2]?.probes?.lines.length, 1);
    assert.ok(views[2]?.probes?.cn);
  } finally {
    clock.now = origNow;
    sqlite.db.close();
  }
});

test("RelayLoad.alarm resolves cleanly when Directory.tellAdmins fails transiently", async () => {
  const { RelayLoad, clock } = await loadBundle();
  const origNow = clock.now;
  let nowSec = 1_800_000_000;
  clock.now = () => nowSec * 1000;
  const sqlite = makeSqliteCtx();
  let tellAttempts = 0;
  try {
    const loadDo = new RelayLoad(sqlite.ctx, {
      PUBLIC_ORIGIN: "https://app.still.fail",
      DIRECTORY: {
        getByName: () => ({
          tellAdmins: async () => {
            tellAttempts++;
            throw new Error("Directory overloaded");
          },
        }),
      },
    });
    await sqlite.ready();
    await loadDo.recordClientMetrics({
      metrics: { counts: { hangs: 1 }, histograms: {} },
      dims: [{ kind: "platform", dim: "web", samples: 1, bytes: 0, ms: 0 }],
    });
    nowSec += 120;
    await assert.doesNotReject(() => loadDo.alarm());
    assert.equal(tellAttempts, 1);
  } finally {
    clock.now = origNow;
    sqlite.db.close();
  }
});
