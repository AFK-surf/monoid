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
  };
}> {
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
  sendCalls = 0;
  sendError: Error | null = null;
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
    this.sendCalls++;
    if (this.sendError) throw this.sendError;
    if (this.readyState !== 1) throw new Error("WebSocket is not open");
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closed = { code, reason };
  }
}

async function makeStationObject(
  sockets: FakeSocket[],
  directoryOverrides?: {
    stationSaid?: (station: string, message: string) => Promise<string[]>;
  },
) {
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
        stationSaid:
          directoryOverrides?.stationSaid ??
          (async () => {
            throw new Error("stationSaid must not be called for org_rpc_reply");
          }),
        stationPersonLockAsks: async () => [],
      }),
    },
  };
  return new Station(ctx, env);
}

const STATION_ID = "a".repeat(64);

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("Station.webSocketMessage ignores stationSaid replies when socket closes or send throws while awaiting Directory", async () => {
  // 1. Socket closes while awaiting stationSaid
  const d1 = deferred<string[]>();
  const ws1 = new FakeSocket({ station: STATION_ID, at: Date.now(), gen: 1 });
  const obj1 = await makeStationObject([ws1], { stationSaid: () => d1.promise });
  const pending1 = obj1.webSocketMessage(
    ws1 as unknown as WebSocket,
    JSON.stringify({ type: "lock.get", workspace: "ws1" }),
  );
  ws1.close(1000, "gone");
  d1.resolve(['{"type":"lock","workspace":"ws1"}', '{"type":"state","workspaces":[]}']);
  await pending1;
  assert.equal(ws1.sendCalls, 0);
  assert.equal(ws1.sent.length, 0);

  // 2. Socket send throws mid-batch (socket closing synchronously); stops without sending further frames
  const d2 = deferred<string[]>();
  const ws2 = new FakeSocket({ station: STATION_ID, at: Date.now(), gen: 2 });
  ws2.sendError = new Error("Broken pipe");
  const obj2 = await makeStationObject([ws2], { stationSaid: () => d2.promise });
  const pending2 = obj2.webSocketMessage(
    ws2 as unknown as WebSocket,
    JSON.stringify({ type: "lock.get", workspace: "ws1" }),
  );
  d2.resolve(['{"type":"lock","workspace":"ws1"}', '{"type":"state","workspaces":[]}']);
  await pending2;
  assert.equal(ws2.sendCalls, 1);
  assert.equal(ws2.sent.length, 0);
});

test("Station.webSocketMessage does not send stationSaid replies on a dropped socket and still delivers to an open socket", async () => {
  // 1. Socket marked dropped (replaced by reconnect) while awaiting stationSaid
  const d1 = deferred<string[]>();
  const ws1 = new FakeSocket({ station: STATION_ID, at: Date.now(), gen: 1, origin: "https://guest.example" });
  const obj1 = await makeStationObject([ws1], { stationSaid: () => d1.promise });
  const pending1 = obj1.webSocketMessage(
    ws1 as unknown as WebSocket,
    JSON.stringify({ type: "ways.put", ways: {} }),
  );
  ws1.serializeAttachment({ ...ws1.attachment, dropped: true });
  d1.resolve(['{"type":"state","workspaces":[]}', '{"type":"lock","workspace":"ws1"}']);
  await pending1;
  assert.equal(ws1.sendCalls, 0);
  assert.equal(ws1.sent.length, 0);

  // 2. Open, non-dropped socket still receives framed replies with origin preserved
  const d2 = deferred<string[]>();
  const ws2 = new FakeSocket({ station: STATION_ID, at: Date.now(), gen: 2, origin: "https://guest.example" });
  const obj2 = await makeStationObject([ws2], { stationSaid: () => d2.promise });
  const pending2 = obj2.webSocketMessage(
    ws2 as unknown as WebSocket,
    JSON.stringify({ type: "lock.get", workspace: "ws1" }),
  );
  d2.resolve(['{"type":"state","workspaces":[]}', '{"type":"lock","workspace":"ws1"}']);
  await pending2;
  assert.equal(ws2.sent.length, 2);
  assert.equal(JSON.parse(ws2.sent[0]!).origin, "https://guest.example");
  assert.equal(ws2.sent[1], '{"type":"lock","workspace":"ws1"}');
});
