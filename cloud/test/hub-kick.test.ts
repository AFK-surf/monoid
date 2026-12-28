import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import esbuild from "esbuild";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import type { Env } from "../src/env.ts";
import {
  CREDENTIAL_ISSUER,
  HUB_KICK_JWT_TYPE,
  HUB_KICK_MAX_BODY_BYTES,
  HUB_KICK_TTL_SEC,
  generateHubSigningSeed,
  hubKickUrl,
  hubPublicKeyFromSeed,
  signHubJwtWithSeed,
  signHubKickJwtWithSeed,
  validKeyHex,
} from "../src/grants.ts";
import { clock } from "../src/auth.ts";
import { DirectoryHub } from "../src/directory/hub.ts";
import { initSchema } from "../src/directory/schema.ts";
import { MOVE_SKIPPED } from "../src/directory/types.ts";
import { directoryDb } from "./_directory-db.ts";

type HubKeyEntry = { kid: string; alg?: string; public_key: string };

type KickVerificationResult =
  | { ok: true; header: Record<string, unknown>; payload: Record<string, unknown> }
  | { ok: false; status: number; reason: string };

function b64urlDecodeStrict(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const buf = Buffer.from(padded, "base64");
  if (buf.toString("base64url") !== text) return null;
  return new Uint8Array(buf);
}

/** Strict Contract A v1 verifier matching W5 Cue's `POST /v1/hub/kick` validation rules. */
function verifyKickJws(
  rawBody: string | Uint8Array,
  expectedAud: string,
  keys: HubKeyEntry[],
  nowSec: number,
): KickVerificationResult {
  const bytes = typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
  if (bytes.byteLength > HUB_KICK_MAX_BODY_BYTES) return { ok: false, status: 413, reason: "too_large" };
  const token = typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody);
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { ok: false, status: 400, reason: "malformed_jws" };
  }
  const headBytes = b64urlDecodeStrict(parts[0]!);
  const bodyBytes = b64urlDecodeStrict(parts[1]!);
  const sigBytes = b64urlDecodeStrict(parts[2]!);
  if (!headBytes || !bodyBytes || !sigBytes) return { ok: false, status: 400, reason: "malformed_b64url" };

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(headBytes));
    payload = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return { ok: false, status: 400, reason: "malformed_json" };
  }

  if (header.alg !== "ML-DSA-87") return { ok: false, status: 401, reason: "bad_alg" };
  if (header.typ !== HUB_KICK_JWT_TYPE) return { ok: false, status: 401, reason: "bad_typ" };
  if (typeof header.kid !== "string" || header.kid.length === 0) return { ok: false, status: 401, reason: "missing_kid" };

  const matched = keys.find((k) => k.kid === header.kid);
  if (!matched) return { ok: false, status: 401, reason: "unknown_kid" };
  const pubBytes = b64urlDecodeStrict(matched.public_key);
  if (!pubBytes || pubBytes.length !== 2592 || sigBytes.length !== 4627) {
    return { ok: false, status: 401, reason: "bad_key_or_sig_length" };
  }

  const ok = ml_dsa87.verify(sigBytes, new TextEncoder().encode(`${parts[0]}.${parts[1]}`), pubBytes);
  if (!ok) return { ok: false, status: 401, reason: "bad_signature" };

  const required = ["iss", "aud", "sub", "workspace", "device", "cutoff", "iat", "exp", "jti"];
  for (const field of required) {
    if (!(field in payload) || payload[field] === undefined || payload[field] === null) {
      return { ok: false, status: 401, reason: "missing_field" };
    }
  }
  if (payload.iss !== CREDENTIAL_ISSUER) return { ok: false, status: 401, reason: "bad_iss" };
  if (payload.aud !== expectedAud) return { ok: false, status: 401, reason: "bad_aud" };
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.startsWith("cli-")) {
    return { ok: false, status: 401, reason: "bad_sub" };
  }
  if (typeof payload.workspace !== "string" || payload.workspace.length === 0) {
    return { ok: false, status: 401, reason: "bad_workspace" };
  }
  if (payload.device !== "*" && !validKeyHex(payload.device)) {
    return { ok: false, status: 401, reason: "bad_device" };
  }
  if (typeof payload.jti !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(payload.jti)) {
    return { ok: false, status: 401, reason: "bad_jti" };
  }

  const cutoff = payload.cutoff;
  const iat = payload.iat;
  const exp = payload.exp;
  if (!Number.isSafeInteger(cutoff) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) {
    return { ok: false, status: 401, reason: "non_integer_time" };
  }
  if ((cutoff as number) > (iat as number)) return { ok: false, status: 401, reason: "cutoff_after_iat" };
  if ((iat as number) > nowSec + 5) return { ok: false, status: 401, reason: "iat_in_future" };
  if (nowSec >= (exp as number) + 5) return { ok: false, status: 401, reason: "expired" };
  if ((exp as number) - (iat as number) > 120 || (exp as number) <= (iat as number)) {
    return { ok: false, status: 401, reason: "bad_ttl" };
  }

  return { ok: true, header, payload };
}

test("golden vectors fixture: Contract A v1 ML-DSA-87 vectors verify and reject as specified", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/hub-kick-vectors.json", import.meta.url), "utf8"));
  assert.equal(fixture.seed_hex, "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20");
  assert.equal(fixture.kid, "k-test-v1");
  assert.equal(fixture.aud, "http://127.0.0.1:18080/v1/hub/kick");
  assert.equal(fixture.sub, "acc_test_1");
  assert.equal(fixture.workspace, "ws_ent_1");
  assert.equal(fixture.device, "*");
  assert.equal(fixture.cutoff, 1700000000);
  assert.equal(fixture.iat, 1700000005);
  assert.equal(fixture.exp, 1700000065);
  assert.equal(fixture.jti, "0123456789abcdefghijkl");

  const seedB64 = Buffer.from(fixture.seed_hex, "hex").toString("base64url");
  assert.equal(hubPublicKeyFromSeed(seedB64), fixture.public_key_b64url);
  assert.equal(fixture.public_key_bytes, 2592);
  assert.equal(fixture.signature_bytes, 4627);

  const keys: HubKeyEntry[] = [{ kid: fixture.kid, public_key: fixture.public_key_b64url }];

  const validRes = verifyKickJws(fixture.valid.token, fixture.aud, keys, fixture.valid.now_sec);
  assert.equal(validRes.ok, true);
  if (validRes.ok) {
    assert.equal(validRes.header.kid, fixture.kid);
    assert.equal(validRes.header.typ, HUB_KICK_JWT_TYPE);
    assert.equal(validRes.payload.sub, fixture.sub);
    assert.equal(validRes.payload.workspace, fixture.workspace);
    assert.equal(validRes.payload.device, "*");
    assert.equal(validRes.payload.cutoff, fixture.cutoff);
    assert.equal(validRes.payload.iat, fixture.iat);
    assert.equal(validRes.payload.exp, fixture.exp);
    assert.equal(validRes.payload.jti, fixture.jti);
  }

  const explicitRes = verifyKickJws(fixture.valid_explicit_device.token, fixture.aud, keys, fixture.valid_explicit_device.now_sec);
  assert.equal(explicitRes.ok, true);
  if (explicitRes.ok) {
    assert.equal(explicitRes.payload.device, fixture.explicit_device);
    assert.equal(validKeyHex(explicitRes.payload.device), true);
  }

  const expectedInvalidNames = [
    "tampered_payload",
    "tampered_signature",
    "expired",
    "wrong_aud",
    "wrong_typ",
    "wrong_kid",
    "missing_field",
    "cutoff_after_iat",
  ] as const;
  for (const name of expectedInvalidNames) {
    const vec = fixture.invalid[name];
    assert.ok(vec, `missing invalid vector ${name}`);
    const res = verifyKickJws(vec.token, fixture.aud, keys, vec.now_sec);
    assert.equal(res.ok, false, `vector ${name} must be rejected`);
    if (!res.ok) {
      assert.equal(res.status, vec.expected_status, `vector ${name} status`);
      assert.equal(res.reason, vec.reason, `vector ${name} reason`);
    }
  }

  assert.equal(MOVE_SKIPPED.has("hub_kick_outbox"), true);
  assert.equal(MOVE_SKIPPED.has("hub_kick_cutoffs"), true);
});

test("hubKickUrl and signHubKickJwtWithSeed enforce URL normalization and claim guards", () => {
  assert.equal(hubKickUrl("wss://hub.example.test/v1/hub/ws"), "https://hub.example.test/v1/hub/kick");
  assert.equal(hubKickUrl("wss://hub.example.test:8443/custom/prefix/ws?a=1#frag"), "https://hub.example.test:8443/v1/hub/kick");
  assert.equal(hubKickUrl("ws://127.0.0.1:18080/v1/hub/ws", true), "http://127.0.0.1:18080/v1/hub/kick");
  assert.equal(hubKickUrl("ws://localhost:18080/v1/hub/ws", true), "http://localhost:18080/v1/hub/kick");
  assert.equal(hubKickUrl("ws://[::1]:18080/v1/hub/ws", true), "http://[::1]:18080/v1/hub/kick");
  assert.equal(hubKickUrl("ws://127.0.0.1:18080/v1/hub/ws", false), null);
  assert.equal(hubKickUrl("ws://hub.example.test/v1/hub/ws", true), null);
  assert.equal(hubKickUrl("wss://user:pass@hub.example.test/v1/hub/ws", true), null);
  assert.equal(hubKickUrl("https://203.0.113.10/v1/hub/ws", false), null);

  const seed = generateHubSigningSeed();
  const base = { aud: "https://hub.example.test/v1/hub/kick", sub: "acc_1", workspace: "ws_1", device: "*", cutoff: 1700000000, iat: 1700000005 };
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, sub: "cli-deadbeef" }, "k1"), /cli-/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, device: "ABCDEF".padEnd(64, "0") }, "k1"), /device/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, device: "not-hex" }, "k1"), /device/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, cutoff: 1700000010, iat: 1700000005 }, "k1"), /cutoff/);
  assert.throws(() => signHubKickJwtWithSeed(seed, base, ""), /kid/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, workspace: "" }, "k1"), /workspace/);

  const signed = signHubKickJwtWithSeed(seed, base, "k1");
  assert.equal(signed.exp, base.iat + HUB_KICK_TTL_SEC);
  assert.match(signed.jti, /^[A-Za-z0-9_-]{22}$/);
});

async function loadAlarmBundle(): Promise<{
  DirectoryHub: new (db: unknown, host: unknown) => {
    nextKickAt(): number | null;
    flushKicks(): Promise<void>;
    kicksSettled(): Promise<void>;
  };
  DirectorySockets: new (db: unknown, host: unknown, meshEvents: unknown) => {
    alarm(sweepFn: (now: number) => boolean): Promise<void>;
    settled(): Promise<void>;
    arm(): Promise<void>;
  };
  initSchema: (db: unknown, runMigrations: { freePlan(): void; stationMembers(): void; stationCapFloor(): void }) => void;
  clock: { now: () => number };
}> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const cloudSrc = resolve(testDir, "../src");
  const cfStubPlugin: esbuild.Plugin = {
    name: "cf-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
        path: args.path,
        namespace: "cf-stub",
      }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
        if (args.path === "cloudflare:workers") {
          return {
            loader: "js",
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
          };
        }
        return {
          loader: "js",
          contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
        };
      });
    },
  };
  const built = await esbuild.build({
    stdin: {
      contents: `
        export { DirectoryHub } from "./directory/hub.ts";
        export { DirectorySockets } from "./directory/sockets.ts";
        export { initSchema } from "./directory/schema.ts";
        export { clock } from "./auth.ts";
      `,
      resolveDir: cloudSrc,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [cfStubPlugin],
  });
  const code = built.outputFiles[0]!.text;
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(url)) as Awaited<ReturnType<typeof loadAlarmBundle>>;
}

test("P1-new + P2-1 + P2-2: alarm() returns immediately while push is held, nextKickAt() returns null during drain, and backoff alarm arms after 503", async () => {
  const { DirectoryHub, DirectorySockets, initSchema, clock } = await loadAlarmBundle();
  // Use Node's built-in SQLite via dynamic import so tsgo keeps compiling under @types/node 22.
  const sqlite = (await import("node:sqlite" as string)) as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...params: unknown[]): { changes: number; lastInsertRowid: number };
        all(...params: unknown[]): Array<Record<string, unknown>>;
        get(...params: unknown[]): Record<string, unknown> | undefined;
      };
      close(): void;
    };
  };
  const sqlDb = new sqlite.DatabaseSync(":memory:");
  let scheduledAlarm: number | null = null;
  const nowSec = Math.floor(Date.now() / 1000) + 100;
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  clock.now = () => nowSec * 1000;

  let pushStartedResolve!: () => void;
  const pushStarted = new Promise<void>((resolve) => {
    pushStartedResolve = resolve;
  });
  let releasePush!: (res: Response) => void;
  const heldPush = new Promise<Response>((resolve) => {
    releasePush = resolve;
  });
  let fetchCalls = 0;

  globalThis.fetch = (async () => {
    fetchCalls += 1;
    pushStartedResolve();
    return heldPush;
  }) as typeof fetch;

  try {
    const db = {
      ctx: {
        storage: {
          getAlarm: async () => scheduledAlarm,
          setAlarm: async (ms: number) => {
            scheduledAlarm = ms;
          },
          transactionSync: <T>(fn: () => T): T => fn(),
          sql: {
            exec: (sql: string, ...params: unknown[]) => {
              if (params.length === 0 && !/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)) {
                sqlDb.exec(sql);
                return { toArray: () => [], one: () => undefined };
              }
              const stmt = sqlDb.prepare(sql);
              if (/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)) {
                const rows = stmt.all(...params);
                return {
                  toArray: () => rows,
                  one: () => rows[0],
                };
              }
              stmt.run(...params);
              return { toArray: () => [], one: () => undefined };
            },
          },
        },
        getWebSockets: () => [],
      },
      env: {},
      lowerEmails: () => {},
      one: (sql: string, ...params: unknown[]) => sqlDb.prepare(sql).get(...params) ?? null,
      rows: (sql: string, ...params: unknown[]) => sqlDb.prepare(sql).all(...params),
      run: (sql: string, ...params: unknown[]) => (params.length === 0 ? sqlDb.exec(sql) : sqlDb.prepare(sql).run(...params)),
    };

    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    const seed = generateHubSigningSeed();
    db.run(
      `INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by)
       VALUES (1, ?, 'allowlist', ?, 'k-alarm', ?, 'alice@example.test')`,
      "https://hub-held.example.test/v1/hub/ws",
      seed,
      nowSec,
    );
    db.run(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
      "https://hub-held.example.test/v1/hub/kick",
      "acc_held_1",
      "ws_held_1",
      nowSec,
      nowSec,
      nowSec,
    );

    let hub!: InstanceType<typeof DirectoryHub>;
    let sockets!: InstanceType<typeof DirectorySockets>;
    const host = {
      flushHubKicks: () => hub.flushKicks(),
      nextHubKickAt: () => hub.nextKickAt(),
      hubKicksSettled: () => hub.kicksSettled(),
      scheduleAlarm: async (atMs: number) => {
        if (scheduledAlarm === null || atMs < scheduledAlarm) scheduledAlarm = atMs;
      },
    };
    hub = new DirectoryHub(db, host);
    sockets = new DirectorySockets(db, host, {});

    // 1. Trigger alarm() while push stays held.
    let alarmReturned = false;
    const alarmPromise = sockets.alarm(() => false).then(() => {
      alarmReturned = true;
    });
    await pushStarted;
    assert.equal(fetchCalls, 1, "push fetch must be in flight");

    // 2. alarm() MUST return BEFORE the held push resolves (void, not await) — bounded microtask/setImmediate turns, zero timers.
    for (let i = 0; i < 10 && !alarmReturned; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(alarmReturned, true, "alarm() must return immediately without awaiting in-flight flushHubKicks()");
    await alarmPromise;

    // 3. While push is still held (#kickFlushing !== null), alarm() MUST NOT arm an immediate tight-loop alarm!
    assert.equal(
      scheduledAlarm,
      null,
      `alarm during in-flight kick drain must not arm an alarm when no other work is due, got ${scheduledAlarm}`,
    );
    assert.equal(hub.nextKickAt(), null, "nextKickAt() must return null while drain is in flight");

    // 4. Release push with transient 503 Retry-After: 25s, wait for drain to settle, verify exact backoff alarm.
    releasePush(new Response("unavailable", { status: 503, headers: { "retry-after": "25" } }));
    await hub.kicksSettled();

    const expectedNextAt = nowSec + 25;
    const row = db.one("SELECT state, tries, next_at, last_status FROM hub_kick_outbox") as {
      state: string;
      tries: number;
      next_at: number;
      last_status: number;
    };
    assert.equal(row.state, "pending");
    assert.equal(row.tries, 1);
    assert.equal(row.last_status, 503);
    assert.equal(row.next_at, expectedNextAt);
    assert.equal(scheduledAlarm, expectedNextAt * 1000, "alarm must be armed precisely at deferred retry next_at");
    assert.equal(hub.nextKickAt(), expectedNextAt, "nextKickAt() resumes reporting pending retry once drain ends");

    // Also verify P2-2: rejected flushHubKicks() inside alarm() is caught (no unhandled rejection).
    const origError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    const origFlush = hub.flushKicks.bind(hub);
    hub.flushKicks = () => Promise.reject(new Error("simulated_flush_rejection"));
    try {
      await sockets.alarm(() => false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(
        logged.some((a) => String(a[0]).includes("hub kick flush failed")),
        "alarm() must catch and log rejected flushHubKicks()",
      );
    } finally {
      hub.flushKicks = origFlush;
      console.error = origError;
    }
  } finally {
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlDb.close();
  }
});

test("DirectoryHub.#drainKicks advances next_at on newly enqueued kicks for an already-failed aud so backoff alarm does not spin", async () => {
  const { DirectoryHub, initSchema, clock } = await loadAlarmBundle();
  const sqlite = (await import("node:sqlite" as string)) as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...params: unknown[]): { changes: number; lastInsertRowid: number };
        all(...params: unknown[]): Array<Record<string, unknown>>;
        get(...params: unknown[]): Record<string, unknown> | undefined;
      };
      close(): void;
    };
  };

  const makeHarness = () => {
    const sqlDb = new sqlite.DatabaseSync(":memory:");
    const db = {
      ctx: {
        storage: {
          getAlarm: async () => null,
          setAlarm: async () => {},
          transactionSync: <T>(fn: () => T): T => fn(),
          sql: {
            exec: (sql: string, ...params: unknown[]) => {
              if (params.length === 0 && !/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)) {
                sqlDb.exec(sql);
                return { toArray: () => [], one: () => undefined };
              }
              const stmt = sqlDb.prepare(sql);
              if (/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)) {
                const rows = stmt.all(...params);
                return { toArray: () => rows, one: () => rows[0] };
              }
              stmt.run(...params);
              return { toArray: () => [], one: () => undefined };
            },
          },
        },
        getWebSockets: () => [],
      },
      env: {},
      lowerEmails: () => {},
      one: (sql: string, ...params: unknown[]) => sqlDb.prepare(sql).get(...params) ?? null,
      rows: (sql: string, ...params: unknown[]) => sqlDb.prepare(sql).all(...params),
      run: (sql: string, ...params: unknown[]) => (params.length === 0 ? sqlDb.exec(sql) : sqlDb.prepare(sql).run(...params)),
    };
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    return { sqlDb, db };
  };

  const nowSec = Math.floor(Date.now() / 1000) + 100;
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  clock.now = () => nowSec * 1000;

  // Case 1: 503 Retry-After: 25 while a second kick for the same aud is enqueued during scheduleAlarm.
  {
    const { sqlDb, db } = makeHarness();
    const aud = "https://hub-rerun.example.test/v1/hub/kick";
    const seed = generateHubSigningSeed();
    db.run(
      `INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by)
       VALUES (1, ?, 'allowlist', ?, 'k-rerun', ?, 'alice@example.test')`,
      "https://hub-rerun.example.test/v1/hub/ws",
      seed,
      nowSec,
    );
    db.run(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
      aud,
      "acc_rerun_1",
      "ws_rerun_1",
      nowSec,
      nowSec,
      nowSec,
    );

    let fetchCalls = 0;
    const alarmCalls: number[] = [];
    let scheduledAlarm: number | null = null;
    let enqueuedDuringAlarm = false;
    let hub!: InstanceType<typeof DirectoryHub>;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("unavailable", { status: 503, headers: { "retry-after": "25" } });
    }) as typeof fetch;

    const host = {
      flushHubKicks: () => hub.flushKicks(),
      nextHubKickAt: () => hub.nextKickAt(),
      hubKicksSettled: () => hub.kicksSettled(),
      scheduleAlarm: async (atMs: number) => {
        alarmCalls.push(atMs);
        if (scheduledAlarm === null || atMs < scheduledAlarm) scheduledAlarm = atMs;
        if (!enqueuedDuringAlarm) {
          enqueuedDuringAlarm = true;
          // Simulate a concurrent revocation inserting a fresh kick (next_at = 0) and requesting a rerun.
          db.run(
            `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
             VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
            aud,
            "acc_rerun_2",
            "ws_rerun_1",
            nowSec,
            nowSec,
            nowSec,
          );
          void hub.flushKicks();
        }
      },
    };
    hub = new DirectoryHub(db, host);

    try {
      await hub.flushKicks();
      await hub.kicksSettled();

      const expectedNextAt = nowSec + 25;
      assert.equal(fetchCalls, 1, "second kick for failed aud must not be sent before backoff expires");
      const rows = (db.rows("SELECT sub, state, tries, next_at, last_status FROM hub_kick_outbox ORDER BY id") as Array<{
        sub: string;
        state: string;
        tries: number;
        next_at: number;
        last_status: number | null;
      }>).map((r) => ({ ...r }));
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0], { sub: "acc_rerun_1", state: "pending", tries: 1, next_at: expectedNextAt, last_status: 503 });
      assert.deepEqual(rows[1], { sub: "acc_rerun_2", state: "pending", tries: 0, next_at: expectedNextAt, last_status: null });
      assert.equal(hub.nextKickAt(), expectedNextAt, "nextKickAt() must stay at backoff deadline, not 0");
      assert.equal(scheduledAlarm, expectedNextAt * 1000, "alarm must stay at backoff deadline instead of spinning at Date.now()");
      assert.ok(
        alarmCalls.every((ms) => ms >= expectedNextAt * 1000),
        `all scheduleAlarm calls must respect backoff (${expectedNextAt * 1000}), got ${JSON.stringify(alarmCalls)}`,
      );
    } finally {
      clock.now = origNow;
      globalThis.fetch = origFetch;
      sqlDb.close();
    }
  }

  // Case 2: network failure on audA followed by concurrent enqueue for audA while audB fetch is in flight.
  clock.now = () => nowSec * 1000;
  {
    const { sqlDb, db } = makeHarness();
    const audA = "https://hub-a.example.test/v1/hub/kick";
    const audB = "https://hub-b.example.test/v1/hub/kick";
    const seed = generateHubSigningSeed();
    db.run(
      `INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by)
       VALUES (1, ?, 'allowlist', ?, 'k-rerun-2', ?, 'alice@example.test')`,
      "https://hub-a.example.test/v1/hub/ws",
      seed,
      nowSec,
    );
    db.run(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
      audA,
      "acc_a_1",
      "ws_a",
      nowSec,
      nowSec,
      nowSec,
    );
    db.run(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
      audB,
      "acc_b_1",
      "ws_b",
      nowSec,
      nowSec,
      nowSec,
    );

    const fetchedAuds: string[] = [];
    let scheduledAlarm: number | null = null;
    let hub!: InstanceType<typeof DirectoryHub>;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedAuds.push(url);
      if (url === audA) {
        throw new Error("network_down");
      }
      // While audB is in flight, enqueue a fresh kick for already-failed audA (next_at = 0) and request rerun.
      db.run(
        `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
         VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
        audA,
        "acc_a_2",
        "ws_a",
        nowSec,
        nowSec,
        nowSec,
      );
      void hub.flushKicks();
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const host = {
      flushHubKicks: () => hub.flushKicks(),
      nextHubKickAt: () => hub.nextKickAt(),
      hubKicksSettled: () => hub.kicksSettled(),
      scheduleAlarm: async (atMs: number) => {
        if (scheduledAlarm === null || atMs < scheduledAlarm) scheduledAlarm = atMs;
      },
    };
    hub = new DirectoryHub(db, host);

    try {
      await hub.flushKicks();
      await hub.kicksSettled();

      const expectedNextAt = nowSec + 2; // 2 ** 1
      assert.deepEqual(fetchedAuds, [audA, audB], "audA must not be retried immediately on rerun after network error");
      const rows = (db.rows("SELECT aud, sub, state, tries, next_at FROM hub_kick_outbox ORDER BY id") as Array<{
        aud: string;
        sub: string;
        state: string;
        tries: number;
        next_at: number;
      }>).map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        { aud: audA, sub: "acc_a_1", state: "pending", tries: 1, next_at: expectedNextAt },
        { aud: audA, sub: "acc_a_2", state: "pending", tries: 0, next_at: expectedNextAt },
      ]);
      assert.equal(hub.nextKickAt(), expectedNextAt);
      assert.equal(scheduledAlarm, expectedNextAt * 1000);
    } finally {
      clock.now = origNow;
      globalThis.fetch = origFetch;
      sqlDb.close();
    }
  }
});

test("the kicks due are taken by when each is due, then as they were made, page after page", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const now = clock.now, warn = console.warn;
  try {
    const db = directoryDb(sqlite);
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    const at = 1_900_000_000;
    clock.now = () => at * 1000;
    // Not tried yet, put off until some time past or this second, not due yet, given up: in no order of their own. One
    // due before all time is due as well, as the next alarm goes by the earliest there is.
    const kinds = [["pending", 0], ["pending", at - 500], ["pending", at + 1], ["pending", 0], ["failed", 0], ["pending", at], ["pending", -7], ["pending", at - 3]] as const;
    const due: { id: number; next: number }[] = [];
    for (let id = 1; id <= 300; id++) {
      const [state, next] = kinds[((id * 37) % 101) % kinds.length]!;
      if (state === "pending" && next <= at) due.push({ id, next });
      db.run(
        `INSERT INTO hub_kick_outbox (id, aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
         VALUES (?, 'https://hub.example.test/v1/hub/kick', 'acc', 'ws', '*', ?, ?, 1, ?, ?, ?)`,
        id, at - 60, state, next, at - 60, at - 60,
      );
    }
    assert.ok(due.length > 6 * 32, "several pages of them");
    // (with no key to sign with each is given up in its turn, and says so)
    const taken: number[] = [];
    console.warn = (said: string) => void taken.push((JSON.parse(said) as { id: number }).id);
    const alarms: number[] = [];
    const hub = new DirectoryHub(db, { scheduleAlarm: async (ms: number) => void alarms.push(ms) } as never);
    await hub.flushKicks();
    assert.deepEqual(taken, due.sort((a, b) => a.next - b.next || a.id - b.id).map((kick) => kick.id));
    assert.deepEqual(db.rows("SELECT DISTINCT next_at FROM hub_kick_outbox WHERE state = 'pending'").map((r) => r.next_at), [at + 1], "those not due wait");
    assert.deepEqual(alarms, [(at + 1) * 1000]);
  } finally {
    clock.now = now;
    console.warn = warn;
    sqlite.close();
  }
});

test("kicks made, put off and due again while a drain sends others: each gets there once, and the drain ends", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const now = clock.now, realFetch = globalThis.fetch;
  try {
    const db = directoryDb(sqlite);
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    let at = 1_900_000_000;
    let looks = 0;
    clock.now = () => {
      // (it looks at the clock for each page: one that went on for ever would never let the run's own limit by)
      if (++looks > 2000) throw new Error("the drain does not end");
      return at * 1000;
    };
    db.run(
      `INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by)
       VALUES (1, 'https://up.example.test/v1/hub/ws', 'all', ?, 'k-busy', ?, 'alice@example.test')`,
      generateHubSigningSeed(), at,
    );
    const UP = "https://up.example.test/v1/hub/kick", DOWN = "https://down.example.test/v1/hub/kick";
    const put = (aud: string, sub: string, next = 0) => db.run(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, 'ws', '*', ?, 'pending', 0, ?, ?, ?)`,
      aud, sub, at - 60, next, at - 60, at - 60,
    );
    // More than a page not tried yet, a few of them for a Hub that is down, then two put off for the one that is up.
    const up: string[] = [], down: string[] = [];
    for (let i = 1; i <= 44; i++) {
      const of = i % 10 === 2 ? down : up;
      of.push(`new-${i}`);
      put(of === down ? DOWN : UP, `new-${i}`);
    }
    put(UP, "again-2", at - 3);
    put(UP, "again-1", at - 5);

    let writes = 0;
    const run = db.run.bind(db);
    db.run = (sql, ...args) => {
      if (/SET next_at = \?, updated_at/.test(sql)) writes++;
      return run(sql, ...args);
    };
    let hub!: DirectoryHub;
    let isDown = true;
    let last = "last";
    const tried: Record<string, string[]> = { [UP]: [], [DOWN]: [] };
    globalThis.fetch = (async (aud: string, init: { body: string }) => {
      const { sub } = JSON.parse(Buffer.from(init.body.split(".")[1]!, "base64url").toString()) as { sub: string };
      tried[aud]!.push(sub);
      // Each takes a second, so what the Hub that is down was put off to (2 s on) is past long before this is through.
      at += 1;
      if (sub === "again-1") {
        // Past all that was not tried yet: one more for each Hub.
        put(UP, "late-up");
        put(DOWN, "late-down");
        void hub.flushKicks();
      }
      return new Response(null, { status: aud === DOWN && isDown ? 503 : 202 });
    }) as unknown as typeof fetch;
    const alarms: number[] = [];
    hub = new DirectoryHub(db, {
      async scheduleAlarm(ms: number) {
        alarms.push(ms);
        // One more as it ends, once nothing is left to send.
        if (last && tried[UP]!.includes("late-up")) {
          put(UP, last);
          last = "";
          void hub.flushKicks();
        }
      },
    } as never);

    await hub.flushKicks();
    assert.deepEqual(tried[UP], [...up, "again-1", "again-2", "late-up", "last"], "each once: those not tried yet, those put off, then those made meanwhile");
    assert.deepEqual(tried[DOWN], ["new-2"], "a Hub that failed is let be for the rest of the drain");
    const left = db.rows("SELECT sub, tries, next_at FROM hub_kick_outbox WHERE state = 'pending' ORDER BY id");
    assert.deepEqual(left.map((r) => r.sub), [...down, "late-down"]);
    assert.deepEqual(left.map((r) => r.tries), [1, 0, 0, 0, 0, 0]);
    const [again, ...others] = new Set(left.map((r) => r.next_at as number));
    assert.ok(others.length === 0 && again! < at, "all put off to one time, which is past");
    assert.equal(alarms.at(-1), again! * 1000, "so the alarm goes off at once");
    assert.ok(writes <= left.length, `no more put off than there are: ${writes}`);

    // The alarm, with that Hub up again.
    isDown = false;
    alarms.length = 0;
    await hub.flushKicks();
    assert.deepEqual(tried[DOWN], ["new-2", ...down, "late-down"]);
    assert.equal(tried[UP]!.length, up.length + 4, "none of the others twice");
    assert.deepEqual(db.rows("SELECT id FROM hub_kick_outbox"), []);
    assert.deepEqual(alarms, []);
  } finally {
    clock.now = now;
    globalThis.fetch = realFetch;
    sqlite.close();
  }
});

async function loadApiBundle(): Promise<{
  api: (req: Request, env: Env, url: URL) => Promise<Response | null>;
  clock: { now: () => number };
  signToken: (
    env: Env,
    purpose: string,
    payload: Record<string, unknown>,
    exp: number,
    iat?: number,
  ) => Promise<string>;
}> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const cloudSrc = resolve(testDir, "../src");
  const cfStubPlugin: esbuild.Plugin = {
    name: "cf-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
        path: args.path,
        namespace: "cf-stub",
      }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
        if (args.path === "cloudflare:workers") {
          return {
            loader: "js",
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
          };
        }
        return {
          loader: "js",
          contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
        };
      });
    },
  };
  const built = await esbuild.build({
    stdin: {
      contents: `export { api } from "./api.ts"; export { clock, signToken } from "./auth.ts";`,
      resolveDir: cloudSrc,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [cfStubPlugin],
  });
  const code = built.outputFiles[0]!.text;
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(url)) as Awaited<ReturnType<typeof loadApiBundle>>;
}

test("P2-1 real api() /v1/hub/token and /v1/stations/hub/token preserve snapshot ctx.iat when clock advances before signing", async () => {
  const { api, clock, signToken } = await loadApiBundle();
  const seed = generateHubSigningSeed();
  const snapshotIat = 1700010000;
  let fakeNowMs = snapshotIat * 1000;
  const origNow = clock.now;
  clock.now = () => fakeNowMs;
  try {
    const authKey = "k".repeat(48);
    const userSub = "acc_api_race";
    const wsId = "ws_ent_race";
    const pkSha = "f".repeat(64);
    const stPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const stId = Buffer.from((await crypto.subtle.exportKey("raw", stPair.publicKey)) as ArrayBuffer).toString("hex");
    const origin = "https://relay.example";

    const fakeEnv = {
      PUBLIC_ORIGIN: origin,
      ADMIN_ORIGIN: "https://admin.relay.example",
      AUTH_SIGNING_KEY: authKey,
      ACCOUNTS: {
        getByName: () => ({
          live: async () => true,
        }),
      },
      STATIONS: {
        getByName: () => ({
          isStation: async () => true,
        }),
      },
      DIRECTORY: {
        getByName: () => ({
          isStation: async () => true,
          hubTokenContextForUser: async () => {
            // Advance virtual clock between Directory RPC snapshot and api.ts signHubJwtWithSeed().
            fakeNowMs = (snapshotIat + 10) * 1000;
            return {
              hubUrl: "wss://hub.example.test/v1/hub/ws",
              seed,
              keyId: "k-race",
              iat: snapshotIat,
              workspaces: [wsId],
              adminWorkspaces: [],
              orgWorkspaces: [wsId],
              readOnly: false,
            };
          },
          hubTokenContextForStation: async () => {
            fakeNowMs = (snapshotIat + 10) * 1000;
            return {
              hubUrl: "wss://hub.example.test/v1/hub/ws",
              seed,
              keyId: "k-race",
              iat: snapshotIat,
              workspaces: [wsId],
            };
          },
        }),
      },
    } as unknown as Env;

    // 1. User POST /v1/hub/token via real api()
    const accessToken = await signToken(
      fakeEnv,
      "access",
      { sub: userSub, email: "lin@example.com", sid: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
      snapshotIat + 300,
      snapshotIat,
    );
    const userReq = new Request(`${origin}/v1/hub/token`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ pk_sha256: pkSha, workspace: wsId }),
    });
    const userRes = await api(userReq, fakeEnv, new URL(userReq.url));
    assert.ok(userRes);
    assert.equal(userRes.status, 200);
    const userJson = (await userRes.json()) as { token: string };
    const userPayload = JSON.parse(Buffer.from(userJson.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(userPayload.iat, snapshotIat, "user /v1/hub/token must keep Directory snapshot ctx.iat");

    // 2. Station POST /v1/stations/hub/token via real api()
    fakeNowMs = snapshotIat * 1000;
    const stBody = JSON.stringify({ pk_sha256: pkSha });
    const digest = createHash("sha256").update(stBody).digest("hex");
    const ts = snapshotIat;
    const sigHex = Buffer.from(
      await crypto.subtle.sign("Ed25519", stPair.privateKey, new TextEncoder().encode(`stillfail-station-hub-token-v1:${origin}:${stId}:${ts}:${digest}`)),
    ).toString("hex");
    const stReq = new Request(`${origin}/v1/stations/hub/token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stillfail-station": stId,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": sigHex,
      },
      body: stBody,
    });
    const stRes = await api(stReq, fakeEnv, new URL(stReq.url));
    assert.ok(stRes);
    assert.equal(stRes.status, 200);
    const stJson = (await stRes.json()) as { token: string };
    const stPayload = JSON.parse(Buffer.from(stJson.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(stPayload.iat, snapshotIat, "station /v1/stations/hub/token must keep Directory snapshot ctx.iat");
  } finally {
    clock.now = origNow;
  }
});
