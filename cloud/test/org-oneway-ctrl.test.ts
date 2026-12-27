import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

async function loadCloudBundle(): Promise<{
  CAP_ORG_ONEWAY: string;
  CAP_ORG_RPC: string;
  CAP_ORG_ONEWAY_CTRL: string;
  hasCap: (caps: string | null | undefined, cap: string) => boolean;
  stationCaps: (input: unknown) => string;
  requiresOnewayCtrl: (frame: string) => boolean;
  Directory: new (ctx: unknown, env: unknown) => unknown;
  Station: new (ctx: unknown, env: unknown) => {
    fetch: (request: Request) => Promise<Response>;
    deliver: (station: string, body: { state?: boolean; frame?: string | null; frames?: string[] }) => Promise<{ live: boolean }>;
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
        export { CAP_ORG_ONEWAY, CAP_ORG_RPC, CAP_ORG_ONEWAY_CTRL, hasCap, stationCaps, requiresOnewayCtrl } from "./station-caps.ts";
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
  return (await import(url)) as Awaited<ReturnType<typeof loadCloudBundle>>;
}

test("CAP_ORG_ONEWAY_CTRL and requiresOnewayCtrl detect non-empty control rosters", async () => {
  const { CAP_ORG_ONEWAY, CAP_ORG_RPC, CAP_ORG_ONEWAY_CTRL, hasCap, stationCaps, requiresOnewayCtrl } = await loadCloudBundle();
  assert.equal(stationCaps("org-rpc, org-oneway-ctrl, org-oneway"), "org-oneway,org-oneway-ctrl,org-rpc");
  assert.equal(hasCap("org-oneway,org-oneway-ctrl,org-rpc", CAP_ORG_ONEWAY_CTRL), true);
  assert.equal(hasCap("org-oneway,org-rpc", CAP_ORG_ONEWAY_CTRL), false);
  assert.equal(hasCap("org-oneway-ctrl", CAP_ORG_ONEWAY), false);
  assert.equal(hasCap("org-oneway-ctrl", CAP_ORG_RPC), false);

  assert.equal(requiresOnewayCtrl(JSON.stringify({ type: "state", peers: [] })), false);
  assert.equal(requiresOnewayCtrl(JSON.stringify({ type: "state", controlled_workspaces: [], inbound_controllers: [] })), false);
  assert.equal(
    requiresOnewayCtrl(JSON.stringify({ type: "state", controlled_workspaces: [{ workspace: "ws_b", workspace_name: "B", peers: [{ id: "st_b", name: "b", version: null }] }] })),
    true,
  );
  assert.equal(
    requiresOnewayCtrl(JSON.stringify({ type: "state", inbound_controllers: [{ id: "st_a", name: "a", workspace: "ws_a", workspace_name: "A" }] })),
    true,
  );
});

class FakeSocket {
  readyState = 1;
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
    this.closed = { code, reason };
    this.readyState = 3;
  }
}

test("Station rejects connect with 409 capabilities_changed and drops open sockets lacking org-oneway-ctrl", async () => {
  const { Station } = await loadCloudBundle();
  const ctrlFrame = JSON.stringify({
    type: "state",
    workspace: "ws_a",
    workspace_name: "A",
    peers: [],
    workspaces: [],
    controlled_workspaces: [{ workspace: "ws_b", workspace_name: "B", peers: [{ id: "st_b", name: "b", version: "1.0.0" }] }],
  });
  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebSocketRequestResponsePair === "undefined") {
    g.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
      request: string;
      response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    };
  }
  const kv = new Map<string, unknown>();
  const oldWs = new FakeSocket({ station: "a".repeat(64), caps: "org-oneway,org-rpc", at: Date.now(), gen: 1 });
  const ctx = {
    storage: {
      kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => { kv.set(k, v); } },
      getAlarm: async () => Date.now() + 60_000,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => (oldWs.readyState === 1 ? [oldWs] : []),
    acceptWebSocket: () => {},
  };
  const left: Array<[string, number]> = [];
  const dirStub = {
    stationConnected: async () => ({ frame: ctrlFrame, gen: 2 }),
    stationState: async () => ctrlFrame,
    stationLeft: async (st: string, gen: number) => {
      left.push([st, gen]);
    },
    stationSaid: async () => [],
    stationPersonLockAsks: async () => [],
  };
  const env = {
    PUBLIC_ORIGIN: "https://app.example.com",
    STATION_GRANT_KEY: "",
    DIRECTORY: {
      idFromName: (n: string) => n,
      get: () => dirStub,
      getByName: () => dirStub,
    },
  };
  const obj = new Station(ctx, env);
  const res = await obj.fetch(new Request("https://app.example.com/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": "a".repeat(64),
      "x-stillfail-caps": "org-oneway,org-rpc",
    },
  }));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "capabilities_changed" });
  assert.deepEqual(left, [], "surviving socket stays live in Directory");
  assert.equal(oldWs.attachment.gen, 2, "surviving socket adopts bumped Directory gen so its later close clears live");

  await obj.deliver("a".repeat(64), { state: true, frame: ctrlFrame });
  assert.deepEqual(oldWs.closed, { code: 4000, reason: "station capabilities changed" });
});

test("Station 409 capabilities_changed early return clears opening state", async () => {
  const { Station } = await loadCloudBundle();
  const ctrlFrame = JSON.stringify({
    type: "state",
    workspace: "ws_a",
    workspace_name: "A",
    peers: [],
    workspaces: [],
    controlled_workspaces: [{ workspace: "ws_b", workspace_name: "B", peers: [{ id: "st_b", name: "b", version: "1.0.0" }] }],
  });
  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebSocketRequestResponsePair === "undefined") {
    g.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
      request: string;
      response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    };
  }
  const kv = new Map<string, unknown>();
  const ctx = {
    storage: {
      kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => { kv.set(k, v); } },
      getAlarm: async () => Date.now() + 60_000,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
    acceptWebSocket: () => {},
  };
  let releaseConnected!: () => void;
  const connectedHeld = new Promise<void>((resolve) => {
    releaseConnected = resolve;
  });
  let markConnectedReached!: () => void;
  const connectedReached = new Promise<void>((resolve) => {
    markConnectedReached = resolve;
  });
  const left: Array<[string, number]> = [];
  const dirStub = {
    stationConnected: async () => {
      markConnectedReached();
      await connectedHeld;
      return { frame: ctrlFrame, gen: 2 };
    },
    stationState: async () => ctrlFrame,
    stationLeft: async (st: string, gen: number) => {
      left.push([st, gen]);
    },
    stationSaid: async () => [],
    stationPersonLockAsks: async () => [],
  };
  const env = {
    PUBLIC_ORIGIN: "https://app.example.com",
    STATION_GRANT_KEY: "",
    DIRECTORY: {
      idFromName: (n: string) => n,
      get: () => dirStub,
      getByName: () => dirStub,
    },
  };
  const stationId = "b".repeat(64);
  const obj = new Station(ctx, env);
  const pending = obj.fetch(new Request("https://app.example.com/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": stationId,
      "x-stillfail-caps": "org-oneway,org-rpc",
    },
  }));
  await connectedReached;

  assert.deepEqual(await obj.deliver(stationId, { state: true, frame: ctrlFrame, frames: ['{"type":"models","etag":"stale"}'] }), { live: true });
  releaseConnected();
  const res = await pending;
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "capabilities_changed" });
  assert.deepEqual(left, [[stationId, 2]], "409 with no open socket releases the Directory live entry immediately");

  assert.deepEqual(await obj.deliver(stationId, { frames: ['{"type":"release"}'] }), { live: false });
});

test("Station reconciles Directory gen across concurrent opening abort and subsequent failure", async () => {
  const { Station } = await loadCloudBundle();
  const ctrlFrame = JSON.stringify({
    type: "state",
    workspace: "ws_a",
    workspace_name: "A",
    peers: [],
    workspaces: [],
    controlled_workspaces: [{ workspace: "ws_b", workspace_name: "B", peers: [{ id: "st_b", name: "b", version: "1.0.0" }] }],
  });
  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebSocketRequestResponsePair === "undefined") {
    g.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
      request: string;
      response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    };
  }
  const kv = new Map<string, unknown>();
  const ctx = {
    storage: {
      kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => { kv.set(k, v); } },
      getAlarm: async () => Date.now() + 60_000,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
    acceptWebSocket: () => {},
  };
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let markFirstReached!: () => void;
  const firstReached = new Promise<void>((resolve) => {
    markFirstReached = resolve;
  });
  let calls = 0;
  const left: Array<[string, number]> = [];
  const dirStub = {
    stationConnected: async () => {
      calls++;
      if (calls === 1) {
        markFirstReached();
        await firstHeld;
        throw new Error("directory unavailable");
      }
      return { frame: ctrlFrame, gen: 5 };
    },
    stationState: async () => ctrlFrame,
    stationLeft: async (st: string, gen: number) => {
      left.push([st, gen]);
    },
    stationSaid: async () => [],
    stationPersonLockAsks: async () => [],
  };
  const env = {
    PUBLIC_ORIGIN: "https://app.example.com",
    STATION_GRANT_KEY: "",
    DIRECTORY: {
      idFromName: (n: string) => n,
      get: () => dirStub,
      getByName: () => dirStub,
    },
  };
  const stationId = "c".repeat(64);
  const obj = new Station(ctx, env);
  const first = obj.fetch(new Request("https://app.example.com/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": stationId,
      "x-stillfail-caps": "org-oneway,org-oneway-ctrl,org-rpc",
    },
  }));
  await firstReached;

  // Second opening gets gen 5 from Directory and aborts with 409 while first is still opening.
  const second = await obj.fetch(new Request("https://app.example.com/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": stationId,
      "x-stillfail-caps": "org-oneway,org-rpc",
    },
  }));
  assert.equal(second.status, 409);
  assert.deepEqual(left, [], "must not call stationLeft while another opening is still in flight");

  // First opening now fails before obtaining a gen of its own; the carried gen 5 must still be released.
  releaseFirst();
  await assert.rejects(first, /directory unavailable/);
  assert.deepEqual(left, [[stationId, 5]], "last failing opening releases carried Directory gen");
});
