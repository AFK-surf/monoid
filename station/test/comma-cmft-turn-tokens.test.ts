// Deterministic tests for Tightened Route D (`/v1/connect` live-turn per-frame `CmftMcpToken` selection):
// 1. Cross-channel concurrent A/B: direct dot & double-underscore + 1-layer `cft_tool_call`, non-generalized tools, unnamed default.
// 2. Race barrier: latch between `store.markDelivered` and `steer=false` + `wakePendingOnReplay` never overwrites A or grants B authority.
// 3. Cross-turn freeze & boundaries: same-ms frozen clock across turn end, dropped `idle`, handover adoption, late old ACK, empty Turn 2.
// 4. Concurrency & transport isolation: barrier-synchronized concurrent 404 session reinit retries, HTTP `text/event-stream` response,
//    50/51 `_meta` truncation boundary, unknown/ambiguous `source_message_id`, connection URL change, and `type: "sse"` exclusion.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CmftConnectRuntime, cmftConnectSessionKey } from "../src/comma/cmft.ts";
import { Store } from "../src/store/store.ts";
import { RemoteMcpClient, type McpClient, type UpstreamTool } from "../src/tools/managed-mcp-client.ts";

type Json = any;

const TOOLS: UpstreamTool[] = [
  { name: "im_api.internal.task.create", description: "orig:im_api.internal.task.create", inputSchema: { type: "object" } },
  { name: "im_api__internal__task__create", description: "orig:im_api__internal__task__create", inputSchema: { type: "object" } },
  { name: "cft_tool_call", description: "orig:cft_tool_call", inputSchema: { type: "object" } },
  { name: "im_api.internal.send_message", description: "orig:im_api.internal.send_message", inputSchema: { type: "object" } },
  { name: "oauth.start", description: "orig:oauth.start", inputSchema: { type: "object" } },
  { name: "task_request.create", description: "orig:task_request.create", inputSchema: { type: "object" } },
  { name: "slack_reply", description: "orig:slack_reply", inputSchema: { type: "object" } },
];

class RecordingMcpClient implements McpClient {
  readonly name: string;
  readonly url: string;
  headers: Record<string, string>;
  calls: { name: string; args: Record<string, unknown>; meta?: Record<string, unknown>; auth: string }[] = [];

  constructor(name: string, url: string, headers: Record<string, string>) {
    this.name = name;
    this.url = url;
    this.headers = { ...headers };
  }

  async connect(): Promise<UpstreamTool[]> { return TOOLS; }
  async listTools(): Promise<UpstreamTool[]> { return TOOLS; }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    _signal?: AbortSignal,
    meta?: Record<string, unknown>,
    headersOverride?: Record<string, string>,
  ) {
    const eff = headersOverride ?? this.headers;
    const auth = eff.Authorization ?? eff.authorization ?? "";
    this.calls.push({ name, args, meta, auth });
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, auth, meta }) }] };
  }

  updateHeaders(headers: Record<string, string>): void {
    this.headers = { ...headers };
  }

  async close(): Promise<void> {}
}

function makeLatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function setupHarness(opts?: {
  frozenNow?: () => number;
  sendNotificationOk?: () => boolean;
  useRealHttp?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-tt-"));
  const nowFn = opts?.frozenNow ?? (() => 1_700_001_000_000);
  const clock: Json = { currentTimeMillisUnsafe: nowFn, unsafeCurrentTimeMillis: nowFn };
  const store = Store.open(join(dir, "stillfail.db"), null, clock);
  const clients: RecordingMcpClient[] = [];
  const notifications: { method: string; params: Record<string, unknown> }[] = [];
  const makeFakeHub = (): Json => ({
    config: () => ({
      dataDir: dir,
      profiles: [{ id: "p1", enabled: true, runtimes: ["claude"], models: [], named: [] }],
    }),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: Json[]) => fits[0]! },
    deliver: () => {},
    notifySessionChanged: async () => {},
    unarchiveSession: (key: string) => store.setArchived(key, false, "auto"),
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  });
  const fakeHub = makeFakeHub();
  let serverOrigin = "https://comma.example";
  const rt = new CmftConnectRuntime({
    store,
    hub: fakeHub,
    dataDir: dir,
    sendNotification: (_cid, method, params) => {
      notifications.push({ method, params });
      return opts?.sendNotificationOk ? opts.sendNotificationOk() : true;
    },
    ...(opts?.useRealHttp
      ? {}
      : {
          makeClient: (name, cfg) => {
            const c = new RecordingMcpClient(name, cfg.url, cfg.headers ?? {});
            clients.push(c);
            return c;
          },
        }),
  });
  rt.start();
  const threadKey = "cmft:router:proj-tt";
  const chatKey = cmftConnectSessionKey("comma-tt", threadKey);

  const dispatch = (frameId: string, srcId: string, token: string, url = `${serverOrigin}/api/cft/mcp`, type: "http" | "sse" = "http") =>
    rt.dispatch("comma-tt", serverOrigin, "ws-1", {
      id: frameId,
      thread_key: threadKey,
      text: `msg ${frameId}`,
      outbound_mode: "mcp_only",
      metadata: {
        source_message_id: srcId,
        project_id: "proj-tt",
        agent_id: "agent-tt",
        cft_session_id: "cft-tt",
        role: "router",
        sender_email: "alice@example.com",
      },
      session_mcp: {
        cft: { type, url, auth: "bearer", token },
      },
    });

  const startTurn = (turnId: string) => {
    store.startTurnFor(turnId, chatKey, "input", { profile: "p1", person: "alice@example.com", thread: null });
    store.setRunning(chatKey, true);
  };

  const endTurn = () => {
    store.setRunning(chatKey, false);
  };

  const callTool = async (origName: string, args: Record<string, unknown>) => {
    const bare = origName.startsWith("cft__") ? origName.slice(5) : origName;
    const t = rt.sessionToolsFor(chatKey).tools.find((x) => x.description === `[cft] orig:${bare}`);
    assert.ok(t?.content, `missing tool ${origName} (bare=${bare})`);
    return await t.content(chatKey, args);
  };

  return {
    dir,
    store,
    rt,
    clients,
    notifications,
    chatKey,
    setServerOrigin: (u: string) => { serverOrigin = u; },
    dispatch,
    startTurn,
    endTurn,
    callTool,
    cleanup: async () => {
      await rt.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("group 1: cross-channel concurrent A/B direct, double-underscore, cft_tool_call, non-generalized tools, and unnamed default", async () => {
  const h = setupHarness();
  try {
    await h.dispatch("frame-A", "src-A", "tok-A");
    h.startTurn("turn-1");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-A"]);

    await h.dispatch("frame-B", "src-B", "tok-B");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-B"]);

    const client = h.clients[0]!;
    // Direct dot tool: A -> tok-A, B -> tok-B.
    const rDotA = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.notEqual(rDotA.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-A", "src-B"]);

    const rDotB = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.notEqual(rDotB.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");

    // Direct double-underscore tool: A -> tok-A.
    const rUsA = await h.callTool("cft__im_api__internal__task__create", { source_message_id: "src-A" });
    assert.notEqual(rUsA.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

    // One-layer cft_tool_call wrapper (dot & double-underscore): A -> tok-A.
    const rWrapDotA = await h.callTool("cft__cft_tool_call", {
      name: "im_api.internal.task.create",
      arguments: { source_message_id: "src-A" },
    });
    assert.notEqual(rWrapDotA.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

    const rWrapUsA = await h.callTool("cft__cft_tool_call", {
      name: "im_api__internal__task__create",
      arguments: { source_message_id: "src-A" },
    });
    assert.notEqual(rWrapUsA.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

    // Non-generalized tools NEVER switch to A; they use last confirmed frame B.
    for (const tool of ["cft__im_api.internal.send_message", "cft__oauth.start", "cft__task_request.create", "cft__slack_reply"]) {
      const r = await h.callTool(tool, { source_message_id: "src-A" });
      assert.notEqual(r.isError, true);
      assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B", `${tool} must not generalize`);
    }
    const rWrapSend = await h.callTool("cft__cft_tool_call", {
      name: "im_api.internal.send_message",
      arguments: { source_message_id: "src-A" },
    });
    assert.notEqual(rWrapSend.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");

    // Unnamed task.create uses last confirmed frame B.
    const rUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.notEqual(rUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");
  } finally {
    await h.cleanup();
  }
});

test("group 2: race barrier between markDelivered and steer=false + wakePendingOnReplay never overwrites A or grants B authority", async () => {
  const h = setupHarness();
  try {
    await h.dispatch("frame-A", "src-A", "tok-A");
    h.startTurn("turn-1");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-A"]);

    // Frame B arrives mid-turn while Turn 1 is active (syncSessionServers must NOT clobber client.headers!).
    await h.dispatch("frame-B", "src-B", "tok-B");
    const client = h.clients[0]!;
    assert.equal(client.headers.Authorization, "Bearer tok-A", "syncSessionServers must not overwrite active turn headers before confirm");

    // Find delivery B and simulate the exact Node `pump_steer_k` race window:
    // markDelivered commits BEFORE `agent.steer` resolves `false`, holding at an explicit Promise barrier.
    const rowB = h.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='frame-B'")
      .get(h.chatKey) as { thread: number; n: number };
    assert.ok(rowB, "delivery B exists");
    h.store.markDelivered(h.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);

    const steerStarted = makeLatch();
    const releaseSteer = makeLatch();
    const steerTask = (async () => {
      steerStarted.resolve();
      await releaseSteer.promise;
      // Steer returns false -> rejectTurnFrames + markUndelivered rollback.
      h.rt.rejectTurnFrames(h.chatKey, "turn-1", ["frame-B"]);
      h.store.markUndelivered(h.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);
    })();

    await steerStarted.promise;

    // While HELD at the barrier (B already has delivered_at in SQLite, steer not yet resolved):
    // 1. Concurrent unnamed call STILL uses A's header and _meta is strictly ["src-A"].
    const rMidUnnamed = await h.callTool("cft__im_api.internal.send_message", { text: "hello" });
    assert.notEqual(rMidUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-A"]);

    // 2. Explicit task.create(source_message_id: B) fails closed with ZERO upstream call.
    const beforeCalls = client.calls.length;
    const rMidB = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.equal(rMidB.isError, true);
    assert.equal(client.calls.length, beforeCalls, "unconfirmed B must not reach upstream");

    // Release barrier -> steer returns false -> rollback + duplicate replay dispatch (`wakePendingOnReplay`).
    releaseSteer.resolve();
    await steerTask;
    await h.dispatch("frame-B", "src-B", "tok-B");

    // After steer=false + replay: unnamed call STILL uses A, _meta stays ["src-A"], explicit B STILL fails closed.
    const rAfterUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.notEqual(rAfterUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-A"]);

    const beforeCalls2 = client.calls.length;
    const rAfterB = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.equal(rAfterB.isError, true);
    assert.equal(client.calls.length, beforeCalls2, "rejected B must never gain authority after replay");
  } finally {
    await h.cleanup();
  }
});

test("group 3: frozen same-ms clock across turn end, dropped idle, handover adoption, late old ACK, and empty Turn 2", async () => {
  const frozenMs = 1_700_001_000_000;
  let allowIdle = false;
  const h = setupHarness({
    frozenNow: () => frozenMs,
    sendNotificationOk: () => allowIdle,
  });
  try {
    await h.dispatch("frame-A", "src-A", "tok-A");
    h.startTurn("turn-1");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-A"]);

    const client = h.clients[0]!;
    const ok1 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.notEqual(ok1.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

    // End Turn 1 at the EXACT SAME frozenMs while `idle` send FAILS (`sendNotificationOk() === false`).
    h.endTurn();
    assert.ok(h.notifications.some((n) => n.method === "cmft.draft" && n.params.status === "idle"), "idle attempted");
    const callsAfterEnd = client.calls.length;
    const failEnded = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.equal(failEnded.isError, true, "ended turn must fail closed even when idle send failed");
    assert.equal(client.calls.length, callsAfterEnd);

    // Start empty Turn 2 at the EXACT SAME frozenMs (no new CMFT frames).
    allowIdle = true;
    h.startTurn("turn-2");
    // Late old ACK referencing turn-1 must be ignored during turn-2.
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-A"]);
    const failEmpty2 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.equal(failEmpty2.isError, true, "empty Turn 2 must fail closed and ignore late old ACK");
    assert.equal(client.calls.length, callsAfterEnd);
    // Unnamed call in empty Turn 2 sees empty _meta.source_message_ids (never falls back to SQLite).
    const rEmptyMeta = await h.callTool("cft__im_api.internal.send_message", { text: "ping" });
    assert.notEqual(rEmptyMeta.isError, true);
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, []);

    // Restart/handover adoption: fresh runtime calls start() with running=1 in SQLite -> adopted turn refuses per-frame A.
    const rt2 = new CmftConnectRuntime({
      store: h.store,
      hub: {
        config: () => ({
          dataDir: h.dir,
          profiles: [{ id: "p1", enabled: true, runtimes: ["claude"], models: [], named: [] }],
        }),
        workspaces: () => ["ws-1"],
        projectsOn: () => false,
        accounts: { pick: (fits: Json[]) => fits[0]! },
        deliver: () => {},
        notifySessionChanged: async () => {},
        unarchiveSession: (key: string) => h.store.setArchived(key, false, "auto"),
        live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
      } as Json,
      dataDir: h.dir,
      sendNotification: () => true,
      makeClient: (name, cfg) => new RecordingMcpClient(name, cfg.url, cfg.headers ?? {}),
    });
    rt2.start();
    await rt2.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-A" } }, headers: { Authorization: "Bearer tok-A" } },
    ]);
    const adoptedTool = rt2.sessionToolsFor(h.chatKey).tools.find((x) => x.description === "[cft] orig:im_api.internal.task.create")!;
    const failAdopted = await adoptedTool.content!(h.chatKey, { source_message_id: "src-A" });
    assert.equal(failAdopted.isError, true, "adopted turn after handover must fail closed for per-frame source_message_id");
    await rt2.close();
  } finally {
    await h.cleanup();
  }
});

test("group 4: 50/51 boundary, unknown/ambiguous IDs, URL change, sse exclusion, concurrent 404 retries, and SSE HTTP response", async () => {
  const h = setupHarness();
  try {
    await h.dispatch("f-1", "src-1", "tok-1");
    h.startTurn("turn-1");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["f-1"]);
    for (let i = 2; i <= 51; i++) {
      await h.dispatch(`f-${i}`, `src-${i}`, `tok-${i}`);
      h.rt.confirmTurnFrames(h.chatKey, "turn-1", [`f-${i}`]);
    }
    const client = h.clients[0]!;
    const r50 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-50" });
    assert.notEqual(r50.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-50");

    const beforeErrs = client.calls.length;
    const r51 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-51" });
    assert.equal(r51.isError, true, "51st ID outside Cue 50-id cap must fail closed");

    const rUnk = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-unknown" });
    assert.equal(rUnk.isError, true, "unknown ID must fail closed");

    // Ambiguous duplicate source_message_id in same active turn -> fail closed!
    await h.dispatch("f-dup", "src-10", "tok-dup");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["f-dup"]);
    const rDup = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-10" });
    assert.equal(rDup.isError, true, "ambiguous duplicate source_message_id must fail closed");
    assert.equal(client.calls.length, beforeErrs, "none of the fail-closed calls may reach upstream");

    // URL change -> old-URL frame fails closed.
    await h.dispatch("f-v2", "src-v2", "tok-v2", "https://comma.example/api/cft/mcp-v2", "http");
    const rOldUrl = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-50" });
    assert.equal(rOldUrl.isError, true, "old-URL frame must fail closed after URL change");

    // Transport type="sse" excluded from Route D override (passes through without per-frame override).
    await h.dispatch("f-sse", "src-sse", "tok-sse", "https://comma.example/api/cft/sse", "sse");
    const sseClient = h.clients.at(-1)!;
    const rSse = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-50" });
    assert.notEqual(rSse.isError, true);
    assert.equal(sseClient.calls.at(-1)!.auth, "Bearer tok-sse");
  } finally {
    await h.cleanup();
  }

  // Real RemoteMcpClient + loopback HTTP server: concurrent 404 session reinit retries + HTTP text/event-stream response.
  let initCount = 0;
  const seenCalls: { who: string; sid: string; auth: string }[] = [];
  const arrivedA = makeLatch();
  const arrivedB = makeLatch();
  const release404 = makeLatch();

  const server: Server = createServer(async (req, res) => {
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const auth = String(req.headers.authorization ?? "");
    const sid = String(req.headers["mcp-session-id"] ?? "");

    if (msg.method === "initialize") {
      initCount += 1;
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `sid-${initCount}` });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } }));
      return;
    }
    if (msg.method === "tools/call") {
      const who = String(msg.params?.arguments?.who ?? "");
      seenCalls.push({ who, sid, auth });
      if (sid === "sid-1") {
        if (who === "A") arrivedA.resolve();
        if (who === "B") arrivedB.resolve();
        await release404.promise;
        res.writeHead(404).end("expired");
        return;
      }
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: `${who}:${auth}:${sid}` }] },
      });
      if (who === "B") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(payload);
      }
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const remote = new RemoteMcpClient("cft", { type: "http", url: mcpUrl, headers: { Authorization: "Bearer tok-shared" } });
  try {
    await remote.connect();
    const pA = remote.callTool("im_api.internal.task.create", { who: "A" }, undefined, undefined, { Authorization: "Bearer tok-A" });
    const pB = remote.callTool("im_api.internal.task.create", { who: "B" }, undefined, undefined, { Authorization: "Bearer tok-B" });

    // Hold BOTH calls at the 404 barrier, mutate shared headers to tok-C, then release both.
    await Promise.all([arrivedA.promise, arrivedB.promise]);
    remote.updateHeaders({ Authorization: "Bearer tok-C" });
    release404.resolve();

    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal((resA.content[0] as { text: string }).text, "A:Bearer tok-A:sid-2");
    assert.equal((resB.content[0] as { text: string }).text, "B:Bearer tok-B:sid-2");
    assert.equal(initCount, 2, "singleflight 404 reinit ran exactly once");
    assert.equal(seenCalls.length, 4);
    for (const c of seenCalls) {
      if (c.who === "A") assert.equal(c.auth, "Bearer tok-A");
      if (c.who === "B") assert.equal(c.auth, "Bearer tok-B");
    }

    // Confirm shared headers remained tok-C (unmutated by A or B overrides).
    const resShared = await remote.callTool("im_api.internal.send_message", { who: "S" });
    assert.equal((resShared.content[0] as { text: string }).text, "S:Bearer tok-C:sid-2");
  } finally {
    await remote.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
