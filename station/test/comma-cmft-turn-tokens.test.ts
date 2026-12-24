// Deterministic tests for Tightened Route D (`/v1/connect` live-turn per-frame `CmftMcpToken` selection):
// 1. Cross-channel concurrent A/B: direct dot & double-underscore + 1-layer `cft_tool_call`, non-generalized tools, unnamed default.
// 2. Race barrier & Turn 2 handoff: latch between `store.markDelivered` and `steer=false` + replay preserves staged B for Turn 2.
// 3. Cross-turn freeze & boundaries: same-ms frozen clock across turn end, dropped `idle`, handover adoption, late/empty ACK,
//    and empty Turn 2 unnamed `task.create` fail-closed (0 upstream calls).
// 4. Concurrency & transport isolation: barrier-synchronized concurrent 404 session reinit retries, HTTP `text/event-stream` response,
//    50/51 `_meta` truncation boundary, unknown/ambiguous `source_message_id`, connection URL change, and `type: "sse"` exclusion.
// 5. Real file-DB & MbActor lifecycle: auto-nudge `running=true` turn rotation, direct SQLite `actor_store.pion` rollback
//    reconciliation, and real `MbActor` overlapping `pendingAndFormat` + `steer=false` -> Turn 2 delivery.
// 6. Capacity & scope isolation: 513-frame overflow keeping #1/#2 ambiguity & stable first 50, `staged` >128 overflow fail-closed,
//    and full Worker / `swarm_task_request` exclusion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CmftConnectRuntime, cmftConnectSessionKey, mergeSessionMetaJson } from "../src/comma/cmft.ts";
import { ActorsProgram } from "../src/sessions/mb-actor.ts";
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
  const clientsByKey = new Map<string, RecordingMcpClient[]>();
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
  let lastDispatchKey = "";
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
            const arr = clientsByKey.get(lastDispatchKey) ?? [];
            arr.push(c);
            clientsByKey.set(lastDispatchKey, arr);
            return c;
          },
        }),
  });
  rt.start();
  const threadKey = "cmft:router:proj-tt";
  const chatKey = cmftConnectSessionKey("comma-tt", threadKey);

  const dispatchCustom = (
    customThreadKey: string,
    frameId: string,
    srcId: string,
    token: string,
    extraMeta: Record<string, unknown> = {},
    url = `${serverOrigin}/api/cft/mcp`,
    type: "http" | "sse" = "http",
  ) => {
    lastDispatchKey = cmftConnectSessionKey("comma-tt", customThreadKey);
    return rt.dispatch("comma-tt", serverOrigin, "ws-1", {
      id: frameId,
      thread_key: customThreadKey,
      text: `msg ${frameId}`,
      outbound_mode: "mcp_only",
      metadata: {
        source_message_id: srcId,
        project_id: "proj-tt",
        agent_id: "agent-tt",
        cft_session_id: "cft-tt",
        role: "router",
        sender_email: "alice@example.com",
        ...extraMeta,
      },
      session_mcp: {
        cft: { type, url, auth: "bearer", token },
      },
    });
  };

  const dispatch = (frameId: string, srcId: string, token: string, url = `${serverOrigin}/api/cft/mcp`, type: "http" | "sse" = "http") =>
    dispatchCustom(threadKey, frameId, srcId, token, {}, url, type);

  let currentTurnId: string | null = null;
  const startTurnFor = (key: string, turnId: string) => {
    store.startTurnFor(turnId, key, "input", { profile: "p1", person: "alice@example.com", thread: null });
    store.setRunning(key, true);
  };
  const startTurn = (turnId: string) => {
    currentTurnId = turnId;
    startTurnFor(chatKey, turnId);
  };

  const endTurn = () => {
    if (currentTurnId !== null) {
      store.endTurn(currentTurnId, "completed", null, "all_done", null);
      currentTurnId = null;
    }
    store.setRunning(chatKey, false);
  };

  const callToolOn = async (key: string, origName: string, args: Record<string, unknown>) => {
    const bare = origName.startsWith("cft__") ? origName.slice(5) : origName;
    const t = rt.sessionToolsFor(key).tools.find((x) => x.description === `[cft] orig:${bare}`);
    assert.ok(t?.content, `missing tool ${origName} (bare=${bare})`);
    return await t.content(key, args);
  };

  const callTool = (origName: string, args: Record<string, unknown>) => callToolOn(chatKey, origName, args);

  const markDeliveredFrames = (key: string, frameIds: readonly string[]) => {
    const marks: { thread: number; n: number; apart: boolean }[] = [];
    for (const id of frameIds) {
      const r = store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts=?2")
        .get(key, id) as { thread: number; n: number } | undefined;
      if (r) marks.push({ thread: r.thread, n: r.n, apart: false });
    }
    if (marks.length > 0) store.markDelivered(key, marks);
  };

  const confirmFrames = (turnId: string, frameIds: readonly string[], key = chatKey) => {
    markDeliveredFrames(key, frameIds);
    rt.confirmTurnFrames(key, turnId, frameIds);
  };

  return {
    dir,
    store,
    rt,
    clients,
    clientsByKey,
    notifications,
    chatKey,
    setServerOrigin: (u: string) => { serverOrigin = u; },
    dispatch,
    dispatchCustom,
    markDeliveredFrames,
    confirmFrames,
    startTurn,
    startTurnFor,
    endTurn,
    callTool,
    callToolOn,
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
    h.confirmFrames("turn-1", ["frame-A"]);

    await h.dispatch("frame-B", "src-B", "tok-B");
    h.confirmFrames("turn-1", ["frame-B"]);

    const client = h.clients[0]!;
    const rDotA = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.notEqual(rDotA.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-A", "src-B"]);

    const rDotB = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.notEqual(rDotB.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");

    const rUsA = await h.callTool("cft__im_api__internal__task__create", { source_message_id: "src-A" });
    assert.notEqual(rUsA.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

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

    const rUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.notEqual(rUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");
  } finally {
    await h.cleanup();
  }
});

test("group 2: race barrier between markDelivered and steer=false preserves staged B for Turn 2 without leaking into Turn 1", async () => {
  const h = setupHarness();
  try {
    await h.dispatch("frame-A", "src-A", "tok-A");
    const rowA = h.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='frame-A'")
      .get(h.chatKey) as { thread: number; n: number };
    h.store.markDelivered(h.chatKey, [{ thread: rowA.thread, n: rowA.n, apart: false }]);
    h.startTurn("turn-1");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-A"]);

    // Frame B arrives mid-turn while Turn 1 is active (syncSessionServers must NOT clobber client.headers!).
    await h.dispatch("frame-B", "src-B", "tok-B");
    const client = h.clients[0]!;
    assert.equal(client.headers.Authorization, "Bearer tok-A", "syncSessionServers must not overwrite active turn headers before confirm");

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
      // Steer returns false -> markUndelivered rollback (frame-B stays in stagedFrames for Turn 2!).
      h.store.markUndelivered(h.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);
    })();

    await steerStarted.promise;

    // While HELD at the barrier (B has delivered_at in SQLite, steer not yet resolved):
    const rMidUnnamed = await h.callTool("cft__im_api.internal.send_message", { text: "hello" });
    assert.notEqual(rMidUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-A"]);

    const beforeCalls = client.calls.length;
    const rMidB = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.equal(rMidB.isError, true);
    assert.equal(client.calls.length, beforeCalls, "unconfirmed B must not reach upstream");

    // Release barrier -> steer returns false -> rollback + duplicate replay dispatch (`wakePendingOnReplay`).
    releaseSteer.resolve();
    await steerTask;
    await h.dispatch("frame-B", "src-B", "tok-B");

    // Turn 1 STILL uses A, _meta stays ["src-A"], explicit B STILL fails closed.
    const rAfterUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.notEqual(rAfterUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-A"]);

    const beforeCalls2 = client.calls.length;
    const rAfterB = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.equal(rAfterB.isError, true);
    assert.equal(client.calls.length, beforeCalls2, "rejected B must never gain authority in Turn 1");

    // End Turn 1 -> start Turn 2 -> markDelivered + confirm frame-B -> Turn 2 succeeds with tok-B!
    h.endTurn();
    h.store.markDelivered(h.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);
    h.startTurn("turn-2");
    h.rt.confirmTurnFrames(h.chatKey, "turn-2", ["frame-B"]);

    const rTurn2B = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.notEqual(rTurn2B.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-B"]);

    const rTurn2Unnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.notEqual(rTurn2Unnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");

    const beforeOldA = client.calls.length;
    const rTurn2OldA = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.equal(rTurn2OldA.isError, true);
    assert.equal(client.calls.length, beforeOldA, "Turn 2 must refuse old Turn 1 A");
  } finally {
    await h.cleanup();
  }
});

test("group 3: frozen same-ms clock across turn end, dropped idle, handover adoption, late/empty ACK, and empty Turn 2 unnamed fail-closed", async () => {
  const frozenMs = 1_700_001_000_000;
  let allowIdle = false;
  const h = setupHarness({
    frozenNow: () => frozenMs,
    sendNotificationOk: () => allowIdle,
  });
  try {
    await h.dispatch("frame-A", "src-A", "tok-A");
    h.startTurn("turn-1");
    h.confirmFrames("turn-1", ["frame-A"]);

    const client = h.clients[0]!;
    const ok1 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.notEqual(ok1.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

    // End Turn 1 at the EXACT SAME frozenMs while `idle` send FAILS.
    h.endTurn();
    assert.ok(h.notifications.some((n) => n.method === "cmft.draft" && n.params.status === "idle"), "idle attempted");
    const callsAfterEnd = client.calls.length;
    const failEnded = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.equal(failEnded.isError, true, "ended turn must fail closed even when idle send failed");
    const failEndedUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.equal(failEndedUnnamed.isError, true, "ended turn must refuse unnamed task.create");
    assert.equal(client.calls.length, callsAfterEnd);

    // Start empty Turn 2 at the EXACT SAME frozenMs (no new CMFT frames).
    allowIdle = true;
    h.startTurn("turn-2");
    // Late old ACK referencing turn-1 AND empty turnId ACK must BOTH be ignored during turn-2.
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-A"]);
    h.rt.confirmTurnFrames(h.chatKey, "", ["frame-A"]);
    const failEmpty2 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.equal(failEmpty2.isError, true, "empty Turn 2 must fail closed and ignore late old ACK");

    // Empty Turn 2 unnamed task.create (direct & wrapped) MUST fail closed with ZERO upstream requests!
    const failEmpty2Unnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.equal(failEmpty2Unnamed.isError, true, "empty Turn 2 unnamed task.create must fail closed");
    const failEmpty2WrapUnnamed = await h.callTool("cft__cft_tool_call", {
      name: "im_api.internal.task.create",
      arguments: {},
    });
    assert.equal(failEmpty2WrapUnnamed.isError, true, "empty Turn 2 wrapped unnamed task.create must fail closed");
    assert.equal(client.calls.length, callsAfterEnd, "none of the empty Turn 2 task.create refusals may reach upstream");

    // Non-task.create call in empty Turn 2 sees empty _meta.source_message_ids and frozen connection headers.
    const rEmptyMeta = await h.callTool("cft__im_api.internal.send_message", { text: "ping" });
    assert.notEqual(rEmptyMeta.isError, true);
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, []);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

    // Restart/handover adoption: fresh runtime calls start() with running=1 in SQLite -> adopted turn refuses explicit & unnamed task.create.
    const adoptedClients: RecordingMcpClient[] = [];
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
      makeClient: (name, cfg) => {
        const c = new RecordingMcpClient(name, cfg.url, cfg.headers ?? {});
        adoptedClients.push(c);
        return c;
      },
    });
    rt2.start();
    await rt2.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-A" } }, headers: { Authorization: "Bearer tok-A" } },
    ]);
    const adoptedTool = rt2.sessionToolsFor(h.chatKey).tools.find((x) => x.description === "[cft] orig:im_api.internal.task.create")!;
    const failAdopted = await adoptedTool.content!(h.chatKey, { source_message_id: "src-A" });
    assert.equal(failAdopted.isError, true, "adopted turn after handover must fail closed for explicit task.create");
    const failAdoptedUnnamed = await adoptedTool.content!(h.chatKey, {});
    assert.equal(failAdoptedUnnamed.isError, true, "adopted turn after handover must fail closed for unnamed task.create");
    assert.equal(adoptedClients[0]!.calls.length, 0, "adopted fail-closed calls must not hit upstream");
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
    h.confirmFrames("turn-1", ["f-1"]);
    for (let i = 2; i <= 51; i++) {
      await h.dispatch(`f-${i}`, `src-${i}`, `tok-${i}`);
      h.confirmFrames("turn-1", [`f-${i}`]);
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

    await h.dispatch("f-dup", "src-10", "tok-dup");
    h.confirmFrames("turn-1", ["f-dup"]);
    const rDup = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-10" });
    assert.equal(rDup.isError, true, "ambiguous duplicate source_message_id must fail closed");
    assert.equal(client.calls.length, beforeErrs, "none of the fail-closed calls may reach upstream");

    // URL change -> old-URL frame & unnamed task.create (still bound to old URL) fail closed.
    await h.dispatch("f-v2", "src-v2", "tok-v2", "https://comma.example/api/cft/mcp-v2", "http");
    const rOldUrl = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-50" });
    assert.equal(rOldUrl.isError, true, "old-URL frame must fail closed after URL change");
    const rUnnamedOldUrl = await h.callTool("cft__im_api.internal.task.create", {});
    assert.equal(rUnnamedOldUrl.isError, true, "unnamed task.create must fail closed on URL mismatch");

    // Transport type="sse" excluded from Route D override.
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

    const resShared = await remote.callTool("im_api.internal.send_message", { who: "S" });
    assert.equal((resShared.content[0] as { text: string }).text, "S:Bearer tok-C:sid-2");
  } finally {
    await remote.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("group 5: auto-nudge running=true rotation, direct SQLite rollback reconciliation, and real MbActor prompt/steer binding", async () => {
  // 5a. Auto-nudge continuous turn rotation while `sessions.running` stays true.
  const h = setupHarness();
  try {
    await h.dispatch("frame-A", "src-A", "tok-A");
    const rowA = h.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='frame-A'")
      .get(h.chatKey) as { thread: number; n: number };
    h.store.markDelivered(h.chatKey, [{ thread: rowA.thread, n: rowA.n, apart: false }]);
    h.startTurn("turn-1");
    h.rt.confirmTurnFrames(h.chatKey, "turn-1", ["frame-A"]);

    const client = h.clients[0]!;
    const ok1 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.notEqual(ok1.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-A");

    // Rotate Turn 1 -> Turn 2 WITHOUT toggling `sessions.running` to false (auto-nudge pattern).
    h.store.endTurn("turn-1", "completed", null, "all_done", null);
    h.store.startTurnFor("turn-2", h.chatKey, "nudge", { profile: "p1", person: "alice@example.com", thread: null });
    h.store.notify(h.chatKey);

    const callsAtRotate = client.calls.length;
    const failOldA = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-A" });
    assert.equal(failOldA.isError, true, "auto-nudge Turn 2 must refuse old Turn 1 A");
    const failUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.equal(failUnnamed.isError, true, "empty auto-nudge Turn 2 must refuse unnamed task.create");
    assert.equal(client.calls.length, callsAtRotate, "zero upstream calls on fail-closed auto-nudge Turn 2");

    // New frame B arrives and confirms on Turn 2 -> succeeds with tok-B!
    await h.dispatch("frame-B", "src-B", "tok-B");
    const rowB = h.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='frame-B'")
      .get(h.chatKey) as { thread: number; n: number };
    h.store.markDelivered(h.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);
    h.rt.confirmTurnFrames(h.chatKey, "turn-2", ["frame-B"]);
    const ok2 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-B" });
    assert.notEqual(ok2.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-B"]);

    // 5b. Direct SQLite rollback simulating `actor_store.pion:913-945` `requeue_unread_steered_k`.
    await h.dispatch("frame-C", "src-C", "tok-C");
    const rowC = h.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='frame-C'")
      .get(h.chatKey) as { thread: number; n: number };
    h.store.markDelivered(h.chatKey, [{ thread: rowC.thread, n: rowC.n, apart: false }]);
    h.rt.confirmTurnFrames(h.chatKey, "turn-2", ["frame-C"]);
    const okC = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-C" });
    assert.notEqual(okC.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-C");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-B", "src-C"]);

    // Bypass TS `store.markUndelivered` and directly UPDATE SQLite + emit session notification (exact file-DB Pion path).
    h.store.db
      .prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3")
      .run(rowC.thread, rowC.n, h.chatKey);
    h.store.notify(h.chatKey);

    const callsAfterRollback = client.calls.length;
    const failC = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-C" });
    assert.equal(failC.isError, true, "direct SQLite rollback must immediately revoke C in Turn 2");
    assert.equal(client.calls.length, callsAfterRollback, "revoked C must not hit upstream");

    const rAfterRollbackUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.notEqual(rAfterRollbackUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-B", "unnamed reverts to tok-B after C rollback");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-B"], "_meta reverts to [src-B] after C rollback");

    // End Turn 2 -> start Turn 3 -> re-deliver rolled-back C -> Turn 3 succeeds with tok-C!
    h.store.endTurn("turn-2", "completed", null, "all_done", null);
    h.store.setRunning(h.chatKey, false);
    h.store.markDelivered(h.chatKey, [{ thread: rowC.thread, n: rowC.n, apart: false }]);
    h.startTurn("turn-3");
    h.rt.confirmTurnFrames(h.chatKey, "turn-3", ["frame-C"]);
    const ok3C = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-C" });
    assert.notEqual(ok3C.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-C");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-C"]);
  } finally {
    await h.cleanup();
  }

  // 5c. Real file-DB `Store` + real `MbActor` (`ActorsProgram.openForTest`): overlapping `pendingAndFormat` + `steer=false` -> Turn 2.
  const h2 = setupHarness();
  let receive!: (frame: Json) => void;
  const posted: Json[] = [];
  const program = ActorsProgram.openForTest(
    {
      use(user: Json) { receive = user.said; },
      post(frame: Json) { posted.push(frame); return true; },
      hold() {},
      release() {},
      kill() {},
    } as Json,
    { currentTimeMillisUnsafe: () => 1_700_001_000_000 } as Json,
  );
  try {
    await h2.dispatch("mb-A", "src-mb-A", "tok-mb-A");
    const rowA = h2.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='mb-A'")
      .get(h2.chatKey) as { thread: number; n: number };

    let steerResult = false;
    const session = {
      prompt: async (_text: string) => null,
      steer: async (_text: string) => steerResult,
      dispose: async () => {},
      snapshot: () => null,
      detach: () => {},
      busy: () => false,
    };
    const actor = program.actor(h2.chatKey, "claude", {
      store: h2.store,
      chat: () => undefined,
      deliveryCardState: async () => null,
      pendingDeliveries: async (k: string) => h2.store.pendingMessages(k),
      onTurnFrames: (k: string, t: string, fs: readonly string[]) => h2.rt.confirmTurnFrames(k, t, fs),
    } as Json);
    const ready = actor.adopt({ runtime: "claude" } as Json, session as Json, "");
    const adoption = posted.at(-1);
    receive({ returned: adoption.call, value: null });
    await ready;
    const handle = adoption.args[1].handle as number;

    const askRpc = async (rpc: number, fn: string, args: Json[]) => {
      receive({ rpc, actor: h2.chatKey, fn, args });
      for (let tick = 0; tick < 200; tick++) {
        const ans = posted.find((x) => x.answer === rpc);
        if (ans) return ans;
        await new Promise((r) => setImmediate(r));
      }
      throw new Error(`RPC ${rpc} (${fn}) did not answer within 200 ticks`);
    };

    // Format batch A (`mb-A`), then before prompt finishes, mark A delivered and dispatch & format overlapping batch B (`mb-B`).
    h2.startTurn("mb-turn-1");
    receive({ mirror: h2.chatKey, state: { queued: 0, seen: 0, turn: "mb-turn-1", stale: false, warm: true, deferredEnd: false, codexUpdate: false, agent: handle, idleSince: 0, notices: 0, waiting: false, refill: false, toolsRetry: false, startFailed: false, unread: [], identity: null, runtime: "claude", closed: false } });
    const fmtA = await askRpc(1, "node.pendingAndFormat", [false]);
    h2.store.markDelivered(h2.chatKey, [{ thread: rowA.thread, n: rowA.n, apart: false }]);

    await h2.dispatch("mb-B", "src-mb-B", "tok-mb-B");
    const rowB = h2.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='mb-B'")
      .get(h2.chatKey) as { thread: number; n: number };
    const fmtB = await askRpc(2, "node.pendingAndFormat", [false]);
    assert.ok(fmtA.value.text && fmtB.value.text && fmtA.value.text !== fmtB.value.text, "distinct formatted batches");

    // Prompt sends batch A (wrapped in system header) -> must confirm ONLY mb-A (overlapping fmtB must NOT clobber!).
    await askRpc(3, "agent.prompt", [handle, `System header\n\n${fmtA.value.text}`]);
    const client = h2.clients[0]!;
    const rA = await h2.callTool("cft__im_api.internal.task.create", { source_message_id: "src-mb-A" });
    assert.notEqual(rA.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-mb-A");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-mb-A"]);

    // Steer sends batch B -> returns false -> must NOT confirm mb-B in Turn 1, and must keep mb-B staged for Turn 2!
    steerResult = false;
    h2.store.markDelivered(h2.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);
    const stRes = await askRpc(4, "agent.steer", [handle, `[2026-12-23] ${fmtB.value.text}`]);
    assert.equal(stRes.value, false);
    h2.store.markUndelivered(h2.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);

    const failB1 = await h2.callTool("cft__im_api.internal.task.create", { source_message_id: "src-mb-B" });
    assert.equal(failB1.isError, true, "rejected steer B fails closed in Turn 1");

    // End Turn 1 -> start Turn 2 -> format & prompt B -> Turn 2 succeeds with tok-mb-B!
    h2.endTurn();
    h2.startTurn("mb-turn-2");
    receive({ mirror: h2.chatKey, state: { queued: 0, seen: 0, turn: "mb-turn-2", stale: false, warm: true, deferredEnd: false, codexUpdate: false, agent: handle, idleSince: 0, notices: 0, waiting: false, refill: false, toolsRetry: false, startFailed: false, unread: [], identity: null, runtime: "claude", closed: false } });
    const fmtB2 = await askRpc(5, "node.pendingAndFormat", [false]);
    h2.store.markDelivered(h2.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);
    await askRpc(6, "agent.prompt", [handle, `System header\n\n${fmtB2.value.text}`]);

    const rB2 = await h2.callTool("cft__im_api.internal.task.create", { source_message_id: "src-mb-B" });
    assert.notEqual(rB2.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-mb-B");
    assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-mb-B"]);
  } finally {
    await program.close();
    await h2.cleanup();
  }
});

test("group 6: 513-frame overflow stability, staged>128 overflow fail-closed, and Worker + swarm_task_request exclusion", async () => {
  const h = setupHarness();
  try {
    // 6a. 513 confirmed frames where #1 & #2 share `src-1` and #3..#513 are unique.
    await h.dispatch("f513-1", "src-1", "tok-1");
    h.startTurn("turn-513");
    h.confirmFrames("turn-513", ["f513-1"]);
    for (let i = 2; i <= 513; i++) {
      const sid = i === 2 ? "src-1" : `src-${i}`;
      await h.dispatch(`f513-${i}`, sid, `tok-${i}`);
      h.confirmFrames("turn-513", [`f513-${i}`]);
    }
    const client = h.clients[0]!;
    const beforeAmb = client.calls.length;
    const rAmb = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-1" });
    assert.equal(rAmb.isError, true, "#1/#2 duplicate stays permanently ambiguous after 513 frames");
    const r52 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-52" });
    assert.equal(r52.isError, true, "51st unique ID (src-52) fails closed");
    assert.equal(client.calls.length, beforeAmb, "zero upstream calls for fail-closed 513 overflow checks");

    const r51 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-51" });
    assert.notEqual(r51.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-51");
    assert.equal((client.calls.at(-1)!.meta?.source_message_ids as string[]).length, 50);

    const rUnnamed = await h.callTool("cft__im_api.internal.task.create", {});
    assert.notEqual(rUnnamed.isError, true);
    assert.equal(client.calls.at(-1)!.auth, "Bearer tok-513");

    // 6b. `staged` > 128 overflow latches `overflowed`, fails closed on BOTH explicit & unnamed task.create,
    // and latches `_meta.source_message_ids_truncated === true`.
    const ovThread = "cmft:router:proj-ov";
    const ovKey = cmftConnectSessionKey("comma-tt", ovThread);
    for (let i = 1; i <= 129; i++) {
      await h.dispatchCustom(ovThread, `fov-${i}`, `ov-${i}`, `tok-ov-${i}`);
    }
    h.startTurnFor(ovKey, "turn-ov");
    h.confirmFrames("turn-ov", ["fov-129"], ovKey);
    const ovClient = h.clientsByKey.get(ovKey)![0]!;
    const beforeOv = ovClient.calls.length;
    const rOv = await h.callToolOn(ovKey, "cft__im_api.internal.task.create", { source_message_id: "ov-129" });
    assert.equal(rOv.isError, true, "staged > 128 overflow must fail closed on explicit source_message_id");
    const rOvUnnamed = await h.callToolOn(ovKey, "cft__im_api.internal.task.create", {});
    assert.equal(rOvUnnamed.isError, true, "staged > 128 overflow must also fail closed on unnamed task.create");
    assert.equal(ovClient.calls.length, beforeOv, "zero upstream calls for overflowed explicit/unnamed task.create");
    await h.callToolOn(ovKey, "cft__im_api.internal.send_message", {});
    assert.equal(ovClient.calls.at(-1)!.meta?.source_message_ids_truncated, true, "staged > 128 overflow latches _meta.source_message_ids_truncated");

    // 6c. Worker & swarm_task_request completely bypass Route D.
    const cases: { threadKey: string; meta: Record<string, unknown> }[] = [
      { threadKey: "cmft:worker:proj-w:agent-w", meta: { role: "worker" } },
      { threadKey: "cmft:router:proj-rw", meta: { role: "worker" } },
      { threadKey: "cmft:swarm_request:proj-sr", meta: { role: "router" } },
      { threadKey: "cmft:router:proj-rsr", meta: { role: "router", event_kind: "swarm_task_request" } },
    ];
    for (let idx = 0; idx < cases.length; idx++) {
      const c = cases[idx]!;
      const k = cmftConnectSessionKey("comma-tt", c.threadKey);
      await h.dispatchCustom(c.threadKey, `non-1-${idx}`, `src-non-1-${idx}`, "tok-1", c.meta);
      h.startTurnFor(k, `turn-non-${idx}`);
      const row1 = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts=?2")
        .get(k, `non-1-${idx}`) as { thread: number; n: number };
      h.store.markDelivered(k, [{ thread: row1.thread, n: row1.n, apart: false }]);

      // Second frame arrives during active turn -> headers update in-place immediately (no Route D hold!).
      await h.dispatchCustom(c.threadKey, `non-2-${idx}`, `src-non-2-${idx}`, "tok-2", c.meta);
      const cli = h.clientsByKey.get(k)![0]!;
      assert.equal(cli.headers.Authorization, "Bearer tok-2", `non-ordinary updates headers in-place: ${c.threadKey}`);

      // Calls pass through unmodified with pre-PR SQLite _meta paging (even without confirmTurnFrames).
      const rPass = await h.callToolOn(k, "cft__im_api.internal.task.create", { source_message_id: "src-anything" });
      assert.notEqual(rPass.isError, true, `non-ordinary bypasses Route D: ${c.threadKey}`);
      assert.equal(cli.calls.at(-1)!.auth, "Bearer tok-2");
      assert.deepEqual(cli.calls.at(-1)!.meta?.source_message_ids, [`src-non-1-${idx}`]);
    }
  } finally {
    await h.cleanup();
  }
});

test("group 7: R3 reverse-order rollback, >512 truncated rollback fail-closed, source_message_ids_truncated, pre-PR _meta, close/reopen, and MbActor scoping", async () => {
  // 7a. P1-1: Reverse order (`endTurn` + `setRunning(false)` BEFORE `markUndelivered` flips B back to NULL).
  {
    const h = setupHarness();
    try {
      await h.dispatch("rev-A", "src-rev-A", "tok-rev-A");
      await h.dispatch("rev-B", "src-rev-B", "tok-rev-B");
      const rowA = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='rev-A'")
        .get(h.chatKey) as { thread: number; n: number };
      const rowB = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='rev-B'")
        .get(h.chatKey) as { thread: number; n: number };
      h.store.markDelivered(h.chatKey, [
        { thread: rowA.thread, n: rowA.n, apart: false },
        { thread: rowB.thread, n: rowB.n, apart: false },
      ]);
      h.startTurn("rev-turn-1");
      h.rt.confirmTurnFrames(h.chatKey, "rev-turn-1", ["rev-A", "rev-B"]);

      // Turn 1 ends FIRST while B is still delivered_at IS NOT NULL (matches `actor_run_turn.pion` ordering).
      h.endTurn();
      const client = h.clients[0]!;
      const callsMid = client.calls.length;
      assert.equal((await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-rev-A" })).isError, true, "mid-state rejects A");
      assert.equal((await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-rev-B" })).isError, true, "mid-state rejects B");
      assert.equal((await h.callTool("cft__im_api.internal.task.create", {})).isError, true, "mid-state rejects unnamed");
      assert.equal(client.calls.length, callsMid, "mid-state sends zero upstream calls");

      // Milliseconds later `actor_store.pion:markUndelivered` flips B to NULL and notifies session_changed.
      h.store.db
        .prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3")
        .run(rowB.thread, rowB.n, h.chatKey);
      h.store.notify(h.chatKey);

      // Still ended -> B remains unauthorized until Turn 2 actually starts and confirms it.
      assert.equal((await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-rev-B" })).isError, true, "still unauthorized before Turn 2 starts");
      assert.equal(client.calls.length, callsMid);

      // Turn 2 starts and confirms restored B -> B succeeds with tok-rev-B, old A fails closed!
      h.store.markDelivered(h.chatKey, [{ thread: rowB.thread, n: rowB.n, apart: false }]);
      h.startTurn("rev-turn-2");
      h.rt.confirmTurnFrames(h.chatKey, "rev-turn-2", ["rev-B"]);
      const okB = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-rev-B" });
      assert.notEqual(okB.isError, true, "Turn 2 succeeds with restored B");
      assert.equal(client.calls.at(-1)!.auth, "Bearer tok-rev-B");
      assert.deepEqual(client.calls.at(-1)!.meta?.source_message_ids, ["src-rev-B"]);
      const failA2 = await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-rev-A" });
      assert.equal(failA2.isError, true, "Turn 2 rejects old A");
    } finally {
      await h.cleanup();
    }
  }

  // 7b. P1-2: >512 confirmedLog truncated rollback fail-closed (#512 rollback AND #513 unstaged rollback, with zero false-positive on normal #515).
  {
    const h = setupHarness();
    try {
      // Subcase 1: Confirm 513 frames then roll back #512 -> both explicit and unnamed fail closed (never send #511!).
      await h.dispatch("t513-1", "src-t513-1", "tok-t513-1");
      h.startTurn("t513-turn");
      h.confirmFrames("t513-turn", ["t513-1"]);
      for (let i = 2; i <= 513; i++) {
        await h.dispatch(`t513-${i}`, `src-t513-${i}`, `tok-t513-${i}`);
        h.confirmFrames("t513-turn", [`t513-${i}`]);
      }
      const row512 = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='t513-512'")
        .get(h.chatKey) as { thread: number; n: number };
      h.store.db
        .prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3")
        .run(row512.thread, row512.n, h.chatKey);
      h.store.notify(h.chatKey);

      const client = h.clients[0]!;
      const beforeFail = client.calls.length;
      assert.equal((await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-t513-1" })).isError, true, "truncated rollback #512 rejects explicit");
      assert.equal((await h.callTool("cft__im_api.internal.task.create", {})).isError, true, "truncated rollback #512 rejects unnamed (never sends #511)");
      assert.equal(client.calls.length, beforeFail, "zero upstream calls on truncated rollback #512");

      // R4 P1 continuation: re-deliver & confirm #512, then dispatch & confirm #514 in the SAME turn ->
      // BOTH explicit and unnamed task.create MUST remain fail-closed (0 upstream calls) AND send_message keeps truncated=true!
      h.store.markDelivered(h.chatKey, [{ thread: row512.thread, n: row512.n, apart: false }]);
      h.rt.confirmTurnFrames(h.chatKey, "t513-turn", ["t513-512"]);
      await h.dispatch("t513-514", "src-t513-514", "tok-t513-514");
      h.confirmFrames("t513-turn", ["t513-514"]);
      const beforeAfterReconfirm = client.calls.length;
      assert.equal((await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-t513-512" })).isError, true, "re-confirmed #512 stays fail-closed on explicit");
      assert.equal((await h.callTool("cft__im_api.internal.task.create", { source_message_id: "src-t513-514" })).isError, true, "subsequent #514 stays fail-closed on explicit");
      assert.equal((await h.callTool("cft__im_api.internal.task.create", {})).isError, true, "re-confirmed #512/#514 stays fail-closed on unnamed task.create");
      assert.equal(client.calls.length, beforeAfterReconfirm, "zero upstream calls for fail-closed task.create after re-confirm");
      await h.callTool("cft__im_api.internal.send_message", {});
      assert.equal(client.calls.at(-1)!.meta?.source_message_ids_truncated, true, "truncated rollback turn keeps _meta.source_message_ids_truncated=true after re-confirm");

      // Subcase 2: Confirm 514 frames where #1..#512 use 49 unique IDs, #513 introduces 50th unique ID (`src-u50`), #514 repeats `src-u50`.
      const k2 = cmftConnectSessionKey("comma-tt", "cmft:router:proj-514");
      await h.dispatchCustom("cmft:router:proj-514", "t514-1", "src-u1", "tok-u1");
      h.startTurnFor(k2, "t514-turn");
      h.confirmFrames("t514-turn", ["t514-1"], k2);
      for (let i = 2; i <= 514; i++) {
        const sid = i <= 49 ? `src-u${i}` : i <= 512 ? "src-u49" : "src-u50";
        await h.dispatchCustom("cmft:router:proj-514", `t514-${i}`, sid, `tok-u-${i}`);
        h.confirmFrames("t514-turn", [`t514-${i}`], k2);
      }
      // Normal new frame #515 arrives into `stagedFrames` (pending in SQLite) -> MUST NOT false-trigger fail-closed!
      await h.dispatchCustom("cmft:router:proj-514", "t514-515", "src-u515", "tok-u-515");
      const c2 = h.clientsByKey.get(k2)![0]!;
      const okBeforeRb = await h.callToolOn(k2, "cft__im_api.internal.task.create", { source_message_id: "src-u1" });
      assert.notEqual(okBeforeRb.isError, true, "normal staged #515 must not false-trigger truncated fail-closed");
      assert.equal(c2.calls.at(-1)!.auth, "Bearer tok-u1");

      // Now roll back #513 (neither in confirmedLog[0..511] nor lastConfirmed #514) -> unstaged pending triggers fail-closed!
      const row513 = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='t514-513'")
        .get(k2) as { thread: number; n: number };
      h.store.db
        .prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3")
        .run(row513.thread, row513.n, k2);
      h.store.notify(k2);

      const callsAt513 = c2.calls.length;
      assert.equal((await h.callToolOn(k2, "cft__im_api.internal.task.create", { source_message_id: "src-u1" })).isError, true, "unstaged rollback #513 rejects explicit");
      assert.equal((await h.callToolOn(k2, "cft__im_api.internal.task.create", {})).isError, true, "unstaged rollback #513 rejects unnamed");
      assert.equal(c2.calls.length, callsAt513, "zero upstream calls after unstaged rollback #513");

      // Subcase 3 (R4 P1 reverse cross-turn): confirm 514 frames -> end Turn 1 -> roll back #512 & #513 ->
      // notify -> start Turn 2 & confirm [#512, #513] -> BOTH explicit & unnamed task.create fail closed (0 upstream)
      // AND send_message carries _meta.source_message_ids_truncated === true.
      const k3 = cmftConnectSessionKey("comma-tt", "cmft:router:proj-514-rev");
      await h.dispatchCustom("cmft:router:proj-514-rev", "r514-1", "src-r1", "tok-r1");
      h.startTurnFor(k3, "r514-turn-1");
      h.confirmFrames("r514-turn-1", ["r514-1"], k3);
      for (let i = 2; i <= 514; i++) {
        await h.dispatchCustom("cmft:router:proj-514-rev", `r514-${i}`, `src-r${i}`, `tok-r-${i}`);
        h.confirmFrames("r514-turn-1", [`r514-${i}`], k3);
      }
      // End Turn 1 first (matches actor_run_turn.pion reverse ordering).
      h.store.endTurn("r514-turn-1", "completed", null, "all_done", null);
      h.store.setRunning(k3, false);
      h.store.notify(k3);
      const r512 = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='r514-512'")
        .get(k3) as { thread: number; n: number };
      const r513 = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='r514-513'")
        .get(k3) as { thread: number; n: number };
      h.store.db
        .prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3")
        .run(r512.thread, r512.n, k3);
      h.store.db
        .prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3")
        .run(r513.thread, r513.n, k3);
      h.store.notify(k3);

      // Start Turn 2 and re-deliver + confirm [#512, #513].
      h.store.markDelivered(k3, [
        { thread: r512.thread, n: r512.n, apart: false },
        { thread: r513.thread, n: r513.n, apart: false },
      ]);
      h.startTurnFor(k3, "r514-turn-2");
      h.rt.confirmTurnFrames(k3, "r514-turn-2", ["r514-512", "r514-513"]);
      const c3 = h.clientsByKey.get(k3)![0]!;
      const callsBeforeR3 = c3.calls.length;
      assert.equal((await h.callToolOn(k3, "cft__im_api.internal.task.create", { source_message_id: "src-r512" })).isError, true, "reverse cross-turn overflow rejects explicit #512");
      assert.equal((await h.callToolOn(k3, "cft__im_api.internal.task.create", { source_message_id: "src-r513" })).isError, true, "reverse cross-turn overflow rejects explicit #513");
      assert.equal((await h.callToolOn(k3, "cft__im_api.internal.task.create", {})).isError, true, "reverse cross-turn overflow rejects unnamed task.create");
      assert.equal(c3.calls.length, callsBeforeR3, "zero upstream calls for reverse cross-turn overflowed Turn 2");
      await h.callToolOn(k3, "cft__im_api.internal.send_message", {});
      assert.equal(c3.calls.at(-1)!.meta?.source_message_ids_truncated, true, "reverse cross-turn overflowed Turn 2 latches _meta.source_message_ids_truncated=true");
    } finally {
      await h.cleanup();
    }
  }

  // 7c. P1-3: `source_message_ids_truncated` latch on >50 unique IDs even when #52 repeats `src-1`; omitted when <=50 unique.
  {
    const h = setupHarness();
    try {
      await h.dispatch("tr-1", "src-tr-1", "tok-tr-1");
      h.startTurn("tr-turn");
      h.confirmFrames("tr-turn", ["tr-1"]);
      for (let i = 2; i <= 50; i++) {
        await h.dispatch(`tr-${i}`, `src-tr-${i}`, `tok-tr-${i}`);
        h.confirmFrames("tr-turn", [`tr-${i}`]);
      }
      // 51st frame repeats src-tr-1 -> still <=50 unique -> MUST omit `source_message_ids_truncated`.
      await h.dispatch("tr-dup50", "src-tr-1", "tok-tr-dup50");
      h.confirmFrames("tr-turn", ["tr-dup50"]);
      const client = h.clients[0]!;
      await h.callTool("cft__im_api.internal.send_message", {});
      const meta50 = client.calls.at(-1)!.meta!;
      assert.equal((meta50.source_message_ids as string[]).length, 50);
      assert.equal(meta50.source_message_ids_truncated, undefined, "<=50 unique IDs must omit source_message_ids_truncated");

      // 51st unique ID (`src-tr-51`) followed by duplicate `src-tr-1` -> stays truncated!
      await h.dispatch("tr-51", "src-tr-51", "tok-tr-51");
      h.confirmFrames("tr-turn", ["tr-51"]);
      await h.dispatch("tr-52", "src-tr-1", "tok-tr-52");
      h.confirmFrames("tr-turn", ["tr-52"]);
      await h.callTool("cft__im_api.internal.send_message", {});
      const meta51 = client.calls.at(-1)!.meta!;
      assert.equal((meta51.source_message_ids as string[]).length, 50);
      assert.equal(meta51.source_message_ids_truncated, true, ">50 unique IDs must emit source_message_ids_truncated=true");
    } finally {
      await h.cleanup();
    }
  }

  // 7d. P1-4: Pre-PR `_meta` preservation (undefined on 0 deliveries, LIMIT 1 fallback on empty window/idle)
  // for Worker, `cft_req:`, adopted Router, legacy `type: "sse"`, and non-`cft` HTTP server.
  {
    let clockMs = 1_700_001_000_000;
    const h = setupHarness({ frozenNow: () => clockMs });
    try {
      const legacyCases: { threadKey: string; meta: Record<string, unknown>; type: "http" | "sse"; server: "cft" | "extra" }[] = [
        { threadKey: "cmft:worker:proj-lw:agent-lw", meta: { role: "worker" }, type: "http", server: "cft" },
        { threadKey: "cft_req:req-1", meta: { role: "router", event_kind: "swarm_task_request" }, type: "http", server: "cft" },
        { threadKey: "cmft:router:proj-sse", meta: { role: "router" }, type: "sse", server: "cft" },
        { threadKey: "cmft:router:proj-extra", meta: { role: "router" }, type: "http", server: "extra" },
      ];
      for (let idx = 0; idx < legacyCases.length; idx++) {
        const c = legacyCases[idx]!;
        const k = cmftConnectSessionKey("comma-tt", c.threadKey);
        if (c.server === "extra") {
          await h.rt.dispatch("comma-tt", "https://comma.example", "ws-1", {
            id: `leg-${idx}`,
            thread_key: c.threadKey,
            text: "hi",
            outbound_mode: "mcp_only",
            metadata: { source_message_id: `src-leg-${idx}`, ...c.meta },
            session_mcp: { extra: { type: "http", url: "https://comma.example/api/extra/mcp", auth: "bearer", token: "tok-ex" } },
          });
        } else {
          await h.dispatchCustom(c.threadKey, `leg-${idx}`, `src-leg-${idx}`, "tok-leg", c.meta, "https://comma.example/api/cft/mcp", c.type);
        }
        const tool = h.rt.sessionToolsFor(k).tools.find((x) => x.description === `[${c.server}] orig:im_api.internal.send_message`);
        assert.ok(tool?.content, `missing tool for ${c.threadKey}`);

        // Zero deliveries in SQLite -> pre-PR returns null -> `meta` is undefined!
        await tool.content(k, {});
        const cli = h.clients.at(-1)!;
        assert.equal(cli.calls.at(-1)!.meta, undefined, `0 deliveries must return null/undefined _meta for ${c.threadKey}`);

        // Mark prior message delivered at `clockMs`, then advance clock and start an empty turn -> LIMIT 1 fallback!
        const r1 = h.store.db
          .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts=?2")
          .get(k, `leg-${idx}`) as { thread: number; n: number };
        h.store.markDelivered(k, [{ thread: r1.thread, n: r1.n, apart: false }]);

        // Idle fallback -> LIMIT 1 latest delivered.
        await tool.content(k, {});
        assert.deepEqual(cli.calls.at(-1)!.meta?.source_message_ids, [`src-leg-${idx}`], `idle fallback LIMIT 1 for ${c.threadKey}`);

        // Active empty turn fallback -> LIMIT 1 latest delivered.
        clockMs += 5000;
        h.startTurnFor(k, `t-leg-${idx}`);
        await tool.content(k, {});
        assert.deepEqual(cli.calls.at(-1)!.meta?.source_message_ids, [`src-leg-${idx}`], `empty turn fallback LIMIT 1 for ${c.threadKey}`);
      }
    } finally {
      await h.cleanup();
    }

    // Dedicated adopted ordinary Router handover test (0 deliveries -> undefined; prior delivery + empty window -> LIMIT 1).
    let adoptClock = 1_700_002_000_000;
    const hAd = setupHarness({ frozenNow: () => adoptClock });
    try {
      await hAd.dispatch("ad-1", "src-ad-1", "tok-ad-1");
      hAd.startTurn("t-ad-1");
      await hAd.rt.close();
      const adClients: RecordingMcpClient[] = [];
      const rt2 = new CmftConnectRuntime({
        store: hAd.store,
        hub: {
          config: () => ({ dataDir: hAd.dir, profiles: [{ id: "p1", enabled: true, runtimes: ["claude"], models: [], named: [] }] }),
          workspaces: () => ["ws-1"],
          projectsOn: () => false,
          accounts: { pick: (fits: Json[]) => fits[0]! },
          deliver: () => {},
          notifySessionChanged: async () => {},
          unarchiveSession: () => {},
          live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
        } as Json,
        dataDir: hAd.dir,
        sendNotification: () => true,
        makeClient: (name, cfg) => {
          const c = new RecordingMcpClient(name, cfg.url, cfg.headers ?? {});
          adClients.push(c);
          return c;
        },
      });
      rt2.start();
      await rt2.syncSessionServers(hAd.chatKey, [
        {
          name: "cft",
          config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-ad-1" } },
          headers: { Authorization: "Bearer tok-ad-1" },
        },
      ]);
      const sendTool = rt2.sessionToolsFor(hAd.chatKey).tools.find((x) => x.description === "[cft] orig:im_api.internal.send_message")!;
      // No deliveries yet -> adopted turn returns null -> meta undefined.
      await sendTool.content!(hAd.chatKey, {});
      assert.equal(adClients[0]!.calls.at(-1)!.meta, undefined, "adopted turn with 0 deliveries returns null/undefined _meta");

      // Mark ad-1 delivered before watermark (at adoptClock - 1000) -> empty window falls back to LIMIT 1!
      hAd.store.db.prepare("UPDATE deliveries SET delivered_at = ?1 WHERE session = ?2").run(adoptClock - 1000, hAd.chatKey);
      await sendTool.content!(hAd.chatKey, {});
      assert.deepEqual(adClients[0]!.calls.at(-1)!.meta?.source_message_ids, ["src-ad-1"], "adopted turn empty window falls back to latest delivered LIMIT 1");
      await rt2.close();
    } finally {
      await hAd.cleanup();
    }
  }

  // 7e. P2-1: Session close clears `stagedOverflow` so reopening does not false-reject Turn 1.
  {
    const h = setupHarness();
    try {
      const th = "cmft:router:proj-reopen";
      const k = cmftConnectSessionKey("comma-tt", th);
      for (let i = 1; i <= 129; i++) await h.dispatchCustom(th, `ro-${i}`, `src-ro-${i}`, `tok-ro-${i}`);
      // Archive session -> triggers `onSessionClosed` (must clear `stagedOverflow` & `recentlyEndedFrames`).
      h.store.setArchived(k, true, "manual");
      // Reopen via new dispatch -> Turn 1 must NOT be marked `overflowed`!
      await h.dispatchCustom(th, "ro-fresh", "src-ro-fresh", "tok-ro-fresh");
      h.startTurnFor(k, "turn-reopen-1");
      h.confirmFrames("turn-reopen-1", ["ro-fresh"], k);
      const rFresh = await h.callToolOn(k, "cft__im_api.internal.task.create", { source_message_id: "src-ro-fresh" });
      assert.notEqual(rFresh.isError, true, "reopened session must not inherit prior stagedOverflow");
      const cli = h.clientsByKey.get(k)!.at(-1)!;
      assert.equal(cli.calls.at(-1)!.auth, "Bearer tok-ro-fresh");
    } finally {
      await h.cleanup();
    }
  }

  // 7f. P2-2: `MbActor` scoping: non-`channel:c:` skips batch cache, identical-text FIFO, idle->turn preserves batch, turn->null clears leftovers, null startTurnId never borrows post-await turn.
  {
    const h = setupHarness();
    let receive!: (frame: Json) => void;
    const posted: Json[] = [];
    const program = ActorsProgram.openForTest(
      {
        use(user: Json) { receive = user.said; },
        post(frame: Json) { posted.push(frame); return true; },
        hold() {},
        release() {},
        kill() {},
      } as Json,
      { currentTimeMillisUnsafe: () => 1_700_001_000_000 } as Json,
    );
    try {
      const confirmedCalls: { key: string; turnId: string; frames: readonly string[] }[] = [];
      let pendingQueue: Json[][] = [];
      const promptLatch = makeLatch();
      let blockPrompt = false;
      const session = {
        prompt: async (_text: string) => {
          if (blockPrompt) await promptLatch.promise;
          return null;
        },
        steer: async (_text: string) => true,
        dispose: async () => {},
        snapshot: () => null,
        detach: () => {},
        busy: () => false,
      };
      const makeActor = async (actorKey: string) => {
        const actor = program.actor(actorKey, "claude", {
          store: h.store,
          chat: () => undefined,
          deliveryCardState: async () => null,
          pendingDeliveries: async () => pendingQueue.shift() ?? [],
          onTurnFrames: (k: string, t: string, fs: readonly string[]) => confirmedCalls.push({ key: k, turnId: t, frames: fs }),
        } as Json);
        const ready = actor.adopt({ runtime: "claude" } as Json, session as Json, "");
        const adoption = posted.at(-1);
        receive({ returned: adoption.call, value: null });
        await ready;
        return adoption.args[1].handle as number;
      };
      const askRpc = async (actorKey: string, rpc: number, fn: string, args: Json[]) => {
        receive({ rpc, actor: actorKey, fn, args });
        for (let tick = 0; tick < 200; tick++) {
          const ans = posted.find((x) => x.answer === rpc);
          if (ans) {
            assert.equal(ans.error, undefined, `RPC ${rpc} (${fn}) failed: ${JSON.stringify(ans.error)}`);
            return ans;
          }
          await new Promise((r) => setImmediate(r));
        }
        throw new Error(`RPC ${rpc} (${fn}) did not answer within 200 ticks`);
      };
      const fakeMsg = (ts: string, text: string) => ({
        connect: "channel", channel: "CHAT", threadTs: "t", surface: "chat", hasDeferred: false,
        message: { ts, thread: 1, n: 1, apart: false, authorKind: "person", author: "alice@example.com", text, createdAt: 1_700_001_000_000, quotes: [], attachments: [], files: [], mentions: [], replyTo: null },
      });
      const sendMirror = (actorKey: string, handle: number, turn: string | null) =>
        receive({ mirror: actorKey, state: { queued: 0, seen: 0, turn, stale: false, warm: true, deferredEnd: false, codexUpdate: false, agent: handle, idleSince: 0, notices: 0, waiting: false, refill: false, toolsRetry: false, startFailed: false, unread: [], identity: null, runtime: "claude", closed: false } });

      // 1) Non-`channel:c:` session NEVER records batches or calls `onTurnFrames`.
      const nonCftKey = "chat:regular-1";
      const hNon = await makeActor(nonCftKey);
      sendMirror(nonCftKey, hNon, "non-t1");
      pendingQueue.push([fakeMsg("non-f1", "hello non")]);
      const nonFmt = await askRpc(nonCftKey, 10, "node.pendingAndFormat", [false]);
      await askRpc(nonCftKey, 11, "agent.prompt", [hNon, nonFmt.value.text]);
      assert.equal(confirmedCalls.length, 0, "non-channel:c: must not record formatted batches");

      // 2) `channel:c:` idle -> format two equal-length batches -> mirror transitions null -> t1 (preserves batches!) -> prompt matching both consumes FIRST (FIFO `>` not `>=`)!
      const hCft = await makeActor(h.chatKey);
      sendMirror(h.chatKey, hCft, null);
      pendingQueue.push([fakeMsg("fifo-1", "same body")]);
      const fmt1 = await askRpc(h.chatKey, 20, "node.pendingAndFormat", [false]);
      pendingQueue.push([fakeMsg("fifo-2", "same body")]);
      const fmt2 = await askRpc(h.chatKey, 21, "node.pendingAndFormat", [false]);
      assert.equal(fmt1.value.text.length, fmt2.value.text.length, "equal-length formatted batches");

      sendMirror(h.chatKey, hCft, "t-fifo-1");
      await askRpc(h.chatKey, 22, "agent.prompt", [hCft, `${fmt1.value.text}\n${fmt2.value.text}`]);
      assert.equal(confirmedCalls.length, 1);
      assert.deepEqual(confirmedCalls[0], { key: h.chatKey, turnId: "t-fifo-1", frames: ["fifo-1"] }, "equal-length batches consume FIFO");

      // 3) Turn ends (`t-fifo-1` -> `null`) -> clears leftover `fifo-2` from `#formattedBatches`!
      sendMirror(h.chatKey, hCft, null);
      sendMirror(h.chatKey, hCft, "t-fifo-2");
      await askRpc(h.chatKey, 23, "agent.prompt", [hCft, fmt2.value.text]);
      assert.equal(confirmedCalls.length, 1, "turn->null mirror must clear leftover formatted batches");

      // 4) `startTurnId === null` during `prompt` where `mirror.turn` changes mid-await -> MUST NOT borrow post-await turn!
      sendMirror(h.chatKey, hCft, null);
      pendingQueue.push([fakeMsg("late-mirror", "late body")]);
      const fmtLate = await askRpc(h.chatKey, 24, "node.pendingAndFormat", [false]);
      blockPrompt = true;
      const pLate = askRpc(h.chatKey, 25, "agent.prompt", [hCft, fmtLate.value.text]);
      sendMirror(h.chatKey, hCft, "t-post-await");
      promptLatch.resolve();
      await pLate;
      assert.equal(confirmedCalls.length, 1, "startTurnId===null must not borrow post-await #mirror.turn");
    } finally {
      await program.close();
      await h.cleanup();
    }
  }
});

test("group 8: adopted turn promotes post-handover frames, preserves SQLite _meta, isolates unstaged CMFT, keeps dup/overflow fail-closed", async () => {
  let clockMs = 1_700_003_000_000;
  const h = setupHarness({ frozenNow: () => clockMs });
  try {
    await h.dispatch("adp-pre", "src-adp-pre", "tok-adp-pre");
    await h.dispatch("adp-backlog", "src-adp-backlog", "tok-adp-backlog");
    h.startTurn("turn-adp-1");
    const markFrameDelivered = (frameId: string) => {
      const r = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts=?2")
        .get(h.chatKey, frameId) as { thread: number; n: number };
      h.store.markDelivered(h.chatKey, [{ thread: r.thread, n: r.n, apart: false }]);
    };
    markFrameDelivered("adp-pre");
    await h.rt.close();

    const makeRt2 = () => {
      const clients: RecordingMcpClient[] = [];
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
        makeClient: (name, cfg) => {
          const c = new RecordingMcpClient(name, cfg.url, cfg.headers ?? {});
          clients.push(c);
          return c;
        },
      });
      return { rt2, clients };
    };

    const { rt2, clients } = makeRt2();
    const callOnRt2 = (name: string, args: Record<string, unknown>) => {
      const tool = rt2.sessionToolsFor(h.chatKey).tools.find((x) => x.description === `[cft] orig:${name}`)!;
      return tool.content!(h.chatKey, args);
    };
    const dispatchOnRt2 = (frameId: string, srcId: string, bearer: string) =>
      rt2.dispatch("comma-tt", "https://comma.example", "ws-1", {
        id: frameId,
        thread_key: "cmft:router:proj-tt",
        outbound_mode: "mcp_only",
        metadata: { project_id: "proj-tt", agent_id: "agent-tt", cft_session_id: "cft-tt", role: "router", source_message_id: srcId, sender_email: "alice@example.com" },
        text: frameId,
        session_mcp: { cft: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: `Bearer ${bearer}` } } },
      });

    rt2.start();
    await rt2.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-adp-pre" } }, headers: { Authorization: "Bearer tok-adp-pre" } },
    ]);

    // Pre-handover frame & unnamed still fail closed before any post-handover frame is confirmed.
    assert.equal((await callOnRt2("im_api.internal.task.create", { source_message_id: "src-adp-pre" })).isError, true);
    assert.equal((await callOnRt2("im_api.internal.task.create", {})).isError, true);
    assert.equal(clients[0]!.calls.length, 0);

    // Post-handover frame arrives -> mount holds headers until confirmed.
    clockMs += 1000;
    await dispatchOnRt2("adp-post", "src-adp-post", "tok-adp-post");
    assert.equal(clients[0]!.headers.Authorization, "Bearer tok-adp-pre");
    markFrameDelivered("adp-post");
    rt2.confirmTurnFrames(h.chatKey, "turn-adp-1", ["adp-post"]);

    // Post-handover explicit & unnamed succeed; pre-handover stays refused; _meta preserves BOTH [src-adp-pre, src-adp-post] via SQLite!
    const okPost = await callOnRt2("im_api.internal.task.create", { source_message_id: "src-adp-post" });
    assert.notEqual(okPost.isError, true);
    assert.equal(clients[0]!.calls.at(-1)!.auth, "Bearer tok-adp-post");
    assert.deepEqual(clients[0]!.calls.at(-1)!.meta?.source_message_ids, ["src-adp-pre", "src-adp-post"]);

    const okUnnamed = await callOnRt2("im_api.internal.task.create", {});
    assert.notEqual(okUnnamed.isError, true);
    assert.equal(clients[0]!.calls.at(-1)!.auth, "Bearer tok-adp-post");
    assert.equal((await callOnRt2("im_api.internal.task.create", { source_message_id: "src-adp-pre" })).isError, true);

    // Duplicate confirm of adp-post MUST NOT block unnamed or overflowed.
    rt2.confirmTurnFrames(h.chatKey, "turn-adp-1", ["adp-post"]);
    assert.notEqual((await callOnRt2("im_api.internal.task.create", {})).isError, true);

    // Non-CMFT frame does not block unnamed or overflowed.
    rt2.confirmTurnFrames(h.chatKey, "turn-adp-1", ["ui-non-cmft"]);
    assert.notEqual((await callOnRt2("im_api.internal.task.create", {})).isError, true);

    // Cross-handover duplicate source_message_id (reusing src-adp-pre) fails closed with ambiguous reason.
    clockMs += 500;
    await dispatchOnRt2("adp-post-dup", "src-adp-pre", "tok-adp-dup");
    markFrameDelivered("adp-post-dup");
    rt2.confirmTurnFrames(h.chatKey, "turn-adp-1", ["adp-post-dup"]);
    const dupRes = await callOnRt2("im_api.internal.task.create", { source_message_id: "src-adp-pre" });
    assert.equal(dupRes.isError, true);
    const dupFirst = dupRes.content?.[0];
    assert.match(dupFirst && dupFirst.type === "text" ? dupFirst.text : "", /ambiguous across handover/);

    // Real backlog frame (written before handover with delivered_at NULL, steered after adoption) blocks unnamed ONLY; explicit src-adp-post still works!
    markFrameDelivered("adp-backlog");
    rt2.confirmTurnFrames(h.chatKey, "turn-adp-1", ["adp-backlog"]);
    assert.equal((await callOnRt2("im_api.internal.task.create", {})).isError, true);
    assert.equal((await callOnRt2("im_api.internal.task.create", { source_message_id: "src-adp-backlog" })).isError, true);
    const stillExplicit = await callOnRt2("im_api.internal.task.create", { source_message_id: "src-adp-post" });
    assert.notEqual(stillExplicit.isError, true);
    assert.equal(clients[0]!.calls.at(-1)!.auth, "Bearer tok-adp-post");
    assert.deepEqual(clients[0]!.calls.at(-1)!.meta?.source_message_ids, ["src-adp-pre", "src-adp-post", "src-adp-backlog"]);

    // Rollback after endTurn (recentlyEndedFrames): undelivered post-handover frame is restored to stagedFrames.
    await dispatchOnRt2("adp-rollback", "src-adp-rollback", "tok-adp-rollback");
    markFrameDelivered("adp-rollback");
    rt2.confirmTurnFrames(h.chatKey, "turn-adp-1", ["adp-rollback"]);
    const rowRb = h.store.db
      .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='adp-rollback'")
      .get(h.chatKey) as { thread: number; n: number };
    h.store.setRunning(h.chatKey, false);
    h.store.db.prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3").run(rowRb.thread, rowRb.n, h.chatKey);
    h.startTurn("turn-adp-2");
    markFrameDelivered("adp-rollback");
    rt2.confirmTurnFrames(h.chatKey, "turn-adp-2", ["adp-rollback"]);
    const afterRb = await callOnRt2("im_api.internal.task.create", { source_message_id: "src-adp-rollback" });
    assert.notEqual(afterRb.isError, true);
    assert.equal(clients[0]!.calls.at(-1)!.auth, "Bearer tok-adp-rollback");
    await rt2.close();
  } finally {
    await h.cleanup();
  }
});

test("group 9: adopt restores latest session_mcp_json frame, guards startup race/untrusted rollback/50+ cap, and fills group 8 gaps", async () => {
  let clockMs = 1_700_004_000_000;
  const h = setupHarness({ frozenNow: () => clockMs });
  try {
    const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
    const mcpJsonFor = (tok: string) =>
      JSON.stringify({ cft: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: `Bearer ${tok}` } } });

    // mergeSessionMetaJson rejects spoofed _session_mcp_frame_id and _session_mcp_sha256 and preserves/overwrites cleanly.
    const meta1 = mergeSessionMetaJson(
      "{}",
      { role: "router", _session_mcp_frame_id: "spoof", _session_mcp_sha256: "badsha" },
      undefined,
      undefined,
      "f-real",
      "realsha",
    );
    assert.equal(JSON.parse(meta1)._session_mcp_frame_id, "f-real");
    assert.equal(JSON.parse(meta1)._session_mcp_sha256, "realsha");
    const meta2 = mergeSessionMetaJson(meta1, { _session_mcp_frame_id: "spoof2", _session_mcp_sha256: "badsha2" });
    assert.equal(JSON.parse(meta2)._session_mcp_frame_id, "f-real");
    assert.equal(JSON.parse(meta2)._session_mcp_sha256, "realsha");

    const markFrameDelivered = (frameId: string) => {
      const r = h.store.db
        .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts=?2")
        .get(h.chatKey, frameId) as { thread: number; n: number };
      h.store.markDelivered(h.chatKey, [{ thread: r.thread, n: r.n, apart: false }]);
    };

    const makeRt = (extra?: { previousGone?: Promise<void>; connectServerUrl?: (id: string) => string | null }) => {
      const clients: RecordingMcpClient[] = [];
      const rt = new CmftConnectRuntime({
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
        connectServerUrl: extra?.connectServerUrl ?? (() => "https://comma.example"),
        previousGone: extra?.previousGone,
        makeClient: (name, cfg) => {
          const c = new RecordingMcpClient(name, cfg.url, cfg.headers ?? {});
          clients.push(c);
          return c;
        },
      });
      const call = (name: string, args: Record<string, unknown>) => {
        const tool = rt.sessionToolsFor(h.chatKey).tools.find((x) => x.description === `[cft] orig:${name}`)!;
        return tool.content!(h.chatKey, args);
      };
      const dispatchOn = (frameId: string, srcId: string, bearer: string | null) =>
        rt.dispatch("comma-tt", "https://comma.example", "ws-1", {
          id: frameId,
          thread_key: "cmft:router:proj-tt",
          outbound_mode: "mcp_only",
          metadata: { project_id: "proj-tt", agent_id: "agent-tt", cft_session_id: "cft-tt", role: "router", source_message_id: srcId, sender_email: "alice@example.com" },
          text: frameId,
          ...(bearer !== null
            ? { session_mcp: { cft: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: `Bearer ${bearer}` } } } }
            : {}),
        });
      return { rt, clients, call, dispatchOn };
    };

    // 1. P1: previous-turn frame must not restore; latest in-turn frame restores for explicit & unnamed; earlier frame refused.
    await h.dispatch("p1-old", "src-p1-old", "tok-p1-old");
    h.startTurn("turn-p0");
    markFrameDelivered("p1-old");
    h.store.setRunning(h.chatKey, false);
    h.store.db.prepare("UPDATE turns SET outcome='completed', ended_at=?1 WHERE id='turn-p0'").run(clockMs);

    clockMs += 2000;
    h.startTurn("turn-p1");
    await h.dispatch("p1-early", "src-p1-early", "tok-p1-early");
    markFrameDelivered("p1-early");
    clockMs += 100;
    await h.dispatch("p1-last", "src-p1-last", "tok-p1-last");
    markFrameDelivered("p1-last");
    await h.rt.close();

    const r1 = makeRt();
    r1.rt.start();
    await r1.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-p1-last" } }, headers: { Authorization: "Bearer tok-p1-last" } },
    ]);
    const okLast = await r1.call("im_api.internal.task.create", { source_message_id: "src-p1-last" });
    assert.notEqual(okLast.isError, true);
    assert.equal(r1.clients[0]!.calls.at(-1)!.auth, "Bearer tok-p1-last");
    assert.notEqual((await r1.call("im_api.internal.task.create", {})).isError, true);
    assert.equal((await r1.call("im_api.internal.task.create", { source_message_id: "src-p1-early" })).isError, true);
    await r1.rt.close();

    // 2. P1: later delivery without session_mcp blocks unnamed on adopt while explicit src-p1-last still succeeds.
    clockMs += 100;
    await h.dispatch("p1-later", "src-p1-later", "tok-p1-later");
    // Override meta_json and session_mcp_json back to p1-last as if p1-later omitted session_mcp.
    const mcpLastJson = mcpJsonFor("tok-p1-last");
    h.store.db.prepare("UPDATE cloud_channel_sessions SET meta_json=?1, session_mcp_json=?2 WHERE chat_key=?3").run(
      JSON.stringify({ role: "router", _session_mcp_frame_id: "p1-last", _session_mcp_sha256: sha256(mcpLastJson) }),
      mcpLastJson,
      h.chatKey,
    );
    markFrameDelivered("p1-later");
    const r2 = makeRt();
    r2.rt.start();
    await r2.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-p1-last" } }, headers: { Authorization: "Bearer tok-p1-last" } },
    ]);
    assert.equal((await r2.call("im_api.internal.task.create", {})).isError, true);
    assert.notEqual((await r2.call("im_api.internal.task.create", { source_message_id: "src-p1-last" })).isError, true);
    assert.equal(r2.clients[0]!.calls.at(-1)!.auth, "Bearer tok-p1-last");
    await r2.rt.close();

    // 2b. P2-2: mismatched _session_mcp_sha256 fails closed without restoring.
    h.store.db.prepare("UPDATE cloud_channel_sessions SET session_mcp_json=?1 WHERE chat_key=?2").run(
      mcpJsonFor("tok-tampered"),
      h.chatKey,
    );
    const r2b = makeRt();
    r2b.rt.start();
    await r2b.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-tampered" } }, headers: { Authorization: "Bearer tok-tampered" } },
    ]);
    assert.equal((await r2b.call("im_api.internal.task.create", { source_message_id: "src-p1-last" })).isError, true);
    await r2b.rt.close();

    // 3. P1: undelivered latest session_mcp frame is re-staged (not prematurely confirmed) on adopt.
    clockMs += 100;
    const r3 = makeRt();
    await r3.dispatchOn("p1-pend", "src-p1-pend", "tok-p1-pend");
    await r3.rt.close();
    const r3b = makeRt();
    r3b.rt.start();
    await r3b.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-p1-pend" } }, headers: { Authorization: "Bearer tok-p1-pend" } },
    ]);
    assert.equal((await r3b.call("im_api.internal.task.create", { source_message_id: "src-p1-pend" })).isError, true);
    markFrameDelivered("p1-pend");
    r3b.rt.confirmTurnFrames(h.chatKey, "turn-p1", ["p1-pend"]);
    assert.notEqual((await r3b.call("im_api.internal.task.create", { source_message_id: "src-p1-pend" })).isError, true);
    await r3b.rt.close();

    // 4. P1 + group 8 gaps: previous-turn frame not restored, missing turn_id widens window & sets idsTruncated,
    //    P2-3 rollback preserves idsTruncated=true, and non-object metadata_json fails closed.
    const mcpOldJson = mcpJsonFor("tok-p1-old");
    h.store.db.prepare("UPDATE cloud_channel_sessions SET meta_json=?1, session_mcp_json=?2 WHERE chat_key=?3").run(
      JSON.stringify({ role: "router", _session_mcp_frame_id: "p1-old", _session_mcp_sha256: sha256(mcpOldJson) }),
      mcpOldJson,
      h.chatKey,
    );
    const r4 = makeRt();
    r4.rt.start();
    await r4.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-p1-old" } }, headers: { Authorization: "Bearer tok-p1-old" } },
    ]);
    assert.equal((await r4.call("im_api.internal.task.create", { source_message_id: "src-p1-old" })).isError, true);
    await r4.rt.close();

    // Missing turn_id (empty turns match) -> windowUntrusted, no restore, rollback keeps idsTruncated=true.
    h.store.db.prepare("UPDATE cloud_channel_sessions SET meta_json=?1, session_mcp_json=?2 WHERE chat_key=?3").run(
      JSON.stringify({ role: "router", _session_mcp_frame_id: "p1-last", _session_mcp_sha256: sha256(mcpLastJson) }),
      mcpLastJson,
      h.chatKey,
    );
    h.store.db.prepare("UPDATE turns SET outcome='completed', ended_at=?1 WHERE id='turn-p1'").run(clockMs);
    const r5 = makeRt();
    r5.rt.start();
    await r5.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-p1-last" } }, headers: { Authorization: "Bearer tok-p1-last" } },
    ]);
    assert.equal((await r5.call("im_api.internal.task.create", { source_message_id: "src-p1-last" })).isError, true);
    clockMs += 100;
    await r5.dispatchOn("rb-ut", "src-rb-ut", "tok-rb-ut");
    // Rollback check on untrusted adopted turn with empty turnId.
    const rbRow = h.store.db.prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='rb-ut'").get(h.chatKey) as { thread: number; n: number };
    const r5turn = (r5.rt as Json).activeTurns.get(h.chatKey);
    assert.equal(r5turn.windowUntrusted, true);
    assert.equal(r5turn.turnId, "");
    assert.equal(r5turn.idsTruncated, true);
    r5turn.confirmedLog.push({ frameId: "rb-ut", thread: rbRow.thread, n: rbRow.n, metadata: {}, sourceMessageId: "src-rb-ut", cftUrl: "https://comma.example/api/cft/mcp", cftHeaders: { Authorization: "Bearer tok-rb-ut" } });
    (r5.rt as Json).reconcileUndelivered(h.chatKey, r5turn);
    assert.equal(r5turn.idsTruncated, true);
    await r5.rt.close();

    // Group 8 gap: stagedOverflow inherited on adopt + non-object metadata_json fails closed.
    const r6 = makeRt();
    h.store.db.prepare("UPDATE turns SET outcome=NULL, ended_at=NULL WHERE id='turn-p1'").run();
    (r6.rt as Json).stagedOverflow.add(h.chatKey);
    r6.rt.start();
    await r6.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-p1-last" } }, headers: { Authorization: "Bearer tok-p1-last" } },
    ]);
    assert.equal((r6.rt as Json).activeTurns.get(h.chatKey).overflowed, true);
    await r6.dispatchOn("ov-post", "src-ov-post", "tok-ov-post");
    markFrameDelivered("ov-post");
    r6.rt.confirmTurnFrames(h.chatKey, "turn-p1", ["ov-post"]);
    assert.equal((await r6.call("im_api.internal.task.create", { source_message_id: "src-ov-post" })).isError, true);
    await r6.rt.close();

    // Group 8 gap: non-object metadata_json fails closed on adopted duplicate check.
    const r7 = makeRt();
    r7.rt.start();
    await r7.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-p1-last" } }, headers: { Authorization: "Bearer tok-p1-last" } },
    ]);
    h.store.db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES((SELECT thread FROM deliveries WHERE session=?1 LIMIT 1), 999, 'message', 'bad-arr', 'person', 'alice@example.com', 'x', ?2)").run(h.chatKey, clockMs + 50);
    h.store.db.prepare("INSERT INTO deliveries(thread,n,session,delivered_at) VALUES((SELECT thread FROM deliveries WHERE session=?1 LIMIT 1), 999, ?1, ?2)").run(h.chatKey, clockMs + 50);
    h.store.db.prepare("INSERT INTO cloud_channel_inbound(id,chat_key,thread_key,metadata_json,prompt_text,at) VALUES('bad-arr', ?1, 'cmft:router:proj-tt', '[]', 'x', ?2)").run(h.chatKey, clockMs + 50);
    await r7.dispatchOn("after-bad", "src-after-bad", "tok-after-bad");
    markFrameDelivered("after-bad");
    r7.rt.confirmTurnFrames(h.chatKey, "turn-p1", ["after-bad"]);
    assert.equal((await r7.call("im_api.internal.task.create", { source_message_id: "src-after-bad" })).isError, true);
    await r7.rt.close();

    // 5. P2-1: early store event before previousGone resolves creates turn as adopted=true.
    h.store.setRunning(h.chatKey, false);
    const gate = makeLatch();
    const rEarly = makeRt({ previousGone: gate.promise });
    rEarly.rt.start();
    await rEarly.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-early" } }, headers: { Authorization: "Bearer tok-early" } },
    ]);
    h.store.setRunning(h.chatKey, true);
    const earlyTurn = (rEarly.rt as Json).activeTurns.get(h.chatKey);
    assert.equal(earlyTurn?.adopted, true);
    gate.resolve();
    await gate.promise;
    await rEarly.rt.close();

    // 6. P2-2 + P2-3: >50 pre-handover sources on adopted turn caps _meta.source_message_ids to 50,
    //    includes target, and marks truncated=true for both task.create and non-task.create (send_message).
    h.store.db.prepare("DELETE FROM cloud_channel_inbound WHERE id='bad-arr'").run();
    h.store.db.prepare("DELETE FROM deliveries WHERE session=?1 AND n=999").run(h.chatKey);
    h.store.db.prepare("DELETE FROM entries WHERE ts='bad-arr'").run();
    const rSeed = makeRt();
    for (let i = 1; i <= 52; i++) {
      clockMs += 10;
      await rSeed.dispatchOn(`cap-${i}`, `src-cap-${i}`, `tok-cap-${i}`);
      markFrameDelivered(`cap-${i}`);
    }
    await rSeed.rt.close();
    const rCap = makeRt();
    rCap.rt.start();
    await rCap.rt.syncSessionServers(h.chatKey, [
      { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-cap-52" } }, headers: { Authorization: "Bearer tok-cap-52" } },
    ]);
    const capRes = await rCap.call("im_api.internal.task.create", { source_message_id: "src-cap-52" });
    assert.notEqual(capRes.isError, true);
    const capMeta = rCap.clients[0]!.calls.at(-1)!.meta!;
    assert.equal(capMeta.source_message_ids_truncated, true);
    assert.equal((capMeta.source_message_ids as string[]).length, 50);
    assert.ok((capMeta.source_message_ids as string[]).includes("src-cap-52"));
    const smRes = await rCap.call("im_api.internal.send_message", {});
    assert.notEqual(smRes.isError, true);
    const smMeta = rCap.clients[0]!.calls.at(-1)!.meta!;
    assert.equal(smMeta.source_message_ids_truncated, true);
    assert.equal((smMeta.source_message_ids as string[]).length, 50);
    assert.ok((smMeta.source_message_ids as string[]).includes("src-cap-52"));
    await rCap.rt.close();

    // 7. P1-1: restored undelivered frame A carried with unstaged E into non-adopted Turn 2
    //    blocks unnamed task.create and latches source_message_ids_truncated=true across rollback.
    const hEa = setupHarness({ frozenNow: () => clockMs });
    try {
      const markEa = (frameId: string) => {
        const r = hEa.store.db
          .prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts=?2")
          .get(hEa.chatKey, frameId) as { thread: number; n: number };
        hEa.store.markDelivered(hEa.chatKey, [{ thread: r.thread, n: r.n, apart: false }]);
      };
      const makeEaRt = (extra?: { previousGone?: Promise<void>; connectServerUrl?: (id: string) => string | null }) => {
        const clients: RecordingMcpClient[] = [];
        const rt = new CmftConnectRuntime({
          store: hEa.store,
          hub: {
            config: () => ({ dataDir: hEa.dir, profiles: [{ id: "p1", enabled: true, runtimes: ["claude"], models: [], named: [] }] }),
            workspaces: () => ["ws-1"],
            projectsOn: () => false,
            accounts: { pick: (fits: Json[]) => fits[0]! },
            deliver: () => {},
            notifySessionChanged: async () => {},
            unarchiveSession: (key: string) => hEa.store.setArchived(key, false, "auto"),
            live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
          } as Json,
          dataDir: hEa.dir,
          sendNotification: () => true,
          connectServerUrl: extra?.connectServerUrl ?? (() => "https://comma.example"),
          previousGone: extra?.previousGone,
          makeClient: (name, cfg) => {
            const c = new RecordingMcpClient(name, cfg.url, cfg.headers ?? {});
            clients.push(c);
            return c;
          },
        });
        const call = (name: string, args: Record<string, unknown>) => {
          const tool = rt.sessionToolsFor(hEa.chatKey).tools.find((x) => x.description === `[cft] orig:${name}`)!;
          return tool.content!(hEa.chatKey, args);
        };
        return { rt, clients, call };
      };
      await hEa.dispatch("ea-e", "src-ea-e", "tok-ea-e");
      clockMs += 10;
      await hEa.dispatch("ea-a", "src-ea-a", "tok-ea-a");
      hEa.startTurn("turn-ea-1");
      await hEa.rt.close();

      const rEa = makeEaRt();
      rEa.rt.start();
      await rEa.rt.syncSessionServers(hEa.chatKey, [
        { name: "cft", config: { type: "http", url: "https://comma.example/api/cft/mcp", headers: { Authorization: "Bearer tok-ea-a" } }, headers: { Authorization: "Bearer tok-ea-a" } },
      ]);
      assert.deepEqual(((rEa.rt as Json).stagedFrames.get(hEa.chatKey) ?? []).map((f: Json) => f.frameId), ["ea-a"]);
      // Close Turn 1 and start non-adopted Turn 2 delivering E + A.
      hEa.store.setRunning(hEa.chatKey, false);
      hEa.store.db.prepare("UPDATE turns SET outcome='completed', ended_at=?1 WHERE id='turn-ea-1'").run(clockMs);
      clockMs += 100;
      hEa.startTurn("turn-ea-2");
      const eaTurn2 = (rEa.rt as Json).activeTurns.get(hEa.chatKey);
      assert.equal(eaTurn2.adopted, false);
      markEa("ea-e");
      markEa("ea-a");
      rEa.rt.confirmTurnFrames(hEa.chatKey, "turn-ea-2", ["ea-e", "ea-a"]);
      assert.equal((await rEa.call("im_api.internal.task.create", {})).isError, true);
      const okA = await rEa.call("im_api.internal.task.create", { source_message_id: "src-ea-a" });
      assert.notEqual(okA.isError, true);
      assert.equal(rEa.clients[0]!.calls.at(-1)!.auth, "Bearer tok-ea-a");
      assert.equal(rEa.clients[0]!.calls.at(-1)!.meta!.source_message_ids_truncated, true);
      // Rollback of A keeps idsTruncated latched because E was unstaged inbound.
      const rowA = hEa.store.db.prepare("SELECT d.thread, d.n FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=?1 AND e.ts='ea-a'").get(hEa.chatKey) as { thread: number; n: number };
      hEa.store.db.prepare("UPDATE deliveries SET delivered_at = NULL WHERE thread = ?1 AND n = ?2 AND session = ?3").run(rowA.thread, rowA.n, hEa.chatKey);
      (rEa.rt as Json).reconcileUndelivered(hEa.chatKey, eaTurn2);
      assert.equal(eaTurn2.idsTruncated, true);
      await rEa.rt.close();

      // 8. P2-1: failed takeUpAfterHandover entry forces subsequent session event to adopt=true.
      const ftGate = makeLatch();
      const rFt = makeEaRt({ previousGone: ftGate.promise });
      const origOnTurnStarted = (rFt.rt as Json).onTurnStarted.bind(rFt.rt);
      let threwOnce = false;
      (rFt.rt as Json).onTurnStarted = (row: Json, adopted: boolean, turnId: string) => {
        if (adopted && !threwOnce) {
          threwOnce = true;
          throw new Error("simulated take-up failure");
        }
        return origOnTurnStarted(row, adopted, turnId);
      };
      rFt.rt.start();
      ftGate.resolve();
      await ftGate.promise;
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(threwOnce, true);
      assert.equal((rFt.rt as Json).failedTakeUp.has(hEa.chatKey), true);
      assert.equal((rFt.rt as Json).activeTurns.has(hEa.chatKey), false);
      hEa.store.setTitle(hEa.chatKey, "nudge-after-failed-takeup");
      const ftTurn = (rFt.rt as Json).activeTurns.get(hEa.chatKey);
      assert.equal(ftTurn?.adopted, true);
      await rFt.rt.close();
    } finally {
      await hEa.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});
