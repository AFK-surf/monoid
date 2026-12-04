import test from "node:test";
import assert from "node:assert/strict";
import { HubClient, generateHubPqKey } from "../src/mesh/hub-client.ts";
import { HubClientBridge, isClientHubIrohOnlyPath, liveChannelOf } from "../src/mesh/hub-client-bridge.ts";
import { effectiveHubSettings, hubCursorPath, hubWorkspaces } from "../src/mesh/hub-sync.ts";
import { CLIENT_RES_MAX_BYTES, HUB_PROTOCOL, hubClientHelloSignMessage, type FromHub } from "../src/mesh/hub-protocol.ts";
import { MockHub, manualTimers, settle } from "./mock-hub.ts";

function fakeCloud(opts: { ws: string; locked?: boolean; rig?: boolean }) {
  const listeners = new Set<() => void>();
  let locked = opts.locked === true;
  return {
    state: { workspace: opts.ws, grant_keys: { keys: [] } },
    peersCurrent: true,
    home: () => opts.ws,
    membership: (ws: string) => (ws === opts.ws ? { workspace: ws, revocations: [], peers: [] } : null),
    fullMemberships: () => (opts.rig ? [] : [{ workspace: opts.ws, revocations: [], peers: [] }]),
    rigIn: (ws: string) => (opts.rig && ws === opts.ws ? "owner-1" : null),
    locked: (ws: string | null) => (locked && (ws === null || ws === opts.ws) ? { waiting: false } : null),
    listen: (f: () => void) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    setLocked(v: boolean) {
      locked = v;
      for (const f of listeners) f();
    },
  } as any;
}

function fakeEvents() {
  const opens: {
    ws: string; host: boolean; logs: [string, number][]; since: string | null; spare: string[] | null;
    push: (chunk: string) => void; closed: boolean;
  }[] = [];
  const events = {
    async open(viewer: any, _lang: any, host: boolean, _live: any, logs: [string, number][], since: string | null, _brief: boolean, _logins: string[], _running: boolean, spare: string[] | null) {
      const queue: Buffer[] = [];
      let wake: (() => void) | null = null;
      const rec = {
        ws: viewer.workspace,
        host,
        logs,
        since,
        spare,
        closed: false,
        push(chunk: string) {
          queue.push(Buffer.from(chunk, "utf8"));
          wake?.();
          wake = null;
        },
      };
      opens.push(rec);
      const it: AsyncIterableIterator<Buffer> = {
        [Symbol.asyncIterator]: () => it,
        async next() {
          while (queue.length === 0 && !rec.closed) {
            await new Promise<void>((r) => { wake = r; });
          }
          if (queue.length === 0) return { done: true, value: undefined };
          return { done: false, value: queue.shift()! };
        },
        async return() {
          rec.closed = true;
          wake?.();
          wake = null;
          return { done: true, value: undefined };
        },
      };
      return { status: 200, headers: { "content-type": "text/event-stream" }, body: it };
    },
  } as any;
  return { events, opens };
}

function connectMockClient(hub: MockHub, opts: { id: string; account: string; workspaces: string[]; readOnly?: boolean }) {
  const pq = generateHubPqKey();
  const heard: FromHub[] = [];
  let closed = false;
  const sock = hub.dial("ws://127.0.0.1/v1/hub/ws", {
    open: () => {},
    message: (text) => {
      const f = JSON.parse(text) as FromHub;
      heard.push(f);
      if (f.type === "challenge") {
        const msg = hubClientHelloSignMessage(f.nonce, opts.id, opts.workspaces);
        sock.send(JSON.stringify({
          type: "hello",
          protocol: HUB_PROTOCOL,
          role: "client",
          station: opts.id,
          account: opts.account,
          readOnly: opts.readOnly === true,
          workspaces: opts.workspaces,
          epoch: 0,
          publicKey: pq.publicKey,
          signature: pq.sign(msg),
        }));
      }
    },
    close: () => { closed = true; },
  });
  return {
    heard,
    send: (frame: any) => sock.send(JSON.stringify(frame)),
    close: () => sock.close(),
    isClosed: () => closed,
  };
}

test("HubClientBridge: routes client.req to Admin.handle, enforces readOnly, caps payload size, and classifies paths", async () => {
  assert.equal(isClientHubIrohOnlyPath("/admin/api/events?running=1"), true);
  assert.equal(isClientHubIrohOnlyPath("/admin/api/lock/person"), true);
  assert.equal(isClientHubIrohOnlyPath("/admin/api/drive/read?path=x"), true);
  assert.equal(isClientHubIrohOnlyPath("/admin/api/preview/3000/"), true);
  assert.equal(isClientHubIrohOnlyPath("/admin/api/chats?shared=1"), false);
  assert.equal(liveChannelOf("live", { key: "s1" }), "open:s1");
  assert.equal(liveChannelOf("host", { cpu: 0.2 }), "host");
  assert.equal(liveChannelOf("job-log", { id: "j1" }), "job:j1");
  assert.equal(liveChannelOf("thread", { id: 1 }), null);

  const hub = new MockHub();
  const timers = manualTimers();
  const cloud = fakeCloud({ ws: "ws-1" });
  const { events } = fakeEvents();
  const seenReqs: any[] = [];
  const admin = {
    async handle(r: any) {
      seenReqs.push(r);
      if (r.path === "/chats") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ ok: true, viewer: r.viewer.email, role: r.viewer.role, shared: r.query })),
        };
      }
      if (r.path === "/huge") {
        return {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          body: Buffer.alloc(CLIENT_RES_MAX_BYTES + 1024, 0x41),
        };
      }
      return { status: 404, headers: { "content-type": "application/json" }, body: Buffer.from('{"error":"not found"}') };
    },
  } as any;

  const station = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-a",
    workspaces: () => ["ws-1"],
    cursorPath: null,
    dial: hub.dial,
    after: timers.after,
  });
  const bridge = new HubClientBridge(station, { cloud, admin, events, after: timers.after });
  bridge.start();
  station.start();

  const client = connectMockClient(hub, { id: "cli-1", account: "lin@example.com", workspaces: ["ws-1"], readOnly: true });
  await settle(hub);

  // 1. Normal RPC succeeds with authenticated account & readOnly role.
  client.send({
    type: "client.req",
    id: "req-1",
    workspace: "ws-1",
    to: "st-a",
    method: "GET",
    path: "/admin/api/chats?shared=1",
  });
  await settle(hub);
  const res1 = client.heard.find((f) => f.type === "client.res" && f.id === "req-1") as any;
  assert.ok(res1, "received client.res");
  assert.equal(res1.status, 200);
  const body1 = JSON.parse(Buffer.from(res1.bodyB64, "base64").toString("utf8"));
  assert.equal(body1.viewer, "lin@example.com");
  assert.equal(body1.role, "viewer");

  // 2. Oversized response returns too_large for transparent iroh fallback.
  client.send({ type: "client.req", id: "req-huge", workspace: "ws-1", to: "st-a", method: "GET", path: "/admin/api/huge" });
  await settle(hub);
  const errHuge = client.heard.find((f) => f.type === "client.res.err" && f.id === "req-huge") as any;
  assert.equal(errHuge?.code, "too_large");

  // 3. Iroh-only path (/lock) returns too_large.
  client.send({ type: "client.req", id: "req-lock", workspace: "ws-1", to: "st-a", method: "GET", path: "/admin/api/lock" });
  await settle(hub);
  const errLock = client.heard.find((f) => f.type === "client.res.err" && f.id === "req-lock") as any;
  assert.equal(errLock?.code, "too_large");

  // 4. Safe-mode workspace lock fails closed with no_link.
  cloud.setLocked(true);
  await settle(hub);
  client.send({ type: "client.req", id: "req-locked", workspace: "ws-1", to: "st-a", method: "GET", path: "/admin/api/chats" });
  await settle(hub);
  const errLocked = client.heard.find((f) => f.type === "client.res.err" && f.id === "req-locked") as any;
  assert.equal(errLocked?.code, "no_link");

  client.close();
  bridge.stop();
  station.stop();
});

test("HubClientBridge: fans out workspace SSE once, skips private events, and focus-gates live streams via client.watch", async () => {
  const hub = new MockHub();
  const timers = manualTimers();
  const cloud = fakeCloud({ ws: "ws-1" });
  const { events, opens } = fakeEvents();
  const admin = { async handle() { return { status: 200, headers: {}, body: Buffer.alloc(0) }; } } as any;

  const station = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-a",
    workspaces: () => ["ws-1"],
    cursorPath: null,
    dial: hub.dial,
    after: timers.after,
  });
  const bridge = new HubClientBridge(station, { cloud, admin, events, after: timers.after });
  bridge.start();
  station.start();

  const c1 = connectMockClient(hub, { id: "cli-1", account: "a@example.com", workspaces: ["ws-1"] });
  const c2 = connectMockClient(hub, { id: "cli-2", account: "b@example.com", workspaces: ["ws-1"] });
  await settle(hub);

  // Exactly 1 internal events.open stream for ws-1 despite 2 clients, with spare=[] and host=false.
  assert.equal(opens.length, 1);
  assert.deepEqual(opens[0]!.spare, []);
  assert.equal(opens[0]!.host, false);

  // Push workspace event + private event + control event.
  opens[0]!.push("id: 1.1\nevent: made\ndata: {\"rows\":true}\n\n");
  opens[0]!.push("id: 1.2\nevent: stars\ndata: {\"workspace\":\"ws-1\"}\n\n");
  opens[0]!.push("id: 1.3\nevent: thread\ndata: {\"id\":42,\"entries\":[{\"text\":\"hi\"}]}\n\n");
  await settle(hub);

  const c1Events = c1.heard.filter((f) => f.type === "client.event") as any[];
  const c2Events = c2.heard.filter((f) => f.type === "client.event") as any[];
  assert.equal(c1Events.length, 1);
  assert.equal(c2Events.length, 1);
  assert.equal(c1Events[0].event, "thread");
  assert.equal(c1Events[0].eventId, "1.3");
  assert.equal(c1Events[0].data.id, 42);

  // c1 focuses open session "sess-9" + host; c2 stays unfocused.
  c1.send({ type: "client.focus", workspace: "ws-1", station: "st-a", open: ["sess-9"], host: true });
  await settle(hub);
  timers.fire(100);
  await settle(hub);

  // Stream reopened with since="1.3", spare=["sess-9"], host=true; old stream closed.
  assert.equal(opens.length, 2);
  assert.equal(opens[0]!.closed, true);
  assert.equal(opens[1]!.since, "1.3");
  assert.deepEqual(opens[1]!.spare, ["sess-9"]);
  assert.equal(opens[1]!.host, true);

  // Push live delta on sess-9: ONLY c1 receives client.live, NOT c2.
  opens[1]!.push("event: live\ndata: {\"key\":\"sess-9\",\"delta\":\"hello\"}\n\n");
  opens[1]!.push("event: host\ndata: {\"cpu\":0.42}\n\n");
  await settle(hub);

  const c1Lives = c1.heard.filter((f) => f.type === "client.live") as any[];
  const c2Lives = c2.heard.filter((f) => f.type === "client.live") as any[];
  assert.equal(c1Lives.length, 2);
  assert.equal(c1Lives[0].channel, "open:sess-9");
  assert.equal(c1Lives[1].channel, "host");
  assert.equal(c2Lives.length, 0);

  // c1 disconnects -> MockHub sends empty client.watch -> bridge reopens stream back to idle (spare=[], host=false).
  c1.close();
  await settle(hub);
  timers.fire(100);
  await settle(hub);
  assert.equal(opens.length, 3);
  assert.deepEqual(opens[2]!.spare, []);
  assert.equal(opens[2]!.host, false);

  c2.close();
  bridge.stop();
  station.stop();
});

test("HubClient: dynamic tokenProvider fetches, caches, and refreshes station ML-DSA-87 JWT on workspace change or expiry", async () => {
  const hub = new MockHub();
  const timers = manualTimers();
  let nowMs = 1_700_000_000_000;
  let workspaces = ["ws-1"];
  let calls = 0;
  const seenPkSha: string[] = [];

  const station = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-auto",
    workspaces: () => workspaces,
    cursorPath: null,
    dial: hub.dial,
    after: timers.after,
    now: () => nowMs,
    tokenProvider: async (pkSha256) => {
      calls++;
      seenPkSha.push(pkSha256);
      return {
        token: `jwt-${calls}`,
        expiresAt: Math.floor(nowMs / 1000) + 3600,
        workspaces: [...workspaces],
      };
    },
  });

  station.start();
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 1);
  assert.equal(seenPkSha[0]!.length, 64);

  // Reconnect while token is fresh & workspaces unchanged -> reuses cached token (0 extra calls).
  station.reconnect();
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 1);

  // Workspaces change -> invalidates cached token and fetches fresh JWT covering new workspace.
  workspaces = ["ws-1", "ws-2"];
  station.workspacesChanged();
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 2);

  // Advance clock within 10-minute refresh margin -> reconnect fetches fresh JWT.
  nowMs += 3100 * 1000;
  station.reconnect();
  await settle(hub);
  assert.equal(station.connected(), true);
  assert.equal(calls, 3);

  station.stop();
});

test("hubWorkspaces excludes locked (safe-mode) and non-allowlisted workspaces; effectiveHubSettings and hubCursorPath", () => {
  const lockedSet = new Set<string>(["ws-locked"]);
  const multiCloud = {
    state: {
      workspace: "ws-home",
      hub: { url: "https://hub.example.com", workspaces: ["ws-home", "ws-locked", "ws-other"] },
    },
    peersCurrent: true,
    home: () => "ws-home",
    fullMemberships: () => [
      { workspace: "ws-home", revocations: [], peers: [] },
      { workspace: "ws-locked", revocations: [], peers: [] },
      { workspace: "ws-off", revocations: [], peers: [] },
    ],
    locked: (ws: string | null) => {
      const id = ws === null ? "ws-home" : ws;
      return lockedSet.has(id) ? { waiting: false } : null;
    },
  } as any;

  // Without allowlist: excludes locked ws-locked, keeps unlocked ws-home & ws-off.
  assert.deepEqual(hubWorkspaces(multiCloud, null), ["ws-home", "ws-off"]);
  // With allowlist: excludes BOTH ws-locked (safe mode) AND ws-off (not in allowlist).
  assert.deepEqual(hubWorkspaces(multiCloud, ["ws-home", "ws-locked"]), ["ws-home"]);
  // Locking home workspace excludes it immediately.
  lockedSet.add("ws-home");
  assert.deepEqual(hubWorkspaces(multiCloud, ["ws-home", "ws-locked"]), []);

  // effectiveHubSettings: Cloud-managed when local hub.url is absent; local overrides Cloud.
  const effCloud = effectiveHubSettings({}, multiCloud, {});
  assert.ok(effCloud);
  assert.equal(effCloud.cloudManaged, true);
  assert.equal(effCloud.settings.url, "wss://hub.example.com/v1/hub/ws");

  const effLocal = effectiveHubSettings({ hub: { url: "wss://local.example.com/v1/hub/ws", token: "tok" } }, multiCloud, {});
  assert.ok(effLocal);
  assert.equal(effLocal.cloudManaged, false);
  assert.equal(effLocal.settings.url, "wss://local.example.com/v1/hub/ws");

  // hubCursorPath isolates persisted inbox cursors per Hub URL.
  const p1 = hubCursorPath("/tmp/station-data", "wss://hub-a.example.com/v1/hub/ws");
  const p2 = hubCursorPath("/tmp/station-data", "wss://hub-b.example.com/v1/hub/ws");
  assert.notEqual(p1, p2);
});

test("HubClient: unauthorized error before welcome invalidates cached JWT for immediate refresh on reconnect", async () => {
  const timers = manualTimers();
  let nowMs = 1_700_000_000_000;
  let tokenCalls = 0;
  let helloCount = 0;
  const seenTokens: string[] = [];

  const dial = (_url: string, on: { open: () => void; message: (t: string) => void; close: (c: number, r: string) => void }) => {
    const sock = {
      send(text: string) {
        const frame = JSON.parse(text);
        if (frame.type === "hello") {
          helloCount++;
          seenTokens.push(frame.token);
          if (helloCount === 1) {
            on.message(JSON.stringify({ type: "error", code: "unauthorized", error: "rotated key" }));
            on.close(1008, "unauthorized");
          } else {
            on.message(JSON.stringify({ type: "welcome", protocol: HUB_PROTOCOL, hubId: "h1", station: "st-rot", epoch: frame.epoch }));
          }
        }
      },
      close() {},
    };
    queueMicrotask(() => {
      on.open();
      on.message(JSON.stringify({ type: "challenge", nonce: `n-${helloCount + 1}` }));
    });
    return sock;
  };

  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-rot",
    workspaces: () => ["ws-1"],
    cursorPath: null,
    dial,
    after: timers.after,
    now: () => nowMs,
    tokenProvider: async () => {
      tokenCalls++;
      return { token: `jwt-v${tokenCalls}`, expiresAt: Math.floor(nowMs / 1000) + 7200, workspaces: ["ws-1"] };
    },
  });

  client.start();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tokenCalls, 1);
  assert.equal(client.connected(), false);

  // Backoff reconnect must fetch a fresh JWT instead of reusing rejected jwt-v1.
  timers.fire(10_000);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tokenCalls, 2);
  assert.deepEqual(seenTokens, ["jwt-v1", "jwt-v2"]);
  assert.equal(client.connected(), true);
  client.stop();
});

test("HubClientBridge: enforces workspace allowlist on streams/RPCs and blocks revoked accounts", async () => {
  const hub = new MockHub();
  const timers = manualTimers();
  const listeners = new Set<() => void>();
  const cloud = {
    state: { workspace: "ws-allowed", grant_keys: { keys: [] } },
    peersCurrent: true,
    home: () => "ws-allowed",
    membership: (ws: string) =>
      ws === "ws-allowed" || ws === "ws-disabled"
        ? { workspace: ws, revocations: [{ kind: "sub", id: "revoked-user", at: 100 }], peers: [] }
        : null,
    fullMemberships: () => [
      { workspace: "ws-allowed", revocations: [], peers: [] },
      { workspace: "ws-disabled", revocations: [], peers: [] },
    ],
    rigIn: () => null,
    locked: () => null,
    listen: (f: () => void) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
  } as any;
  const { events, opens } = fakeEvents();
  const admin = {
    async handle() {
      return { status: 200, headers: {}, body: Buffer.from("{}") };
    },
  } as any;

  const station = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: "st-a",
    workspaces: () => ["ws-allowed"],
    cursorPath: null,
    dial: hub.dial,
    after: timers.after,
  });
  const bridge = new HubClientBridge(station, {
    cloud,
    admin,
    events,
    workspaces: () => ["ws-allowed"],
    after: timers.after,
  });
  bridge.start();
  station.start();
  await settle(hub);

  // Only ws-allowed opened an event stream; ws-disabled never leaked events to Hub.
  assert.deepEqual(opens.map((o) => o.ws), ["ws-allowed"]);

  // RPC targeting ws-disabled is refused even though the station is a full member of ws-disabled.
  const deniedWs = await bridge.handleClientReq({
    type: "client.req.in", id: "r-dis", workspace: "ws-disabled",
    account: "ok-user", method: "GET", path: "/overview",
  });
  assert.ok("code" in deniedWs && deniedWs.code === "refused");

  // RPC from a revoked account without a fresh credential is refused.
  const deniedRevoked = await bridge.handleClientReq({
    type: "client.req.in", id: "r-rev", workspace: "ws-allowed",
    account: "revoked-user", method: "GET", path: "/overview",
  });
  assert.ok("code" in deniedRevoked && deniedRevoked.code === "refused");

  bridge.stop();
  station.stop();
});
