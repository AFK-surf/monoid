import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

async function loadStationBundle(): Promise<{
  CAP_ORG_ONEWAY: string;
  CAP_ORG_RPC: string;
  hasCap: (caps: string | null | undefined, cap: string) => boolean;
  stationCaps: (input: unknown) => string;
  Station: new (ctx: unknown, env: unknown) => {
    rpc: (station: string, req: { method: string; params?: Record<string, unknown>; actor?: { email?: string; sub?: string } }, timeoutMs?: number) => Promise<unknown>;
    webSocketMessage: (ws: WebSocket, message: string | ArrayBuffer) => Promise<void>;
    webSocketClose: (ws: WebSocket, code: number) => Promise<void>;
    alarm: () => Promise<void>;
    stationScheduleDue: (next: number | null) => Promise<void>;
    deliver: (station: string, body: { clearScheduleDueBefore?: number }) => Promise<{ live: boolean }>;
  };
}> {
  if (!(globalThis as Record<string, unknown>).WebSocketRequestResponsePair) {
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
      request: string;
      response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    };
  }
  const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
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
        export { CAP_ORG_ONEWAY, CAP_ORG_RPC, hasCap, stationCaps } from "./station-caps.ts";
        export { Station } from "./station.ts";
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
  return (await import(url)) as Awaited<ReturnType<typeof loadStationBundle>>;
}

test("stationCaps keeps normalized allowlisted caps and hasCap checks membership", async () => {
  const { CAP_ORG_ONEWAY, CAP_ORG_RPC, hasCap, stationCaps } = await loadStationBundle();
  assert.equal(stationCaps("org-oneway"), "org-oneway");
  assert.equal(stationCaps("org-rpc"), "org-rpc");
  assert.equal(stationCaps("org-rpc, org-oneway, unknown-cap, org-rpc"), "org-oneway,org-rpc");
  assert.equal(stationCaps(["org-rpc", "org-oneway", "evil"]), "org-oneway,org-rpc");
  assert.equal(stationCaps("org-oneway-extra"), "");
  assert.equal(stationCaps("x".repeat(300)), "");
  assert.equal(hasCap("org-oneway,org-rpc", CAP_ORG_ONEWAY), true);
  assert.equal(hasCap("org-oneway,org-rpc", CAP_ORG_RPC), true);
  assert.equal(hasCap("org-oneway", CAP_ORG_RPC), false);
  assert.equal(hasCap("org-rpc", CAP_ORG_ONEWAY), false);
  assert.equal(hasCap("", CAP_ORG_RPC), false);
});

class FakeSocket {
  readyState = 1; // OPEN
  sent: string[] = [];
  attachment: Record<string, unknown>;
  closed: { code?: number; reason?: string } | null = null;
  constructor(attachment: Record<string, unknown>) {
    this.attachment = attachment;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  serializeAttachment(next: Record<string, unknown>) {
    this.attachment = next;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closed = { code, reason };
  }
}

async function makeStationObject(sockets: FakeSocket[]) {
  const { Station } = await loadStationBundle();
  const ctx = {
    setWebSocketAutoResponse() {},
    getWebSockets: () => sockets,
    storage: {
      kv: {
        get: () => undefined,
        put() {},
        delete() {},
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
  };
  const env = {
    DIRECTORY: {
      getByName: () => ({
        stationLeft: async () => {},
        stationSaid: async () => {
          throw new Error("stationSaid must not be called for org_rpc_reply");
        },
        stationPersonLockAsks: async () => [],
      }),
    },
  };
  return new Station(ctx, env);
}

const STATION_ID = "a".repeat(64);

test("station scheduled deadline reports replace, expire once and clear", async () => {
  const { Station } = await loadStationBundle();
  const objects = new Map<string, unknown>();
  const alarms: number[] = [];
  let pushes = 0;
  let failPush = false;
  let replaceDuringPush: (() => Promise<void>) | undefined;
  const presence: FakeSocket[] = [];
  const station = new Station({
    id: { name: STATION_ID },
    setWebSocketAutoResponse() {},
    getWebSockets: () => presence,
    getWebSocketAutoResponseTimestamp: () => new Date(),
    storage: {
      kv: { get: (k: string) => objects.get(k), put: (k: string, v: unknown) => objects.set(k, v), delete: (k: string) => objects.delete(k) },
      getAlarm: async () => null,
      setAlarm: async (at: number) => { alarms.push(at); },
    },
  }, {
    DIRECTORY: { getByName: () => ({
      stationSaid: async () => [],
      pushTargets: async (id: string, emails: string[], workspace: unknown, managers: boolean) => {
        assert.deepEqual([id, emails, workspace, managers], [STATION_ID, [], null, true]);
        if (failPush) throw new Error("temporary directory failure");
        await replaceDuringPush?.();
        pushes++;
        return null;
      },
    }) },
  });
  const ws = new FakeSocket({ station: STATION_ID, caps: "schedule-due", at: Date.now(), gen: 1 });
  const send = (frame: object) => station.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(frame));
  const say = (next_due_at: number | null) => send({ type: "schedule_due", next_due_at });
  const future = Date.now() + 600_000;
  const past = Date.now() - 600_000;

  await send({ type: "schedule_due" });
  await send({ type: "schedule_due", next_due_at: "sensitive task name" });
  assert.equal(objects.size, 0);
  assert.equal(alarms.length, 0);
  await say(future);
  assert.equal(alarms.at(-1), future + 120_000);
  await station.alarm();
  assert.equal(pushes, 0);
  await say(past);
  await station.alarm();
  await station.alarm();
  await say(past);
  await station.alarm();
  assert.equal(pushes, 1);
  await say(future);
  await station.alarm();
  assert.equal(pushes, 1);
  await say(past + 1);
  await station.alarm();
  assert.equal(pushes, 2);
  const retryDue = past + 2;
  await say(retryDue);
  presence.push(ws);
  const count = alarms.length;
  failPush = true;
  await assert.rejects(station.alarm(), /temporary directory failure/);
  assert.equal((objects.get("scheduleDue") as { alerted: boolean }).alerted, false);
  assert.equal(alarms.length, count + 1);
  assert.ok(alarms.at(-1)! > Date.now(), "retry or heartbeat is armed after a failed push");
  failPush = false;
  await station.alarm();
  await station.alarm();
  assert.equal(pushes, 3);
  await say(past + 3);
  replaceDuringPush = () => say(future);
  await station.alarm();
  assert.equal((objects.get("scheduleDue") as { next_due_at: number; alerted: boolean }).next_due_at, future);
  assert.equal((objects.get("scheduleDue") as { alerted: boolean }).alerted, false);
  replaceDuringPush = undefined;
  await station.deliver(STATION_ID, { clearScheduleDueBefore: Date.now() });
  assert.equal(objects.size, 0);
  await say(future);
  await say(null);
  await station.alarm();
  assert.equal(objects.size, 0);
  assert.equal(pushes, 4);
});


test("Station.rpc round-trips, enforces caps/offline/concurrency/size/timeout, and ignores stale sockets", async () => {
  // Offline
  const offline = await makeStationObject([]);
  assert.deepEqual(await offline.rpc(STATION_ID, { method: "accounts.list" }), {
    ok: false,
    status: 503,
    error: "station_offline",
  });

  // Old station without org-rpc cap
  const oldWs = new FakeSocket({ station: STATION_ID, caps: "org-oneway", at: Date.now(), gen: 1 });
  const oldObj = await makeStationObject([oldWs]);
  assert.deepEqual(await oldObj.rpc(STATION_ID, { method: "accounts.list" }), {
    ok: false,
    status: 501,
    error: "station_upgrade_required",
  });

  // Valid org-rpc + org-oneway station round-trip
  const ws = new FakeSocket({ station: STATION_ID, caps: "org-oneway,org-rpc", at: Date.now(), gen: 2 });
  const otherWs = new FakeSocket({ station: STATION_ID, caps: "org-oneway,org-rpc", at: Date.now(), gen: 1 });
  const obj = await makeStationObject([ws]);

  // Payload too large
  assert.deepEqual(
    await obj.rpc(STATION_ID, { method: "accounts.create", params: { pad: "x".repeat(70_000) } }),
    { ok: false, status: 413, error: "payload_too_large" },
  );

  // Round-trip
  const pending = obj.rpc(STATION_ID, {
    method: "accounts.list",
    params: { lang: "zh" },
    actor: { email: "lin@example.com", sub: "lin" },
  });
  assert.equal(ws.sent.length, 1);
  const sent = JSON.parse(ws.sent[0]!);
  assert.equal(sent.type, "org_rpc");
  assert.equal(sent.method, "accounts.list");
  assert.deepEqual(sent.actor, { email: "lin@example.com", sub: "lin" });

  // Reply from a different socket must be ignored
  await obj.webSocketMessage(
    otherWs as unknown as WebSocket,
    JSON.stringify({ type: "org_rpc_reply", id: sent.id, status: 200, body: { forged: true } }),
  );
  // Real socket replies
  await obj.webSocketMessage(
    ws as unknown as WebSocket,
    JSON.stringify({ type: "org_rpc_reply", id: sent.id, status: 200, body: { profiles: [{ id: "p1" }] } }),
  );
  assert.deepEqual(await pending, { ok: true, status: 200, data: { profiles: [{ id: "p1" }] } });

  // Oversized reply rejected with 502
  const bigPending = obj.rpc(STATION_ID, { method: "accounts.list" });
  const bigSent = JSON.parse(ws.sent[1]!);
  await obj.webSocketMessage(
    ws as unknown as WebSocket,
    JSON.stringify({ type: "org_rpc_reply", id: bigSent.id, status: 200, body: { blob: "x".repeat(1_050_000) } }),
  );
  assert.deepEqual(await bigPending, { ok: false, status: 502, error: "reply_too_large" });

  // Concurrency cap (16)
  const batch = Array.from({ length: 16 }, () => obj.rpc(STATION_ID, { method: "accounts.list" }, 5_000));
  assert.deepEqual(await obj.rpc(STATION_ID, { method: "accounts.list" }), {
    ok: false,
    status: 429,
    error: "station_busy",
  });

  // Disconnect fails all pending RPCs
  await obj.webSocketClose(ws as unknown as WebSocket, 1000);
  const results = await Promise.all(batch);
  for (const r of results) assert.deepEqual(r, { ok: false, status: 503, error: "station_disconnected" });
});

test("Station.rpc times out with 504 outcome_unknown", async () => {
  const ws = new FakeSocket({ station: STATION_ID, caps: "org-rpc", at: Date.now(), gen: 1 });
  const obj = await makeStationObject([ws]);
  const res = await obj.rpc(STATION_ID, { method: "accounts.check", params: { profile: "p1" } }, 1_000);
  assert.deepEqual(res, { ok: false, status: 504, error: "outcome_unknown" });
});


test("a delayed pool detach clears an old workspace deadline and preserves a new report", async (t) => {
  const { Station } = await loadStationBundle();
  const values = new Map<string, unknown>();
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const station = new Station({
    setWebSocketAutoResponse() {},
    getWebSockets: () => [],
    storage: {
      kv: { get: (k: string) => values.get(k), put: (k: string, v: unknown) => values.set(k, v), delete: (k: string) => values.delete(k) },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
  }, {});
  const clear = { clearScheduleDueBefore: 200 };
  const due = 9999;
  await station.stationScheduleDue(due);
  now = 300;
  await station.deliver(STATION_ID, clear);
  assert.equal(values.has("scheduleDue"), false, "reassigned station without a fresh report has no deadline");

  now = 100;
  await station.stationScheduleDue(due);
  now = 300;
  await station.stationScheduleDue(due);
  await station.deliver(STATION_ID, clear);
  assert.deepEqual(values.get("scheduleDue"), { next_due_at: due, alerted: false, reportedAt: 300 }, "a fresh report of the same timestamp survives");
});
