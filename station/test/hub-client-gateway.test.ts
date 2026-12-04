import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { HubClient, generateHubPqKey } from "../src/mesh/hub-client.ts";
import { HubClientBridge, isClientHubIrohOnlyPath, liveChannelOf } from "../src/mesh/hub-client-bridge.ts";
import { effectiveHubSettings, hubCursorPath, hubWorkspaces, startHub } from "../src/mesh/hub-sync.ts";
import { CLIENT_RES_MAX_BYTES, HUB_PROTOCOL, hubClientHelloSignMessage, type FromHub } from "../src/mesh/hub-protocol.ts";
import { followMarks, StationMarks } from "../src/mesh/station-marks.ts";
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
          // As the station's Events does (events.ts `spare`): a non-null spare passes `live` only for the keys it names.
          const live = /^event: live$/m.test(chunk) ? /"key":"([^"]*)"/.exec(chunk)?.[1] : undefined;
          if (live !== undefined && spare !== null && !spare.includes(live)) return;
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
  assert.equal(liveChannelOf("live", { key: "s1" }), null);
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

  // Exactly 1 internal events.open stream for ws-1 despite 2 clients, unfiltered (spare=null) and host=false.
  assert.equal(opens.length, 1);
  assert.equal(opens[0]!.spare, null);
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
  // Cold focus open (idle -> focused) reopens immediately (0ms) without waiting for debounce timer.
  c1.send({ type: "client.focus", workspace: "ws-1", station: "st-a", open: ["sess-9"], host: true });
  await settle(hub);

  // Stream reopened immediately with since="1.3", still unfiltered, host=true; old stream closed.
  assert.equal(opens.length, 2);
  assert.equal(opens[0]!.closed, true);
  assert.equal(opens[1]!.since, "1.3");
  assert.equal(opens[1]!.spare, null);
  assert.equal(opens[1]!.host, true);

  // Rapid switch while already focused IS debounced until timer fires.
  c1.send({ type: "client.focus", workspace: "ws-1", station: "st-a", open: ["sess-10"], host: true });
  await settle(hub);
  assert.equal(opens.length, 2, "rapid warm focus switch should debounce");
  c1.send({ type: "client.focus", workspace: "ws-1", station: "st-a", open: ["sess-9"], host: true });
  await settle(hub);
  assert.equal(opens.length, 2, "reverting within debounce window avoids redundant reopen");

  // Push a host sample: ONLY c1 (which asked for host) receives client.live, NOT c2.
  opens[1]!.push("event: host\ndata: {\"cpu\":0.42}\n\n");
  await settle(hub);

  const c1Lives = c1.heard.filter((f) => f.type === "client.live") as any[];
  const c2Lives = c2.heard.filter((f) => f.type === "client.live") as any[];
  assert.equal(c1Lives.length, 1);
  assert.equal(c1Lives[0].channel, "host");
  assert.equal(c2Lives.length, 0);

  // c1 disconnects -> MockHub sends empty client.watch -> bridge reopens stream back to idle (host=false).
  c1.close();
  await settle(hub);
  timers.fire(100);
  await settle(hub);
  assert.equal(opens.length, 3);
  assert.equal(opens[2]!.spare, null);
  assert.equal(opens[2]!.host, false);

  c2.close();
  bridge.stop();
  station.stop();
});

test("HubClientBridge: a session's live deltas reach every client of the workspace, whatever each focuses", async () => {
  // A focus names one station per client and moves with what the client shows; a session's deltas must reach every
  // client as a direct `/events` stream gives them, also when some client watches that session.
  const hub = new MockHub();
  const timers = manualTimers();
  const cloud = fakeCloud({ ws: "ws-1" });
  const { events, opens } = fakeEvents();
  const admin = { async handle() { return { status: 200, headers: {}, body: Buffer.alloc(0) }; } } as any;
  const station = new HubClient({ url: "ws://127.0.0.1/v1/hub/ws", station: "st-a", workspaces: () => ["ws-1"], cursorPath: null, dial: hub.dial, after: timers.after });
  const bridge = new HubClientBridge(station, { cloud, admin, events, after: timers.after });
  bridge.start();
  station.start();
  const c1 = connectMockClient(hub, { id: "cli-1", account: "a@example.com", workspaces: ["ws-1"] });
  const c2 = connectMockClient(hub, { id: "cli-2", account: "b@example.com", workspaces: ["ws-1"] });
  await settle(hub);

  opens[0]!.push("id: 2.1\nevent: live\ndata: {\"key\":\"sess-run\",\"delta\":\"working\"}\n\n");
  await settle(hub);
  for (const c of [c1, c2]) {
    const live = c.heard.filter((f) => f.type === "client.event" && (f as any).event === "live") as any[];
    assert.equal(live.length, 1);
    assert.equal(live[0].data.key, "sess-run");
  }

  // A session c1 watches still reaches c2, which does not.
  c1.send({ type: "client.focus", workspace: "ws-1", station: "st-a", open: ["sess-9"] });
  await settle(hub);
  opens[1]!.push("event: live\ndata: {\"key\":\"sess-9\",\"delta\":\"hi\"}\n\n");
  await settle(hub);
  for (const c of [c1, c2]) {
    assert.equal(c.heard.filter((f) => f.type === "client.event" && (f as any).event === "live" && (f as any).data?.key === "sess-9").length, 1);
    assert.equal(c.heard.filter((f) => f.type === "client.live").length, 0);
  }

  c1.close();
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

  // No-op workspacesChanged() returns false and does not reconnect.
  assert.equal(station.workspacesChanged(), false);
  assert.equal(calls, 1);

  // Workspaces change -> returns true, invalidates cached token and fetches fresh JWT covering new workspace.
  workspaces = ["ws-1", "ws-2"];
  assert.equal(station.workspacesChanged(), true);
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
  // Locking home workspace excludes it immediately, and effectiveHubSettings returns null when all allowlisted workspaces are locked.
  lockedSet.add("ws-home");
  assert.deepEqual(hubWorkspaces(multiCloud, ["ws-home", "ws-locked"]), []);
  assert.equal(effectiveHubSettings({}, multiCloud, {}), null);

  // Unlocking ws-home enables Cloud-managed Hub; local hub.url still overrides Cloud.
  lockedSet.delete("ws-home");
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

  // A client.focus / client.watch targeting ws-disabled must not open a stream for ws-disabled.
  const rogue = connectMockClient(hub, { id: "cli-rogue", account: "ok-user", workspaces: ["ws-disabled"] });
  await settle(hub);
  rogue.send({ type: "client.focus", workspace: "ws-disabled", station: "st-a", open: ["s-secret"], host: true });
  await settle(hub);
  timers.fire(100);
  await settle(hub);
  assert.deepEqual(opens.map((o) => o.ws), ["ws-allowed"]);
  rogue.close();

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

function signMemberJwt(privateKey: any, kid: string, claims: Record<string, unknown>): string {
  const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = b64u({ alg: "EdDSA", typ: "stillfail-member+jwt", kid });
  const body = b64u(claims);
  const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}

test("HubClientBridge: requires signed credential when grant_keys present, enforces sub binding and iat <= r.at revocations", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = { ...(publicKey.export({ format: "jwk" }) as any), kid: "gk-1" };
  const nowSec = Math.floor(Date.now() / 1000);
  const revAt = nowSec - 100;

  const hub = new MockHub();
  const timers = manualTimers();
  const cloud = {
    state: { workspace: "ws-1", grant_keys: { keys: [jwk] } },
    peersCurrent: true,
    home: () => "ws-1",
    membership: (ws: string) =>
      ws === "ws-1" ? { workspace: ws, revocations: [{ kind: "sub", id: "u-42", at: revAt }], peers: [] } : null,
    fullMemberships: () => [{ workspace: "ws-1", revocations: [{ kind: "sub", id: "u-42", at: revAt }], peers: [] }],
    rigIn: () => null,
    locked: () => null,
    listen: () => () => {},
  } as any;
  const { events } = fakeEvents();
  const seenViewers: any[] = [];
  const admin = {
    async handle(r: any) {
      seenViewers.push(r.viewer);
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ sub: r.viewer.sub, email: r.viewer.email, role: r.viewer.role })) };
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
  const bridge = new HubClientBridge(station, { cloud, admin, events, workspaces: () => ["ws-1"], after: timers.after });

  // 1. Missing credential fails closed when grant_keys is populated.
  const noCred = await bridge.handleClientReq({
    type: "client.req.in", id: "r-nocred", workspace: "ws-1", account: "u-42", method: "GET", path: "/overview",
  });
  assert.ok("code" in noCred && noCred.code === "refused");

  // 2. Signed credential issued before/at revocation time (`iat <= r.at`) is refused.
  const deviceHex = "d".repeat(64);
  const oldCred = signMemberJwt(privateKey, "gk-1", {
    iss: "stillfail-cloud", sub: "u-42", email: "lin@example.com", name: "Lin", role: "member",
    ws: "ws-1", device: deviceHex, sid: "s-1", iat: revAt - 10, exp: nowSec + 3600,
  });
  const revokedRes = await bridge.handleClientReq({
    type: "client.req.in", id: "r-old", workspace: "ws-1", account: "u-42", credential: oldCred, method: "GET", path: "/overview",
  });
  assert.ok("code" in revokedRes && revokedRes.code === "refused");

  // 3. Re-joined member credential issued AFTER revocation (`iat > r.at`) succeeds with real sub/email/role.
  const freshCred = signMemberJwt(privateKey, "gk-1", {
    iss: "stillfail-cloud", sub: "u-42", email: "lin@example.com", name: "Lin", role: "admin",
    ws: "ws-1", device: deviceHex, sid: "s-2", iat: revAt + 10, exp: nowSec + 3600,
  });
  const okRes = await bridge.handleClientReq({
    type: "client.req.in", id: "r-fresh", workspace: "ws-1", account: "u-42", credential: freshCred, method: "GET", path: "/overview",
  });
  assert.ok("status" in okRes && okRes.status === 200);
  assert.equal(seenViewers[0]?.sub, "u-42");
  assert.equal(seenViewers[0]?.email, "lin@example.com");
  assert.equal(seenViewers[0]?.role, "admin");

  // 4. Credential belonging to a different sub than Hub JWT account is refused.
  const mismatchRes = await bridge.handleClientReq({
    type: "client.req.in", id: "r-mismatch", workspace: "ws-1", account: "u-other", credential: freshCred, method: "GET", path: "/overview",
  });
  assert.ok("code" in mismatchRes && mismatchRes.code === "refused");
});

test("startHub: refuses inbound ask.in for locked & non-allowlisted workspaces and fails over to P2P when Hub disconnects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-start-test-"));
  try {
    const hub = new MockHub();
    const sentFrames: any[] = [];
    let stationOnMessage: ((text: string) => void) | null = null;
    const spyDial: typeof hub.dial = (url, on) => {
      stationOnMessage = on.message;
      const inner = hub.dial(url, on);
      return {
        send: (text) => {
          sentFrames.push(JSON.parse(text));
          inner.send(text);
        },
        close: () => inner.close(),
      };
    };

    const peerId = "b".repeat(64);
    const myId = "a".repeat(64);
    const lockedSet = new Set(["ws-locked"]);
    const listeners = new Set<() => void>();
    const cloud = {
      data: dir,
      path: join(dir, "cloud.json"),
      state: {
        station: myId,
        workspace: "ws-open",
        hub: { url: "ws://127.0.0.1/v1/hub/ws", workspaces: ["ws-open", "ws-locked"] },
        joined: [
          { workspace: "ws-locked", peers: [{ id: peerId }] },
          { workspace: "ws-off", peers: [{ id: peerId }] },
        ],
        peers: [{ id: peerId }],
      },
      peersCurrent: true,
      home: () => "ws-open",
      membership: (ws: string) =>
        ws === "ws-open" || ws === "ws-locked" || ws === "ws-off"
          ? { workspace: ws, home: ws === "ws-open", revocations: [], peers: [{ id: peerId }] }
          : null,
      fullMemberships: () => [
        { workspace: "ws-open", home: true, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-locked", home: false, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-off", home: false, revocations: [], peers: [{ id: peerId }] },
      ],
      memberships: () => [
        { workspace: "ws-open", home: true, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-locked", home: false, revocations: [], peers: [{ id: peerId }] },
        { workspace: "ws-off", home: false, revocations: [], peers: [{ id: peerId }] },
      ],
      rigIn: () => null,
      rigOf: () => null,
      unprotected: () => [],
      waiting: () => false,
      rigs: () => [],
      chain: () => null,
      lockOff: () => null,
      locked: (ws: string | null) => {
        const id = ws === null ? "ws-open" : ws;
        return lockedSet.has(id) ? { waiting: false } : null;
      },
      listen: (f: () => void) => {
        listeners.add(f);
        return () => listeners.delete(f);
      },
    } as any;

    const handled: { ws: string; from: string; method: string }[] = [];
    const peers = {
      async handle(ws: string, from: string, req: any) {
        handled.push({ ws, from, method: String(req?.method ?? "") });
        return { ok: true, ws };
      },
    } as any;
    const irohCalls: { peer: string; ws: string | null; method: string }[] = [];
    const iroh = (async (peer: string, ws: string | null, req: any) => {
      irohCalls.push({ peer, ws, method: String(req?.method ?? "") });
      return { marks: {} };
    }) as any;
    const side = {
      hub: { current: null as any, listeners: new Set<(h: any) => void>() },
      peers: { route: null },
      busy: new Set<() => boolean>(),
    } as any;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* startHub(
            { url: "ws://127.0.0.1/v1/hub/ws", mode: "resident", fallback: true },
            {
              cloud,
              station: myId,
              data: dir,
              iroh,
              peers,
              side,
              cloudManaged: true,
              answerDirectory: async () => ({}),
              dial: spyDial,
            },
          );
          yield* Effect.promise(() => settle(hub));
          assert.equal(started.client.connected(), true);
          assert.equal(started.carries("ws-open"), true);
          assert.equal(started.carries("ws-locked"), false);
          assert.equal(started.carries("ws-off"), false);

          // 1. Rogue Hub injects ask.in & inbox.msg targeting locked workspace & non-allowlisted workspace: MUST be refused!
          stationOnMessage!(JSON.stringify({ type: "ask.in", id: "atk-locked", workspace: "ws-locked", from: peerId, request: { method: "describe" } }));
          stationOnMessage!(JSON.stringify({ type: "ask.in", id: "atk-off", workspace: "ws-off", from: peerId, request: { method: "describe" } }));
          stationOnMessage!(JSON.stringify({ type: "inbox.msg", seq: 1, msgId: "m-locked", workspace: "ws-locked", from: peerId, request: { method: "session.notice" } }));
          stationOnMessage!(JSON.stringify({ type: "ask.in", id: "ok-open", workspace: "ws-open", from: peerId, request: { method: "describe" } }));
          yield* Effect.promise(() => settle(hub));

          const errLocked = sentFrames.find((f) => f.type === "reply" && f.id === "atk-locked");
          const errOff = sentFrames.find((f) => f.type === "reply" && f.id === "atk-off");
          const okOpen = sentFrames.find((f) => f.type === "reply" && f.id === "ok-open");
          assert.equal(errLocked?.refused, true, "inbound ask.in on locked workspace must be refused");
          assert.equal(errOff?.refused, true, "inbound ask.in on non-allowlisted workspace must be refused");
          assert.equal(okOpen?.result?.ok, true, "inbound ask.in on allowed unlocked workspace succeeds");
          assert.deepEqual(handled.filter((h) => h.from === peerId).map((h) => h.ws), ["ws-open"]);
          assert.equal(handled.some((h) => h.ws === "ws-locked" || h.ws === "ws-off"), false);

          // 2. Disconnect failover: followMarks skips ws-open while Hub is connected, then immediately syncs over P2P on disconnect.
          const marks = new StationMarks(cloud);
          const p2pMarkCalls: string[] = [];
          const p2pCall = async (_peer: string, ws: string | null, req: any) => {
            p2pMarkCalls.push(`${ws ?? "ws-open"}:${req?.method}`);
            return { marks: {} };
          };
          const watchHub = (f: () => void) => {
            const listener = () => f();
            side.hub.listeners.add(listener);
            return () => { side.hub.listeners.delete(listener); };
          };
          const stopMarks = followMarks(marks, p2pCall, undefined, started.carries, watchHub);
          try {
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 15)));
            // While Hub is connected: ws-open is skipped (synced via HubSyncBridge), while ws-locked & ws-off sync P2P.
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-open:")), false);
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-locked:")), true);
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-off:")), true);

            // Hub drops -> carries("ws-open") becomes false & watchHub triggers immediate P2P failover!
            hub.cut(myId);
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 15)));
            assert.equal(started.carries("ws-open"), false);
            assert.equal(p2pMarkCalls.some((c) => c.startsWith("ws-open:")), true, "followMarks must immediately fail over to P2P when Hub disconnects");
          } finally {
            stopMarks();
          }
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
