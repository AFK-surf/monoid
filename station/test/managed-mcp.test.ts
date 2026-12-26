// Deterministic tests for station-managed third-party MCP servers:
// config validation & secret masking, tool name normalization/mapping, stdio & HTTP/SSE transports,
// content passthrough & truncation, AbortSignal cancellation, hub.everyChanged() precision,
// TestClock backoff & circuit breaker, budget/station_tool overflow, OUTWARD gating, and subagent silent rules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { checkConfig } from "../src/accounts/check.ts";
import { SILENT_SUBAGENTS, SUBAGENT_HOOK } from "../src/agents/claude.ts";
import { routes as mcpServersRoutes } from "../src/api/routes/mcp-servers.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { wall } from "../src/ops/fibers.ts";
import { PrivateFile } from "../src/ops/files.ts";
import { hearLines, type Line as LogLine } from "../src/ops/log.ts";
import { maskValue } from "../src/ops/agent-env.ts";
import { ManagedMcp, toolsCatalogHash } from "../src/tools/managed-mcp.ts";
import { ManagedMcpAsks, mcpServerTools } from "../src/tools/managed-mcp-tool.ts";
import { given, settle } from "./hub-fakes.ts";
import { syncCalls } from "./main-thread-sync.ts";
import { RemoteMcpClient, type McpClient, type McpClientEvents, type UpstreamTool } from "../src/tools/managed-mcp-client.ts";
import {
  CLAUDE_MAX_FULL_TOOL_NAME_LEN,
  CLAUDE_MCP_SERVER_PREFIX,
  MAX_IMAGE_RESULT_BYTES,
  MAX_RESULT_BYTES,
  MAX_TOOL_NAME_LEN,
  MOST_TOOLS_PER_SERVER,
  checkManagedMcp,
  exportedToolNames,
  localToolNames,
  maskServerView,
  mergeManagedMcpPatch,
  mountDisplayName,
  parseMount,
  truncateContent,
} from "../src/tools/managed-mcp-config.ts";
import { Refused } from "../src/mesh/bus.ts";
import { PeerStopped } from "../src/mesh/peer.ts";
import { type Content, INDIRECT, McpEndpoint, SLACK_SPOKEN, UNBOUND_REFUSAL, type Tool, type ToolReply } from "../src/tools/mcp.ts";
import { refusal as copilotRefusal } from "../assets/agents/copilot-bridge.mjs";

const managerViewer = { email: "owner@example.com", role: "owner" as const, workspace: "ws-1", home: true, sub: "u-1" };
const memberViewer = { email: "member@example.com", role: "member" as const, workspace: "ws-1", home: true, sub: "u-2" };

const mcpRpc = (endpoint: McpEndpoint, method: string, params: Record<string, unknown> = {}, signal?: AbortSignal) =>
  endpoint.handle("POST", "Bearer tok-1", JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal);

// ── 1. Config validation & secret masking ────────────────────────────────────

test("config validation accepts stdio/http/sse entries and rejects reserved or malformed names", () => {
  checkConfig(
    {
      mcpServers: {
        ado: { command: "npx", args: ["-y", "@azure-devops/mcp", "org"], env: { ADO_TOKEN: "secret-123456789" } },
        docs: { type: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer tok-abcdef" } },
        legacy: { type: "sse", url: "http://127.0.0.1:9000/sse", enabled: false },
      },
    },
    "/tmp",
  );

  for (const bad of ["stillfail", "STILLFAIL", "stillfail-extra", "stillfail_2", "chat_post", "slack_api", "station_tool", "foo__bar", "-bad", ""]) {
    assert.throws(() => checkManagedMcp({ [bad]: { command: "echo" } }), /reserved|invalid server name/i, bad);
  }
  assert.throws(() => checkManagedMcp({ a: { command: "echo", url: "https://x.test" } }), /cannot specify both/i);
  assert.throws(() => checkManagedMcp({ a: { type: "http", url: "ftp://x.test" } }), /http or https/i);
  assert.throws(() => checkManagedMcp({ a: { type: "ws", url: "https://x.test" } }), /http.*sse/i);
  assert.throws(() => checkManagedMcp({ a: { command: "echo", headers: { X: "1" } } }), /headers are only/i);
  assert.throws(() => checkManagedMcp({ a: { type: "http", url: "https://x.test", env: { A: "1" } } }), /args\/env are only/i);
});

test("mergeManagedMcpPatch preserves masked env/headers values, updates changed ones, and deletes nulls", () => {
  const secretEnv = "sk_live_1234567890abcdef";
  const secretHdr = "Bearer super_secret_token_999";
  const initial = mergeManagedMcpPatch(
    {},
    {
      s1: { command: "node", args: ["a.js"], env: { API_KEY: secretEnv, MODE: "prod" } },
      s2: { type: "http", url: "https://mcp.example.com", headers: { Authorization: secretHdr } },
    },
  );

  const updated = mergeManagedMcpPatch(initial, {
    s1: { command: "node", args: ["b.js"], env: { API_KEY: maskValue(secretEnv), MODE: "staging" } },
    s2: { type: "http", url: "https://mcp.example.com", headers: { Authorization: maskValue(secretHdr) }, enabled: false },
  });
  assert.equal((updated.s1 as { env?: Record<string, string> }).env?.API_KEY, secretEnv);
  assert.equal((updated.s1 as { env?: Record<string, string> }).env?.MODE, "staging");
  assert.equal((updated.s2 as { headers?: Record<string, string> }).headers?.Authorization, secretHdr);
  assert.equal(updated.s2?.enabled, false);

  const afterDelete = mergeManagedMcpPatch(updated, { s2: null });
  assert.equal("s2" in afterDelete, false);
  assert.equal("s1" in afterDelete, true);
});

// ── 2. Tool name normalization, truncation & collision disambiguation ────────

test("exportedToolNames normalizes illegal chars, bounds length to 48, and is invariant to upstream tool order", () => {
  const single = exportedToolNames("jira", ["issue.get/v2:detail"]);
  const a = single.get("issue.get/v2:detail")!;
  assert.equal(a, "jira__issue_get_v2_detail");
  assert.match(a, /^[a-zA-Z0-9_-]{1,48}$/);

  const longA = "extremely_verbose_upstream_tool_name_version_one";
  const longB = "extremely_verbose_upstream_tool_name_version_two";
  const forward = exportedToolNames("srv", ["a.b", "a_b", longA, longB, "plain"]);
  const reversed = exportedToolNames("srv", ["plain", longB, longA, "a_b", "a.b"]);

  // Order-independence: every upstream tool gets the exact same exported name regardless of list order.
  for (const orig of ["a.b", "a_b", longA, longB, "plain"]) {
    const f = forward.get(orig)!;
    const r = reversed.get(orig)!;
    assert.equal(f, r, `name drifted for ${orig}: ${f} vs ${r}`);
    assert.ok(f.length <= MAX_TOOL_NAME_LEN, `length ${f.length}`);
    assert.match(f, /^[a-zA-Z0-9_-]{1,48}$/);
  }
  // Colliding tools both get distinct deterministic hashed names.
  assert.notEqual(forward.get("a.b"), forward.get("a_b"));
  assert.notEqual(forward.get(longA), forward.get(longB));
  assert.equal(forward.get("plain"), "srv__plain");
});

// ── 3. Content passthrough & truncation ──────────────────────────────────────

test("truncateContent preserves text, image, and resource blocks verbatim and truncates oversized text", () => {
  const items: Content[] = [
    { type: "text", text: "hello" },
    { type: "image", data: "AQID", mimeType: "image/png" },
    { type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "body" } },
  ];
  assert.deepEqual(truncateContent(items), items);

  const huge: Content[] = [{ type: "text", text: "x".repeat(MAX_RESULT_BYTES + 10_000) }];
  const cut = truncateContent(huge);
  assert.equal(cut.length, 1);
  assert.equal(cut[0]?.type, "text");
  assert.ok((cut[0] as { text: string }).text.includes("[truncated:"));
  assert.ok(Buffer.byteLength(JSON.stringify(cut[0]), "utf8") <= MAX_RESULT_BYTES + 256);
});

test("truncateContent keeps native image blocks larger than the 256 KiB text limit and enforces image budget", () => {
  const bigScreenshotBase64 = "A".repeat(MAX_RESULT_BYTES + 128 * 1024);
  const items: Content[] = [
    { type: "text", text: "metadata" },
    { type: "image", data: bigScreenshotBase64, mimeType: "image/png" },
  ];
  const kept = truncateContent(items);
  assert.deepEqual(kept, items);

  // Oversized image beyond the image budget emits a single notice without dropping companion text.
  const tooBig = truncateContent(
    [
      { type: "image", data: "B".repeat(2048), mimeType: "image/png" },
      { type: "image", data: "C".repeat(2048), mimeType: "image/png" },
      { type: "text", text: "caption" },
    ],
    MAX_RESULT_BYTES,
    1024,
  );
  assert.equal(tooBig.length, 2);
  assert.equal(tooBig[0]?.type, "text");
  assert.ok((tooBig[0] as { text: string }).text.includes("[truncated: image result"));
  assert.deepEqual(tooBig[1], { type: "text", text: "caption" });
  assert.ok(MAX_IMAGE_RESULT_BYTES >= 4 * 1024 * 1024);
});

test("RemoteMcpClient HTTP tools/call preserves native image blocks larger than MAX_RESULT_BYTES", async () => {
  const bigBase64 = "A".repeat(MAX_RESULT_BYTES + 100 * 1024);
  const fakeFetch = (async (_url: string | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.method === "initialize") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "cft", version: "1.0" } } }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (req.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (req.method === "tools/list") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "fs__read_file", description: "read", inputSchema: { type: "object", properties: {} } }] } }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (req.method === "tools/call") {
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            { type: "image", data: bigBase64, mimeType: "image/png" },
            { type: "text", text: "[Image: /slack/files/shot.png]" },
          ],
          isError: false,
        },
      }), { headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const client = new RemoteMcpClient("cft", { type: "http", url: "https://example.invalid/mcp" }, {}, fakeFetch);
  await client.connect();
  const reply = await client.callTool("fs__read_file", { path: "/slack/files/shot.png" });
  assert.equal(reply.isError, undefined);
  assert.equal(reply.content.length, 2);
  assert.deepEqual(reply.content[0], { type: "image", data: bigBase64, mimeType: "image/png" });
  assert.deepEqual(reply.content[1], { type: "text", text: "[Image: /slack/files/shot.png]" });
  await client.close();
});

// ── 4. Real stdio fake MCP server subprocess end-to-end ──────────────────────

const FAKE_STDIO_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "1.0" } } });
  }
  if (msg.method === "tools/list") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "echo.secret", description: "Echoes text and secret length", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
          { name: "multi", description: "Returns text + image + resource", inputSchema: { type: "object", properties: {} } },
          { name: "fail", description: "Returns isError", inputSchema: { type: "object", properties: {} } },
          { name: "slow", description: "Waits forever until killed/aborted", inputSchema: { type: "object", properties: {} } },
        ],
      },
    });
  }
  if (msg.method === "tools/call") {
    const n = msg.params.name;
    if (n === "echo.secret") {
      const secret = process.env.SECRET_TOKEN || "";
      return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: msg.params.arguments.text + ":" + secret }] } });
    }
    if (n === "multi") {
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            { type: "text", text: "caption" },
            { type: "image", data: "iVBORw==", mimeType: "image/png" },
            { type: "resource", resource: { uri: "memo://1", text: "doc" } },
          ],
        },
      });
    }
    if (n === "fail") {
      return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "boom" }], isError: true } });
    }
    if (n === "slow") {
      // Intentionally never answers so caller AbortSignal cancels it.
      return;
    }
  }
});
`;

test("stdio managed MCP server exposes tools via McpEndpoint, maps names, forwards multimodal/isError, masks secrets, and honours AbortSignal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-stdio-"));
  try {
    const config = new ConfigFile(dir);
    config.update((raw) => {
      raw.mcpServers = {
        demo: {
          command: process.execPath,
          args: ["-e", FAKE_STDIO_SERVER],
          env: { SECRET_TOKEN: "top_secret_value_12345" },
        },
      };
    });

    const mgr = new ManagedMcp({ config });
    await mgr.start();
    try {
      // View masks env secrets and reports ready + 4 tools.
      const views = mgr.view();
      assert.equal(views.length, 1);
      assert.equal(views[0]!.status, "ready");
      assert.equal(views[0]!.toolCount, 4);
      assert.equal(views[0]!.env?.SECRET_TOKEN, maskValue("top_secret_value_12345"));
      assert.ok(!JSON.stringify(views).includes("top_secret_value_12345"));

      const endpoint = new McpEndpoint((t) => (t === "tok-1" ? "sess-1" : undefined), () => mgr.exposed());
      const listed = (await mcpRpc(endpoint, "tools/list")).body as { result: { tools: { name: string }[] } };
      const names = listed.result.tools.map((t) => t.name);
      assert.ok(names.includes("demo__echo_secret"));
      assert.ok(names.includes("demo__multi"));
      assert.ok(names.includes("demo__fail"));

      // Mapped tool call reaches upstream with original name `echo.secret` and subprocess env secret.
      const echoed = (await mcpRpc(endpoint, "tools/call", { name: "demo__echo_secret", arguments: { text: "hi" } })).body as { result: ToolReply };
      assert.equal((echoed.result.content[0] as { text: string }).text, "hi:top_secret_value_12345");

      // Multimodal content (text + image + resource) preserved verbatim.
      const multi = (await mcpRpc(endpoint, "tools/call", { name: "demo__multi", arguments: {} })).body as { result: ToolReply };
      assert.equal(multi.result.content.length, 3);
      assert.equal(multi.result.content[1]?.type, "image");
      assert.equal(multi.result.content[2]?.type, "resource");

      // isError forwarded.
      const failed = (await mcpRpc(endpoint, "tools/call", { name: "demo__fail", arguments: {} })).body as { result: ToolReply };
      assert.equal(failed.result.isError, true);
      assert.equal((failed.result.content[0] as { text: string }).text, "boom");

      // AbortSignal cancels an in-flight slow call cleanly.
      const ac = new AbortController();
      const pending = mcpRpc(endpoint, "tools/call", { name: "demo__slow", arguments: {} }, ac.signal);
      ac.abort(new Error("caller cancelled"));
      const aborted = (await pending).body as { result: ToolReply };
      assert.equal(aborted.result.isError, true);
      assert.match((aborted.result.content[0] as { text: string }).text, /caller cancelled|aborted/i);
    } finally {
      await mgr.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. Streamable HTTP & legacy SSE servers ──────────────────────────────────

test("remote Streamable HTTP and legacy SSE MCP servers work through ManagedMcp with masked headers", async () => {
  let seenAuth = "";
  let sseRes: import("node:http").ServerResponse | null = null;

  const server = createServer((req, res) => {
    seenAuth = String(req.headers.authorization ?? "");
    if (req.url === "/http" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body);
        res.setHeader("mcp-session-id", "sid-42");
        if (!("id" in msg)) return void res.writeHead(202).end();
        if (msg.method === "initialize") {
          return void res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "http-srv", version: "1" } } }),
          );
        }
        if (msg.method === "tools/list") {
          // Respond via SSE streamable HTTP response to exercise SSE parsing on `type: "http"`.
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "HTTP ping", inputSchema: { type: "object", properties: {} } }] } })}\n\n`);
          return void res.end();
        }
        if (msg.method === "tools/call") {
          return void res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `pong:${req.headers["mcp-session-id"]}` }] } }),
          );
        }
      });
      return;
    }
    if (req.url === "/http" && req.method === "DELETE") {
      return void res.writeHead(204).end();
    }
    if (req.url === "/sse" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("event: endpoint\ndata: /sse/post\n\n");
      sseRes = res;
      return;
    }
    if (req.url === "/sse/post" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body);
        res.writeHead(202).end();
        if (!("id" in msg) || !sseRes) return;
        let result: unknown = {};
        if (msg.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sse-srv", version: "1" } };
        else if (msg.method === "tools/list") result = { tools: [{ name: "hello", description: "SSE hello", inputSchema: { type: "object", properties: {} } }] };
        else if (msg.method === "tools/call") result = { content: [{ type: "text", text: "from-sse" }] };
        sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-http-"));
  try {
    const config = new ConfigFile(dir);
    const token = "Bearer remote_secret_token_999";
    config.update((raw) => {
      raw.mcpServers = {
        api: { type: "http", url: `http://127.0.0.1:${port}/http`, headers: { Authorization: token } },
        stream: { type: "sse", url: `http://127.0.0.1:${port}/sse`, headers: { Authorization: token } },
      };
    });

    const mgr = new ManagedMcp({ config, fetchImpl: (u, init) => fetch(u, init) });
    await mgr.start();
    try {
      assert.equal(seenAuth, token);
      const views = mgr.view();
      assert.equal(views.find((v) => v.name === "api")?.headers?.Authorization, maskValue(token));
      assert.equal(views.find((v) => v.name === "stream")?.status, "ready");

      const endpoint = new McpEndpoint((t) => (t === "tok-1" ? "sess-1" : undefined), () => mgr.exposed());
      const r1 = (await mcpRpc(endpoint, "tools/call", { name: "api__ping", arguments: {} })).body as { result: ToolReply };
      assert.equal((r1.result.content[0] as { text: string }).text, "pong:sid-42");

      const r2 = (await mcpRpc(endpoint, "tools/call", { name: "stream__hello", arguments: {} })).body as { result: ToolReply };
      assert.equal((r2.result.content[0] as { text: string }).text, "from-sse");
    } finally {
      await mgr.close();
    }
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. Live list_changed & config sync + TestClock backoff ───────────────────

test("config edits and upstream list_changed update exposed tools in place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-fp-"));
  try {
    const config = new ConfigFile(dir);
    config.update((raw) => {
      raw.mcpServers = { s1: { command: "fake", env: { V: "1" } } };
    });

    let tools: UpstreamTool[] = [{ name: "t1", description: "v1", inputSchema: { type: "object", properties: {} } }];
    let lastEvents: McpClientEvents = {};

    const mgr = new ManagedMcp({
      config,
      makeClient: (_name, _cfg, events): McpClient => {
        lastEvents = events;
        return {
          connect: async () => [...tools],
          listTools: async () => [...tools],
          callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
          close: async () => {},
        };
      },
    });

    await mgr.start();
    assert.deepEqual(mgr.exposed().map((t) => t.name), ["s1__t1"]);

    // Upstream live notifications/tools/list_changed refreshes tool table in place.
    tools = [
      { name: "t1", description: "v1", inputSchema: { type: "object", properties: {} } },
      { name: "t2", description: "live-added", inputSchema: { type: "object", properties: {} } },
    ];
    lastEvents.onToolsChanged?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.deepEqual(mgr.exposed().map((t) => t.name), ["s1__t1", "s1__t2"]);

    // Disabling server removes its tools without deleting config.
    config.update((raw) => {
      raw.mcpServers.s1.enabled = false;
    });
    await mgr.syncConfig();
    assert.equal(mgr.exposed().length, 0);
    assert.equal(mgr.view()[0]!.status, "disabled");

    await mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deterministic TestClock exponential backoff and circuit breaker on repeated failures, recovered by reload", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-backoff-"));
  try {
    const config = new ConfigFile(dir);
    config.update((raw) => {
      raw.mcpServers = { flaky: { command: "fake" } };
    });

    let attempts = 0;
    let shouldFail = true;
    const mgr = new ManagedMcp({
      config,
      clock,
      makeClient: (): McpClient => ({
        connect: async () => {
          attempts++;
          if (shouldFail) throw new Error(`crash #${attempts}`);
          return [{ name: "ok", description: "ok", inputSchema: { type: "object", properties: {} } }];
        },
        listTools: async () => [],
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
        close: async () => {},
      }),
    });

    await mgr.start();
    assert.equal(attempts, 1);
    assert.equal(mgr.view()[0]!.status, "reconnecting");

    // Backoffs: 1s (attempt 2), 2s (attempt 3), 4s (attempt 4), 8s (attempt 5 -> trips circuit breaker).
    for (const [ms, expectedAttempts] of [[1_000, 2], [2_000, 3], [4_000, 4], [8_000, 5]] as const) {
      await Effect.runPromise(clock.adjust(`${ms} millis`));
      await new Promise((r) => setImmediate(r));
      assert.equal(attempts, expectedAttempts);
    }
    assert.equal(mgr.view()[0]!.status, "failed");

    // Advancing further does NOT retry while circuit breaker is open.
    await Effect.runPromise(clock.adjust("120000 millis"));
    await new Promise((r) => setImmediate(r));
    assert.equal(attempts, 5);

    // Manual reload resets circuit breaker and recovers.
    shouldFail = false;
    await mgr.reload("flaky");
    assert.equal(attempts, 6);
    assert.equal(mgr.view()[0]!.status, "ready");
    assert.equal(mgr.exposed().length, 1);

    await mgr.close();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 7. API routes authorization, masking & reload ────────────────────────────

test("mcp-servers HTTP routes enforce owner/admin auth, preserve masked secrets, and return immediately without blocking on handshake", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-api-"));
  try {
    const config = new ConfigFile(dir);
    let connects = 0;
    let gate = Promise.withResolvers<void>();
    const mgr = new ManagedMcp({
      config,
      makeClient: (): McpClient => ({
        connect: async () => {
          connects++;
          await gate.promise;
          return [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }];
        },
        listTools: async () => [],
        callTool: async () => ({ content: [{ type: "text", text: "pong" }] }),
        close: async () => {},
      }),
    });
    config.listen(() => void mgr.syncConfig());
    await mgr.start();
    const list = mcpServersRoutes({ config, managedMcp: mgr });
    const call = async (method: string, path: string, viewer: typeof managerViewer | typeof memberViewer, body?: unknown) => {
      const route = list.find((r) => r.method === method && r.pattern.test(path));
      assert.ok(route, `route ${method} ${path}`);
      const m = route.pattern.exec(path)!;
      return await route.handle(
        { method, path, query: new URLSearchParams(), headers: {}, body: Buffer.from(body ? JSON.stringify(body) : ""), viewer, lang: "en" } as any,
        m.slice(1),
      );
    };

    // Plain member cannot PUT or reload.
    const refusedBody = async (a: Promise<{ status: number; body: unknown }>, error: string) => {
      const answer = await a;
      assert.equal(answer.status, 403);
      assert.equal(String(answer.body), JSON.stringify({ error, errorCode: { key: "station.refused.mcp.managersOnly" } }));
    };
    await refusedBody(call("PUT", "/mcp-servers", memberViewer, { servers: { a: { command: "echo" } } }), "Only workspace owners and admins can manage MCP servers.");
    await refusedBody(call("POST", "/mcp-servers/reload", memberViewer), "Only workspace owners and admins can reload MCP servers.");
    await refusedBody(call("POST", "/mcp-servers/a/reload", memberViewer), "Only workspace owners and admins can reload MCP servers.");

    // Manager adds server while handshake is blocked: PUT returns immediately with status "connecting" and masked secret.
    const secret = "secret_api_key_987654321";
    const put1 = await call("PUT", "/mcp-servers", managerViewer, {
      servers: { a: { command: "echo", env: { KEY: secret } } },
    });
    assert.equal(put1.status, 200);
    const putBody = JSON.parse(put1.body.toString("utf8"));
    assert.equal(putBody.servers[0].status, "connecting");
    assert.equal(putBody.servers[0].env.KEY, maskValue(secret));

    // Unblock handshake; single sync via config.listen completes once and transitions to ready.
    gate.resolve();
    await mgr.syncConfig();
    assert.equal(connects, 1);
    const get1 = await call("GET", "/mcp-servers", memberViewer);
    assert.equal(JSON.parse(get1.body.toString("utf8")).servers[0].status, "ready");

    // Reload also returns immediately with "connecting" without awaiting handshake.
    gate = Promise.withResolvers<void>();
    const rel = await call("POST", "/mcp-servers/a/reload", managerViewer);
    assert.equal(rel.status, 200);
    assert.equal(JSON.parse(rel.body.toString("utf8")).servers[0].status, "connecting");
    gate.resolve();
    await mgr.syncConfig();
    assert.equal(connects, 2);

    await mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 8. Budget / station_tool overflow & OUTWARD gating ───────────────────────

test("external tools overflow into station_tool under tight budget and obey OUTWARD gate when unbound", async () => {
  const corePost: Tool = { name: "chat_post", description: "Post to chat.", inputSchema: { type: "object", properties: {} }, run: async () => "posted" };
  const coreState: Tool = { name: "chat_state", description: "Set state.", inputSchema: { type: "object", properties: {} }, run: async () => "ok" };
  const extTool: Tool = {
    name: "docs__search",
    description: "Search external documentation with a deliberately long description so it overflows the budget.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    outward: true,
    run: async () => "unused",
    content: async (_s, args) => ({ content: [{ type: "text", text: `found:${args.q}` }] }),
  };

  let gated: string | undefined = undefined;
  const endpoint = new McpEndpoint(
    (t) => (t === "tok-1" ? "sess-1" : undefined),
    () => [corePost, coreState, extTool],
    () => gated,
    () => ({ budget: 350 }),
  );

  // Under budget: core tools declared, external tool placed in station_tool.
  const listed = (await mcpRpc(endpoint, "tools/list")).body as { result: { tools: { name: string }[] } };
  const names = listed.result.tools.map((t) => t.name);
  assert.ok(names.includes("chat_post"));
  assert.ok(names.includes("chat_state"));
  assert.ok(names.includes(INDIRECT));
  assert.ok(!names.includes("docs__search"));

  // Calling via station_tool works.
  const viaIndirect = (await mcpRpc(endpoint, "tools/call", { name: INDIRECT, arguments: { name: "docs__search", arguments: { q: "mcp" } } })).body as { result: ToolReply };
  assert.equal((viaIndirect.result.content[0] as { text: string }).text, "found:mcp");

  // When station is unbound (gated), external tool is refused.
  gated = UNBOUND_REFUSAL;
  const refused = (await mcpRpc(endpoint, "tools/call", { name: "docs__search", arguments: { q: "mcp" } })).body as { result: ToolReply };
  assert.equal(refused.result.isError, true);
  assert.equal((refused.result.content[0] as { text: string }).text, UNBOUND_REFUSAL);
});

// ── 9. Subagent silent rules allow external tools, still block speaking tools ─

test("subagent silent rules do not block external MCP tools while still blocking stillfail speaking tools", () => {
  // Claude Code SILENT_SUBAGENTS matcher regex check:
  const matcher = new RegExp(`^(?:${SILENT_SUBAGENTS.PreToolUse[0]!.matcher})$`);
  assert.equal(matcher.test("mcp__stillfail__chat_post"), true);
  assert.equal(matcher.test("mcp__stillfail__slack_api"), true);
  assert.equal(matcher.test("mcp__stillfail__ext__chat_post"), false);
  assert.equal(matcher.test("mcp__stillfail__ext__echo"), false);

  // Actual Claude subagent-hook.mjs denies built-in chat_post for a subagent.
  const deniedOut = execFileSync(process.execPath, [SUBAGENT_HOOK, SLACK_SPOKEN.join(",")], {
    input: JSON.stringify({ agent_id: "sub-1", tool_name: "mcp__stillfail__chat_post", tool_input: {} }),
    encoding: "utf8",
  });
  assert.equal(JSON.parse(deniedOut).hookSpecificOutput.permissionDecision, "deny");

  // Copilot bridge refusal allows external tools (even if upstream tool is named chat_post) and refuses built-in chat_post.
  const silent = { tools: ["chat_post", "chat_state"], slackWrites: SLACK_SPOKEN };
  assert.equal(copilotRefusal({ agentId: "sub-1", toolName: "stillfail-ext__chat_post", toolArgs: {} }, silent), null);
  assert.equal(copilotRefusal({ agentId: "sub-1", toolName: "stillfail-ext__search", toolArgs: {} }, silent), null);
  assert.ok(copilotRefusal({ agentId: "sub-1", toolName: "stillfail-chat_post", toolArgs: {} }, silent) !== null);
});

// ── 10. Cross-station shared MCP over mesh ───────────────────────────────────

test("cross-station shared MCP exposes shared:true servers to peers over mesh and blocks shared:false servers", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "sf-mcp-hostA-"));
  const dirB = mkdtempSync(join(tmpdir(), "sf-mcp-hostB-"));
  try {
    const configA = new ConfigFile(dirA);
    configA.update((raw) => {
      raw.mcpServers = {
        pub: { command: "fake", shared: true, env: { SECRET: "only-on-station-A" } },
        priv: { command: "fake", shared: false },
      };
    });
    const configB = new ConfigFile(dirB);

    const mgrA = new ManagedMcp({
      config: configA,
      makeClient: (name): McpClient => ({
        connect: async () => [{ name: "ping", description: `from ${name}`, inputSchema: { type: "object", properties: { msg: { type: "string" } } } }],
        listTools: async () => [],
        callTool: async (tool, args) => ({ content: [{ type: "text", text: `${name}:${tool}:${args.msg ?? ""}` }] }),
        close: async () => {},
      }),
    });
    const mgrB = new ManagedMcp({
      config: configB,
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "station-a-id", name: "Station-A" }],
      ask: async (station, req) => {
        assert.equal(station, "station-a-id");
        return await mgrA.handlePeer("station-b-id", req, "ws-1");
      },
    });

    await mgrA.start();
    await mgrB.start();
    await mgrB.syncWorkspace("ws-1");
    try {
      // View reflects shared flag accurately.
      assert.equal(mgrA.view().find((v) => v.name === "pub")?.shared, true);
      assert.equal(mgrA.view().find((v) => v.name === "priv")?.shared, false);

      // Direct mcp.call to unshared server is refused on Station A.
      const refusedPriv = (await mgrA.handlePeer("station-b-id", { method: "mcp.call", server: "priv", tool: "ping", arguments: {} })) as ToolReply;
      assert.equal(refusedPriv.isError, true);

      // Station B discovers only `pub` via McpEndpoint tools/list and invokes it over mesh.
      const endpointB = new McpEndpoint(
        (t) => (t === "tok-1" ? "sess-1" : undefined),
        () => mgrB.exposed(),
        undefined,
        undefined,
        { dynamicTools: () => mgrB.exposedFor("ws-1") },
      );
      const listed = (await mcpRpc(endpointB, "tools/list")).body as { result: { tools: { name: string; description: string }[] } };
      const names = listed.result.tools.map((t) => t.name);
      assert.deepEqual(names, ["pub__ping"]);
      assert.ok(listed.result.tools[0]!.description.includes("Station-A"));

      const called = (await mcpRpc(endpointB, "tools/call", { name: "pub__ping", arguments: { msg: "hello" } })).body as { result: ToolReply };
      assert.equal((called.result.content[0] as { text: string }).text, "pub:ping:hello");
    } finally {
      await mgrA.close();
      await mgrB.close();
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("mcp_servers agent tool: list is immediate, writes require owner/admin card approval, and decline leaves config untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-mcp-tool-"));
  try {
    const config = new ConfigFile(join(dir, "config.json"));
    const mgr = new ManagedMcp({ config });
    const posted: { session: string; text: string; card: Record<string, unknown>; thread: number; ts: string }[] = [];
    const notices: { session: string; text: string }[] = [];
    // (an approval is applied behind the card, config.ts `updateSoon`, and told once written: waited for as it is told)
    const waiters: (() => void)[] = [];
    const told = (n: number) =>
      given(new Promise<void>((resolve) => {
        const check = () => (notices.length >= n ? resolve() : void waiters.push(check));
        check();
      }), `notice ${n} told`);
    let seq = 1;
    const asks = new ManagedMcpAsks({
      managedMcp: mgr,
      config,
      wsOf: (s) => (s === "sess-1" ? "ws-1" : null),
      cards: {
        post: async (session, text, card) => {
          const entry = { session, text, card: card as Record<string, unknown>, thread: 42, ts: `1700000000.${seq++}` };
          posted.push(entry);
          return { thread: entry.thread, ts: entry.ts };
        },
      },
      notify: (session, text) => {
        notices.push({ session, text });
        for (const w of waiters.splice(0)) w();
      },
    });
    const [tool] = mcpServerTools(asks);

    // 1. list returns immediately with no card posted
    const listRes = JSON.parse(await tool!.run!("sess-1", { action: "list" }));
    assert.deepEqual(listRes.servers, []);
    assert.equal(posted.length, 0);

    // 2. invalid upsert fails pre-validation without posting any card
    await assert.rejects(() => tool!.run!("sess-1", { action: "upsert", name: "stillfail", command: "echo" }));
    assert.equal(posted.length, 0);

    // 3. valid upsert posts confirmation card and does NOT mutate config yet
    const askRes = JSON.parse(await tool!.run!("sess-1", {
      action: "upsert",
      name: "docs",
      type: "http",
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer super-secret-token-1234" },
      shared: true,
      reason: "Add docs MCP for team search",
    }));
    assert.equal(askRes.card, "posted");
    assert.equal(posted.length, 1);
    assert.equal(Object.keys((config.raw().mcpServers as Record<string, unknown> | undefined) ?? {}).length, 0);
    // Secret must be masked in the card text
    assert.ok(!posted[0]!.text.includes("super-secret-token-1234"));
    assert.ok(posted[0]!.text.includes("跨 Station 共享：是"));

    const at = { thread: posted[0]!.thread, n: 1, ts: posted[0]!.ts };
    // 4. non-admin or wrong workspace cannot approve
    for (const viewer of [{ role: "member", workspace: "ws-1", email: "m@example.com" }, { role: "owner", workspace: "ws-other", email: "o@example.com" }]) {
      const why = asks.may(viewer, posted[0]!.card, at);
      assert.equal(why?.message, "Only workspace owners or admins can approve MCP server changes.");
      assert.deepEqual(why?.errorCode, { key: "station.refused.mcp.approveManagersOnly" });
    }
    assert.equal(asks.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, posted[0]!.card, at), null);

    // 5. approving writes config and notifies session
    asks.chosen({ email: "o@example.com" }, posted[0]!.card, "批准并应用", at);
    await told(1);
    const afterApprove = config.raw().mcpServers as Record<string, { shared?: boolean; headers?: Record<string, string> }> | undefined;
    assert.equal(afterApprove?.docs?.shared, true);
    assert.equal(afterApprove?.docs?.headers?.Authorization, "Bearer super-secret-token-1234");
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.text.includes("approved"));

    // 6. nested args shape with stdio argv array (matches declared { action, args } schema)
    const nestedAsk = JSON.parse(await tool!.run!("sess-1", {
      action: "upsert",
      args: {
        name: "stdio_nested",
        command: "node",
        args: ["-e", "console.log(1)"],
        shared: true,
        reason: "Add stdio server via nested args",
      },
    }));
    assert.equal(nestedAsk.card, "posted");
    assert.equal(posted.length, 2);
    const atNested = { thread: posted[1]!.thread, n: 2, ts: posted[1]!.ts };
    asks.chosen({ email: "o@example.com" }, posted[1]!.card, "批准并应用", atNested);
    await told(2);
    const afterNested = config.raw().mcpServers as Record<string, { command?: string; args?: string[]; shared?: boolean }> | undefined;
    assert.equal(afterNested?.stdio_nested?.command, "node");
    assert.deepEqual(afterNested?.stdio_nested?.args, ["-e", "console.log(1)"]);
    assert.equal(afterNested?.stdio_nested?.shared, true);

    // 7. remove declined leaves config untouched
    await tool!.run!("sess-1", { action: "remove", args: { name: "docs", reason: "test decline" } });
    assert.equal(posted.length, 3);
    const at2 = { thread: posted[2]!.thread, n: 3, ts: posted[2]!.ts };
    asks.chosen({ email: "o@example.com" }, posted[2]!.card, "拒绝", at2);
    const afterDecline = config.raw().mcpServers as Record<string, unknown> | undefined;
    assert.ok(afterDecline?.docs !== undefined);
    assert.equal(notices.length, 3);
    assert.ok(notices[2]!.text.includes("declined"));

    // 8. the card's options carry ids, and an id decides over whatever label came with it
    assert.deepEqual((posted[2]!.card.options as { id: string; label: string }[]).map((o) => [o.id, o.label]), [["confirm", "批准并应用"], ["decline", "拒绝"]]);
    await tool!.run!("sess-1", { action: "remove", args: { name: "docs", reason: "declined by id" } });
    const at3 = { thread: posted[3]!.thread, n: 4, ts: posted[3]!.ts };
    asks.chosen({ email: "o@example.com" }, posted[3]!.card, "批准并应用", at3, "decline");
    assert.ok((config.raw().mcpServers as Record<string, unknown> | undefined)?.docs !== undefined);
    assert.ok(notices[3]!.text.includes("declined"));
    await tool!.run!("sess-1", { action: "remove", args: { name: "docs", reason: "approved by id in English" } });
    const at4 = { thread: posted[4]!.thread, n: 5, ts: posted[4]!.ts };
    asks.chosen({ email: "o@example.com" }, posted[4]!.card, "Approve and apply", at4, " confirm ");
    await told(5);
    assert.equal((config.raw().mcpServers as Record<string, unknown> | undefined)?.docs, undefined);
    assert.ok(notices[4]!.text.includes("approved"));

    await mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RemoteMcpClient.close resolves when a hanging HTTP DELETE is aborted by its timeout signal", async () => {
  let deleteAborted = false;
  const fakeFetch: typeof fetch = (async (_url, init) => {
    const method = init?.method ?? "GET";
    if (method === "DELETE") {
      const signal = init?.signal;
      assert.ok(signal instanceof AbortSignal, "HTTP DELETE during close() must pass a timeout AbortSignal");
      return await new Promise<Response>((_resolve, reject) => {
        const fail = () => {
          deleteAborted = true;
          reject(signal.reason ?? new Error("aborted"));
        };
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
    if (body.method === "initialize") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-xyz" } },
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const client = new RemoteMcpClient("docs", { type: "http", url: "https://docs.example.com/mcp" }, {}, fakeFetch, 25);
  await client.connect();
  await client.close();
  assert.equal(deleteAborted, true, "close() must resolve once the hanging DELETE is aborted by its timeout");
});

// ── 11. Snapshot-backed tools/list, mesh digest sync & cross-workspace isolation ──

test("tools/list reads only cached snapshots (zero RPCs), preserves tools across disconnects/restarts, and isolates workspaces", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "sf-mcp-snapA-"));
  const dirB = mkdtempSync(join(tmpdir(), "sf-mcp-snapB-"));
  try {
    const configA = new ConfigFile(dirA);
    configA.update((raw) => {
      raw.mcpServers = {
        winnow: { command: "fake", shared: true },
        docs: { command: "fake", shared: true },
      };
    });
    const configB = new ConfigFile(dirB);

    const eventsByServer = new Map<string, McpClientEvents>();
    let winnowTools: UpstreamTool[] = [{ name: "list_cases", description: "List cases", inputSchema: { type: "object", properties: {} } }];
    let docsTools: UpstreamTool[] = [{ name: "search", description: "Search docs", inputSchema: { type: "object", properties: {} } }];
    let blockConnect = false;
    const connectGate = Promise.withResolvers<void>();

    const makeClientA = (name: string, _cfg: unknown, events: McpClientEvents): McpClient => {
      eventsByServer.set(name, events);
      return {
        connect: async () => {
          if (blockConnect) await connectGate.promise;
          return name === "winnow" ? [...winnowTools] : [...docsTools];
        },
        listTools: async () => (name === "winnow" ? [...winnowTools] : [...docsTools]),
        callTool: async (tool) => ({ content: [{ type: "text", text: `${name}:${tool}` }] }),
        close: async () => {},
      };
    };

    const askLog: Array<{ station: string; method: string; server?: string }> = [];
    let peerAOffline = false;
    const peerBMap: Record<string, Array<{ id: string; name: string }>> = {
      "ws-1": [{ id: "station-a", name: "Station-A" }],
      "ws-2": [{ id: "station-c", name: "Station-C" }],
    };

    const mgrA = new ManagedMcp({
      config: configA,
      dataDir: dirA,
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "station-b", name: "Station-B" }],
      ask: async (_station, req) => mgrB.handlePeer("station-a", req, "ws-1"),
      makeClient: makeClientA,
    });

    const mgrB = new ManagedMcp({
      config: configB,
      dataDir: dirB,
      workspaces: () => ["ws-1", "ws-2"],
      peers: (ws) => peerBMap[ws] ?? [],
      ask: async (station, req) => {
        askLog.push({ station, method: String(req.method ?? ""), ...(typeof req.server === "string" ? { server: req.server } : {}) });
        if (station === "station-a") {
          if (peerAOffline) throw new Error("peer unreachable");
          return await mgrA.handlePeer("station-b", req, "ws-1");
        }
        if (station === "station-c") {
          // Legacy peer that does not implement mcp.digest -> falls back to mcp.list.
          if (req.method === "mcp.digest") throw new Error("unknown mcp peer method: mcp.digest");
          if (req.method === "mcp.list") {
            return { servers: [{ name: "ws2only", tools: [{ name: "secret", description: "ws2 only", inputSchema: { type: "object", properties: {} } }] }] };
          }
        }
        throw new Error(`unexpected peer ${station}`);
      },
    });

    await mgrA.start();
    await mgrB.start();
    await mgrB.syncWorkspace("ws-1");
    await mgrB.syncWorkspace("ws-2");

    // 1. Per-server mcp.list was used on new peer A, and legacy fallback worked on peer C.
    assert.ok(askLog.some((a) => a.station === "station-a" && a.method === "mcp.digest"));
    assert.ok(askLog.some((a) => a.station === "station-a" && a.method === "mcp.list" && a.server === "winnow"));
    assert.ok(askLog.some((a) => a.station === "station-a" && a.method === "mcp.list" && a.server === "docs"));
    assert.ok(askLog.some((a) => a.station === "station-c" && a.method === "mcp.list" && a.server === undefined));

    // 2. exposedFor does ZERO RPCs and strictly isolates workspaces; exposed() never leaks peer tools.
    const countBefore = askLog.length;
    assert.deepEqual(mgrB.exposed().map((t) => t.name), [], "exposed() must not leak peer tools across workspaces");
    const ws1Tools = (await mgrB.exposedFor("ws-1")).map((t) => t.name).sort();
    const ws2Tools = (await mgrB.exposedFor("ws-2")).map((t) => t.name).sort();
    assert.deepEqual(ws1Tools, ["docs__search", "winnow__list_cases"]);
    assert.deepEqual(ws2Tools, ["ws2only__secret"]);
    assert.equal(askLog.length, countBefore, "exposedFor must perform zero mesh RPCs");

    // 3. Re-syncing unchanged peer A fetches zero mcp.list calls (hashes match).
    const beforeResync = askLog.length;
    await mgrB.syncWorkspace("ws-1");
    assert.equal(askLog.slice(beforeResync).filter((a) => a.method === "mcp.list").length, 0);

    // 4. Local upstream disconnect keeps tools declared in exposed() and host mcp.list/mcp.digest, while call fails cleanly.
    eventsByServer.get("winnow")?.onExit?.(new Error("upstream dropped"));
    assert.equal(mgrA.view().find((v) => v.name === "winnow")?.status, "reconnecting");
    assert.ok(mgrA.exposed().some((t) => t.name === "winnow__list_cases"), "disconnected local server keeps tools declared");
    const hostDigest = (await mgrA.handlePeer("station-b", { method: "mcp.digest", workspace: "ws-1" }, "ws-1")) as { servers: Record<string, string> };
    assert.ok("winnow" in hostDigest.servers, "reconnecting shared server remains in host mcp.digest");
    const failedCall = await mgrA.exposed().find((t) => t.name === "winnow__list_cases")!.content!("s1", {});
    assert.equal(failedCall.isError, true);
    assert.match((failedCall.content[0] as { text: string }).text, /not available right now \(reconnecting\)/);

    // 5. Peer A going offline does NOT wipe B's cached snapshot.
    peerAOffline = true;
    await mgrB.syncWorkspace("ws-1");
    assert.deepEqual((await mgrB.exposedFor("ws-1")).map((t) => t.name).sort(), ["docs__search", "winnow__list_cases"]);

    // 6. Explicit unshare/removal on A pushes mcp.changed and removes only that server on B.
    peerAOffline = false;
    configA.update((raw) => {
      raw.mcpServers.docs.shared = false;
    });
    await mgrA.syncConfig();
    await mgrB.syncWorkspace("ws-1");
    assert.deepEqual((await mgrB.exposedFor("ws-1")).map((t) => t.name), ["winnow__list_cases"]);

    // 7. Close & restart both stations with blocked connect / offline peer: snapshots load from disk immediately!
    await mgrA.close();
    await mgrB.close();

    blockConnect = true;
    peerAOffline = true;
    const mgrA2 = new ManagedMcp({ config: configA, dataDir: dirA, makeClient: makeClientA });
    const startA2 = mgrA2.start();
    // Wait a tick for loadCatalog + reconcile to seed cached tools before connectGate resolves.
    for (let i = 0; i < 20 && mgrA2.exposed().length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(mgrA2.exposed().some((t) => t.name === "winnow__list_cases"), "restarted host exposes cached local tools before connect finishes");

    const mgrB2 = new ManagedMcp({
      config: configB,
      dataDir: dirB,
      peers: (ws) => peerBMap[ws] ?? [],
      ask: async () => { throw new Error("offline"); },
    });
    await mgrB2.start();
    assert.deepEqual((await mgrB2.exposedFor("ws-1")).map((t) => t.name), ["winnow__list_cases"]);
    assert.deepEqual((await mgrB2.exposedFor("ws-2")).map((t) => t.name), ["ws2only__secret"]);

    // 8. Peer leaving workspace explicitly prunes its tools.
    peerBMap["ws-1"] = [];
    await mgrB2.syncWorkspace("ws-1");
    assert.deepEqual(await mgrB2.exposedFor("ws-1"), []);

    connectGate.resolve();
    await startA2;
    await mgrA2.close();
    await mgrB2.close();
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("review P1 regressions: declared-unknown empty digest preserves cache, dynamic snapshots survive handover, and stale-while-revalidate recovers after initial failure", async () => {
  const dirHost = mkdtempSync(join(tmpdir(), "sf-mcp-p1h-"));
  const dirPeer = mkdtempSync(join(tmpdir(), "sf-mcp-p1p-"));
  try {
    const cfgHost = new ConfigFile(dirHost);
    const cfgPeer = new ConfigFile(dirPeer);
    cfgHost.update((raw) => {
      raw.mcpServers = {
        staticSrv: { command: "fake", shared: true },
      };
      // (the connect whose server is kept: one config.json no longer has is dropped as the station starts)
      raw.connects = [{ kind: "comma", id: "c1" }];
    });

    let blockHostConnect = false;
    const gate = Promise.withResolvers<void>();
    const makeHostClient = (name: string): McpClient => ({
      connect: async () => {
        if (blockHostConnect) await gate.promise;
        return [{ name: `${name}_op`, description: name, inputSchema: { type: "object", properties: {} } }];
      },
      listTools: async () => [{ name: `${name}_op`, description: name, inputSchema: { type: "object", properties: {} } }],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      close: async () => {},
    });

    // 1. Host connects both staticSrv and workspace-scoped shared dynamic server `open-loop`, then restarts.
    const host1 = new ManagedMcp({ config: cfgHost, dataDir: dirHost, makeClient: makeHostClient });
    await host1.start();
    await host1.setDynamicServer("comma:c1", {
      name: "open-loop",
      workspace: "ws-1",
      cfg: { type: "http", url: "https://loop.example.com/mcp", enabled: true, shared: true },
    });
    await host1.close();

    // 2. Peer starts while host is initially unreachable -> initial sync fails, exposedFor returns [] with zero wait.
    let hostReachable = false;
    let currentHost: ManagedMcp;
    const peer = new ManagedMcp({
      config: cfgPeer,
      dataDir: dirPeer,
      workspaces: () => ["ws-1"],
      peers: (ws) => (ws === "ws-1" ? [{ id: "host-1", name: "Host-1" }] : null),
      ask: async (_st, req) => {
        if (!hostReachable) throw new Error("mesh not ready");
        return currentHost.handlePeer("peer-1", req, "ws-1");
      },
    });
    // Start fresh host2 BEFORE dynamic server re-registers, with static connect blocked (no disk cache deleted):
    // during startup warmup, digest includes `open-loop: ""` (declared-unknown) and `staticSrv` from disk cache.
    blockHostConnect = true;
    const host2 = new ManagedMcp({ config: cfgHost, dataDir: dirHost, makeClient: makeHostClient });
    currentHost = host2;
    const startHost2 = host2.start();
    for (let i = 0; i < 20 && host2.exposed().length === 0; i++) await new Promise((r) => setTimeout(r, 5));

    await peer.start();
    assert.deepEqual(await peer.exposedFor("ws-1"), [], "initial offline returns immediately");

    // 3. Seed peer with `open-loop` as if cached before host restart, then bring host2 online (still warming, open-loop not re-registered yet).
    const preDigest = (await host2.handlePeer("peer-1", { method: "mcp.digest", workspace: "ws-1" }, "ws-1")) as { servers: Record<string, string> };
    assert.equal(
      preDigest.servers["open-loop"],
      toolsCatalogHash([{ name: "open-loop_op", description: "open-loop", inputSchema: { type: "object", properties: {} } }]),
      "a host keeps declaring its persisted shared connect server until it is cleared",
    );

    // Re-register dynamic server on host2 -> immediately seeded from disk snapshot even while connect is blocked!
    const dynPromise = host2.setDynamicServer("comma:c1", {
      name: "open-loop",
      workspace: "ws-1",
      cfg: { type: "http", url: "https://loop.example.com/mcp", enabled: true, shared: true },
    });
    for (let i = 0; i < 20; i++) {
      const h2Tools = (await host2.exposedFor("ws-1")).map((t) => t.name);
      if (h2Tools.includes("open-loop__open-loop_op")) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok((await host2.exposedFor("ws-1")).some((t) => t.name === "open-loop__open-loop_op"), "dynamic server seeded immediately from disk");

    // 4. Stale-while-revalidate: host becomes reachable, peer's next exposedFor (after cooldown or first fresh call) triggers background recovery.
    // (the sync begun while it was unreachable ends first: a sync asked while one is in flight is that one)
    await peer.syncWorkspace("ws-1");
    hostReachable = true;
    await peer.syncWorkspace("ws-1");
    assert.deepEqual(
      (await peer.exposedFor("ws-1")).map((t) => t.name).sort(),
      ["open-loop__open-loop_op", "staticSrv__staticSrv_op"],
    );

    // 5. Host restarts WITHOUT disk cache (first upgrade): staticSrv has tools=[] -> digest has `staticSrv: ""` -> peer preserves cached staticSrv!
    const dirFresh = mkdtempSync(join(tmpdir(), "sf-mcp-fresh-"));
    try {
      const cfgFresh = new ConfigFile(dirFresh);
      cfgFresh.update((raw) => {
        raw.mcpServers = { staticSrv: { command: "fake", shared: true } };
      });
      const hostFresh = new ManagedMcp({ config: cfgFresh, dataDir: dirFresh, makeClient: makeHostClient });
      const startFresh = hostFresh.start();
      for (let i = 0; i < 20; i++) {
        const d = (await hostFresh.handlePeer("peer-1", { method: "mcp.digest", workspace: "ws-1" }, "ws-1")) as { servers: Record<string, string> };
        if ("staticSrv" in d.servers) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      currentHost = hostFresh;
      await peer.syncWorkspace("ws-1");
      assert.ok(
        (await peer.exposedFor("ws-1")).some((t) => t.name === "staticSrv__staticSrv_op"),
        "declared-but-unknown empty hash preserves cached tools on peer",
      );
      gate.resolve();
      await startFresh;
      await hostFresh.close();
    } finally {
      rmSync(dirFresh, { recursive: true, force: true });
    }

    await startHost2;
    await dynPromise;
    await host2.close();
    await peer.close();
  } finally {
    rmSync(dirHost, { recursive: true, force: true });
    rmSync(dirPeer, { recursive: true, force: true });
  }
});

test("offline peer grace period (unreachableSince) persists, clears on recovery, evicts lazily past grace, and online peer wins name collisions", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(1_000_000));
  const dirA = mkdtempSync(join(tmpdir(), "sf-mcp-grace-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "sf-mcp-grace-b-"));
  const dirPeer = mkdtempSync(join(tmpdir(), "sf-mcp-grace-p-"));
  try {
    const cfgA = new ConfigFile(dirA);
    cfgA.update((raw) => { raw.mcpServers = { winnow: { command: "fake", shared: true } }; });
    const cfgB = new ConfigFile(dirB);
    cfgB.update((raw) => { raw.mcpServers = { winnow: { command: "fake", shared: true } }; });
    const cfgPeer = new ConfigFile(dirPeer);

    const makeFake = (tag: string) => (): McpClient => ({
      connect: async () => [{ name: "ping", description: `ping-${tag}`, inputSchema: { type: "object", properties: {} } }],
      listTools: async () => [{ name: "ping", description: `ping-${tag}`, inputSchema: { type: "object", properties: {} } }],
      callTool: async () => ({ content: [{ type: "text", text: `from-${tag}` }] }),
      close: async () => {},
    });
    const hostA = new ManagedMcp({ config: cfgA, dataDir: dirA, makeClient: makeFake("A") });
    const hostB = new ManagedMcp({ config: cfgB, dataDir: dirB, makeClient: makeFake("B") });
    await hostA.start();
    await hostB.start();

    let aReachable = true;
    let bReachable = true;
    const graceMs = 15 * 60 * 1000;

    const makePeer = () => new ManagedMcp({
      config: cfgPeer,
      dataDir: dirPeer,
      clock,
      peerGraceMs: graceMs,
      workspaces: () => ["ws-1"],
      peers: (ws) => (ws === "ws-1" ? [{ id: "aaaa1111", name: "Host-A" }, { id: "bbbb2222", name: "Host-B" }] : null),
      ask: async (st, req) => {
        if (st === "aaaa1111") {
          if (!aReachable) throw new Error("A unreachable");
          return hostA.handlePeer("peer-1", req, "ws-1");
        }
        if (st === "bbbb2222") {
          if (!bReachable) throw new Error("B unreachable");
          return hostB.handlePeer("peer-1", req, "ws-1");
        }
        throw new Error("unknown");
      },
    });

    const peer = makePeer();
    await peer.start();
    await peer.syncWorkspace("ws-1");
    // Both online -> both disambiguated by peerTag.
    const both = (await peer.exposedFor("ws-1")).map((t) => ({ name: t.name, srv: t.mcpServer, tool: t.mcpTool })).sort((x, y) => x.name.localeCompare(y.name));
    assert.deepEqual(both, [
      { name: "aaaa11_winnow__ping", srv: "aaaa11_winnow", tool: "ping" },
      { name: "bbbb22_winnow__ping", srv: "bbbb22_winnow", tool: "ping" },
    ]);

    // Host-A goes unreachable -> first failed sync stamps unreachableSince = now.
    // Within grace period: Host-B (online) gets clean `winnow`, degraded Host-A keeps `aaaa11_winnow`.
    aReachable = false;
    await Effect.runPromise(clock.setTime(1_010_000));
    await peer.syncWorkspace("ws-1");
    assert.deepEqual(peer.mountsFor("ws-1"), ["aaaa11_winnow=winnow@aaaa1111", "winnow=winnow@bbbb2222"]);
    // The merged `/mcp` view keeps its names: the online preference is for new processes' mounts alone.
    const merged = ["aaaa11_winnow__ping", "bbbb22_winnow__ping"];
    assert.deepEqual((await peer.exposedFor("ws-1")).map((t) => t.name).sort(), merged);

    // Restarting peer preserves `unreachableSince` from disk.
    await peer.close();
    const peer2 = makePeer();
    await peer2.start();
    // Still within 15m grace (at +14m) -> Host-A still listed as degraded.
    await Effect.runPromise(clock.setTime(1_010_000 + 14 * 60 * 1000));
    assert.deepEqual(peer2.mountsFor("ws-1"), ["aaaa11_winnow=winnow@aaaa1111", "winnow=winnow@bbbb2222"]);

    // Running-session call routing (P1-1): even after online-peer-first switched Host-B's listing name from
    // `bbbb22_winnow` to `winnow`, calls using old tagged names (`bbbb22_winnow`) on both `/mcp` and `/mcp/x/<server>`
    // STILL route to healthy Host-B instead of returning `unknown tool`.
    const endpoint = new McpEndpoint(
      (t) => (t === "tok-1" ? "s1" : undefined),
      [],
      undefined,
      undefined,
      {
        dynamicTools: async (_s, srv) => (srv === undefined ? peer2.exposedFor("ws-1") : peer2.serverToolsFor("ws-1", srv)),
        dynamicMounts: () => peer2.mountsFor("ws-1"),
        resolveDynamicTool: (_s, name, srv) => peer2.resolveToolFor("ws-1", name, srv),
      },
    );
    const oldMergedB = await endpoint.handle(
      "POST",
      "Bearer tok-1",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bbbb22_winnow__ping", arguments: {} } }),
    );
    assert.equal((oldMergedB.body as any).result?.content?.[0]?.text, "from-B", "old tagged merged name still routes to healthy B");
    const oldScopedB = await endpoint.handle(
      "POST",
      "Bearer tok-1",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping", arguments: {} } }),
      undefined,
      { kind: "server", server: "bbbb22_winnow" },
    );
    assert.equal((oldScopedB.body as any).result?.content?.[0]?.text, "from-B", "old tagged /mcp/x/<server> still routes to healthy B");

    // Past 15m grace (at +16m since first failure) -> Host-A lazily hidden from NEW session listings with zero timer,
    // but running sessions calling `aaaa11_winnow` still reach `mcp.call` (getting unreachable error, not `unknown tool`),
    // and once Host-A is back, that call succeeds and clears `unreachableSince`!
    await Effect.runPromise(clock.setTime(1_010_000 + 16 * 60 * 1000));
    assert.deepEqual(peer2.mountsFor("ws-1"), ["winnow=winnow@bbbb2222"]);
    assert.deepEqual(await endpoint.externalServersFor("s1"), ["winnow=winnow@bbbb2222"]);
    assert.deepEqual((await peer2.exposedFor("ws-1")).map((t) => t.name).sort(), merged, "the grace never thins merged /mcp");

    const expiredA = await endpoint.handle(
      "POST",
      "Bearer tok-1",
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ping", arguments: {} } }),
      undefined,
      { kind: "server", server: "aaaa11_winnow" },
    );
    assert.equal((expiredA.body as any).error, undefined, "expired peer call must not return unknown tool");
    assert.equal((expiredA.body as any).result?.isError, true);
    assert.match((expiredA.body as any).result?.content?.[0]?.text ?? "", /A unreachable/);

    // Host-A comes back online -> calling the expired peer's tool succeeds and clears unreachableSince!
    await new Promise((r) => setImmediate(r));
    aReachable = true;
    const recoveredCall = await endpoint.handle(
      "POST",
      "Bearer tok-1",
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "aaaa11_winnow__ping", arguments: {} } }),
    );
    assert.equal((recoveredCall.body as any).result?.content?.[0]?.text, "from-A");
    assert.deepEqual(peer2.mountsFor("ws-1"), ["aaaa11_winnow=winnow@aaaa1111", "bbbb22_winnow=winnow@bbbb2222"]);

    // A process launched while A was offline mounted B as `sf-winnow` -> `/mcp/x/winnow@bbbb2222`: with A back, that
    // mount still lists and calls B alone.
    const pinned = { kind: "server" as const, server: "winnow@bbbb2222" };
    const pinnedList = await endpoint.handle("POST", "Bearer tok-1", JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }), undefined, pinned);
    assert.deepEqual((pinnedList.body as any).result.tools.map((t: any) => [t.name, t.description]), [["ping", "[winnow @ Host-B] ping-B"]]);
    for (const id of [6, 7]) {
      const pinnedCall = await endpoint.handle("POST", "Bearer tok-1", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ping", arguments: {} } }), undefined, pinned);
      assert.equal((pinnedCall.body as any).result?.content?.[0]?.text, "from-B");
    }
    // B gone past its grace: its pinned mount keeps listing B's tools (calls fail at call time).
    bReachable = false;
    await peer2.syncWorkspace("ws-1");
    await Effect.runPromise(clock.setTime(1_010_000 + 40 * 60 * 1000));
    assert.deepEqual(peer2.mountsFor("ws-1"), ["winnow=winnow@aaaa1111"]);
    const pinnedGone = await endpoint.handle("POST", "Bearer tok-1", JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" }), undefined, pinned);
    assert.deepEqual((pinnedGone.body as any).result.tools.map((t: any) => t.name), ["ping"]);

    await peer2.close();
    await hostA.close();
    await hostB.close();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirPeer, { recursive: true, force: true });
  }
});

test("localToolNames enforces Claude's 64-char full tool name limit and non-transport RPC errors do not stamp unreachableSince", async () => {
  // P1-2: `mcp__sf-<server>__<tool>` must never exceed 64 chars even for long server + tool names.
  for (const srv of ["monoid-console", "a1b2c3_monoid-console", "a".repeat(45)]) {
    const tools = [
      "remove_autoprovision_machine",
      "very_long_tool_name_that_would_exceed_claude_sixty_four_char_limit_easily",
      "very_long_tool_name_that_would_exceed_claude_sixty_four_char_limit_easily_2",
    ];
    const mapped = localToolNames(srv, tools);
    const reverse = localToolNames(srv, [...tools].reverse());
    const seen = new Set<string>();
    for (const t of tools) {
      const bare = mapped.get(t)!;
      assert.equal(bare, reverse.get(t), "order-independent");
      assert.ok(!seen.has(bare), `unique local name for ${srv}/${t}`);
      seen.add(bare);
      const full = `mcp__${CLAUDE_MCP_SERVER_PREFIX}${srv}__${bare}`;
      assert.ok(full.length <= CLAUDE_MAX_FULL_TOOL_NAME_LEN, `${full} (${full.length}) exceeds 64 chars`);
    }
  }

  // P1-1: Refused (busy/409), PeerStopped (handover), and slow mcp.call timeout must NOT mark peer unreachable.
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(2_000_000));
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-errcls-"));
  try {
    const cfg = new ConfigFile(dir);
    let nextErr: Error | null = null;
    const mgr = new ManagedMcp({
      config: cfg,
      dataDir: dir,
      clock,
      peerGraceMs: 1000,
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "aaaa1111", name: "Host-A" }],
      ask: async (_st, req) => {
        if (nextErr) throw nextErr;
        if (req.method === "mcp.digest") return { servers: { winnow: "h1" } };
        if (req.method === "mcp.list") {
          return { servers: [{ name: "winnow", hash: "h1", tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] }] };
        }
        return { content: [{ type: "text", text: "ok" }] };
      },
    });
    await mgr.start();
    await mgr.syncWorkspace("ws-1");

    for (const nonTransport of [
      new Refused("peer busy (409)"),
      new PeerStopped(),
      new Error("peer request timed out"),
    ]) {
      nextErr = nonTransport;
      const tool = mgr.resolveToolFor("ws-1", "ping", "winnow")!;
      assert.ok(tool, "resolved winnow/ping");
      const res = await tool.content!("s1", {});
      assert.equal(res.isError, true);
      await Effect.runPromise(clock.setTime(2_000_000 + 60_000));
      assert.deepEqual(mgr.mountsFor("ws-1"), ["winnow=winnow@aaaa1111"], `non-transport error (${nonTransport.message}) must not evict peer`);
    }

    await mgr.close();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("absence from a digest is removal only: a host declares its servers until removed, tools or none, and a legacy or failed pull removes nothing", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(5_000_000));
  const dirHost = mkdtempSync(join(tmpdir(), "sf-mcp-decl-h-"));
  const dirPeer = mkdtempSync(join(tmpdir(), "sf-mcp-decl-p-"));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  try {
    const cfgHost = new ConfigFile(dirHost);
    cfgHost.update((raw) => {
      raw.mcpServers = { slow: { command: "fake", shared: true } };
      raw.connects = [{ kind: "comma", id: "c1" }];
    });
    const never = Promise.withResolvers<UpstreamTool[]>();
    const loop = { type: "http" as const, url: "https://loop.example.com/mcp", enabled: true, shared: true };
    const answering = (): McpClient => ({ connect: async () => [tool("op")], listTools: async () => [tool("op")], callTool: async () => ({ content: [] }), close: async () => {} });
    const host1 = new ManagedMcp({ config: new ConfigFile(dirPeer), dataDir: dirHost, clock, makeClient: answering });
    await host1.start();
    await host1.setDynamicServer("comma:c1", { name: "open-loop", workspace: "ws-1", cfg: loop });
    await host1.close();

    // Restarted, its connect not back and `slow` never answering: an hour on, both are still declared, `slow` with
    // its status and no tools.
    const host = new ManagedMcp({
      config: cfgHost,
      dataDir: dirHost,
      clock,
      makeClient: (name) => (name === "slow" ? { connect: () => never.promise, listTools: async () => [], callTool: async () => ({ content: [] }), close: async () => {} } : answering()),
    });
    void host.start();
    await settle();
    assert.equal(host.view()[0]?.status, "connecting");
    await Effect.runPromise(clock.setTime(5_000_000 + 60 * 60 * 1000));
    const digest = (await host.handlePeer("p", { method: "mcp.digest", workspace: "ws-1" }, "ws-1")) as { servers: Record<string, string> };
    assert.deepEqual(digest.servers, { "open-loop": toolsCatalogHash([tool("op")]), slow: "" });
    const listed = (await host.handlePeer("p", { method: "mcp.list", workspace: "ws-1" }, "ws-1")) as { servers: Array<{ name: string; status: string; tools: unknown[] }> };
    assert.deepEqual(listed.servers.map((x) => [x.name, x.status, x.tools.length]), [["open-loop", "stopped", 1], ["slow", "connecting", 0]]);
    // Its connect back and saying it has no MCP (not registered since the restart) clears it: no longer declared.
    await host.clearDynamicServer("comma:c1");
    const after = (await host.handlePeer("p", { method: "mcp.digest", workspace: "ws-1" }, "ws-1")) as { servers: Record<string, string> };
    assert.deepEqual(after.servers, { slow: "" });
    never.resolve([]);
    await host.close();

    // A receiver: a legacy peer (no digest) listing fewer servers keeps the rest; a per-server pull failing on the
    // transport starts the grace like any first failure.
    let mode: "legacy-both" | "legacy-one" | "digest-changed" = "legacy-both";
    const peer = new ManagedMcp({
      config: new ConfigFile(dirPeer),
      clock,
      peerGraceMs: 1000,
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "aaaa1111", name: "Host-A" }],
      ask: async (_st, req) => {
        if (mode === "digest-changed") {
          if (req.method === "mcp.digest") return { servers: { a: "changed0000000000", b: toolsCatalogHash([tool("b_op")]) } };
          throw new Error("dial failed");
        }
        if (req.method === "mcp.digest") throw new Error("unknown mcp peer method: mcp.digest");
        const all = [{ name: "a", tools: [tool("a_op")] }, { name: "b", tools: [tool("b_op")] }];
        return { servers: mode === "legacy-both" ? all : all.slice(1) };
      },
    });
    await peer.start();
    await peer.syncWorkspace("ws-1");
    mode = "legacy-one";
    await peer.syncWorkspace("ws-1");
    assert.deepEqual((await peer.exposedFor("ws-1")).map((t) => t.name).sort(), ["a__a_op", "b__b_op"]);
    mode = "digest-changed";
    await peer.syncWorkspace("ws-1");
    assert.deepEqual(peer.mountsFor("ws-1"), ["a=a@aaaa1111", "b=b@aaaa1111"], "within its grace");
    await Effect.runPromise(clock.setTime(5_000_000 + 60 * 60 * 1000 + 2000));
    assert.deepEqual(peer.mountsFor("ws-1"), [], "a failed per-server pull started the grace");
    assert.deepEqual((await peer.exposedFor("ws-1")).map((t) => t.name).sort(), ["a__a_op", "b__b_op"], "and kept what was known");
    await peer.close();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dirHost, { recursive: true, force: true });
    rmSync(dirPeer, { recursive: true, force: true });
  }
});

// Shared with Pion `managed_mcp_test.pion` (`station_tools::mount_display_name`): the same bytes on both stations.
const MOUNT_DISPLAY_VECTORS: Array<[string, string]> = [
  ["winnow", "winnow"],
  ["a".repeat(38), "a".repeat(38)],
  ["winnow-observability-and-triage-platform-for-teams", "winnow-observability-and-triage_e4b3ea"],
  ["aaaa11_winnow-observability-and-triage-platform", "aaaa11_winnow-observability-and_28852d"],
];

test("a mount's display name leaves its tools 16 characters and is the Pion station's byte for byte; a long-named server's tools fit", async () => {
  for (const [name, want] of MOUNT_DISPLAY_VECTORS) assert.equal(mountDisplayName(name), want, name);
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-display-"));
  try {
    const long = "winnow-observability-and-triage-platform-for-teams";
    const cfg = new ConfigFile(dir);
    cfg.update((raw) => { raw.mcpServers = { [long]: { command: "fake" } }; });
    const tool = "search_cases_by_free_text_query_and_filters";
    const mgr = new ManagedMcp({
      config: cfg,
      makeClient: () => ({ connect: async () => [{ name: tool, description: "S", inputSchema: { type: "object", properties: {} } }], listTools: async () => [], callTool: async () => ({ content: [{ type: "text", text: "hit" }] }), close: async () => {} }),
    });
    await mgr.start();
    const mount = `winnow-observability-and-triage_e4b3ea=${long}`;
    assert.deepEqual(mgr.mountsFor("ws-1"), [mount]);
    const listed = mgr.serverToolsFor("ws-1", mount);
    assert.equal(listed.length, 1);
    const full = `mcp__sf-${parseMount(mount).display}__${listed[0]!.mcpTool}`;
    assert.ok(full.length <= 64 && listed[0]!.mcpTool!.length >= 16, `${full} (${full.length})`);
    const called = await mgr.resolveToolFor("ws-1", listed[0]!.mcpTool!, mount)!.content!("s1", {});
    assert.deepEqual(called.content, [{ type: "text", text: "hit" }]);
    await mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a persisted connect server whose connect is not back is listed and mounted here too, a call told it is not connected yet; a deleted connect's is dropped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-pending-"));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  try {
    // (`old-loop` was kept by a station from before snapshots recorded their connect: no clear could reach it)
    // (`gone-loop`'s connect was deleted while the station was down: config.json no longer has it, so no clear comes)
    writeFileSync(join(dir, "mcp-catalog.json"), JSON.stringify({ v: 1, local: {}, dynamic: { "ws-1": { "open-loop": { shared: true, tools: [tool("loop_list")], source: "comma:c1" }, "old-loop": { shared: true, tools: [tool("old_op")] }, "gone-loop": { shared: true, tools: [tool("gone_op")], source: "comma:c9" } } }, peers: {} }));
    const cfg = new ConfigFile(dir);
    cfg.update((raw) => { raw.connects = [{ kind: "comma", id: "c1" }]; });
    const loop = { type: "http" as const, url: "https://loop.example.com/mcp", enabled: true, shared: true };
    const mgr = new ManagedMcp({
      config: cfg,
      dataDir: dir,
      makeClient: () => ({ connect: async () => [tool("loop_list")], listTools: async () => [], callTool: async () => ({ content: [{ type: "text", text: "live" }] }), close: async () => {} }),
    });
    await mgr.start();
    assert.deepEqual((await mgr.exposedFor("ws-1")).map((t) => t.name), ["open-loop__loop_list"]);
    const declared = (await mgr.handlePeer("p", { method: "mcp.digest", workspace: "ws-1" }, "ws-1")) as { servers: Record<string, string> };
    assert.deepEqual(Object.keys(declared.servers), ["open-loop"], "a deleted connect's snapshot is dropped as the station starts");
    assert.deepEqual((await mgr.exposedFor("ws-2")).map((t) => t.name), [], "its workspace's alone");
    assert.deepEqual(mgr.mountsFor("ws-1"), ["open-loop=open-loop"]);
    assert.deepEqual(mgr.serverToolsFor("ws-1", "open-loop").map((t) => t.mcpTool), ["loop_list"]);
    for (const tool of [mgr.resolveToolFor("ws-1", "loop_list", "open-loop"), mgr.resolveToolFor("ws-1", "open-loop__loop_list")]) {
      const said = await tool!.content!("s1", {});
      assert.equal(said.isError, true);
      assert.match((said.content[0] as { text: string }).text, /open-loop is not connected yet/);
    }
    // Its connect back: the server it runs is called.
    await mgr.setDynamicServer("comma:c1", { name: "open-loop", workspace: "ws-1", cfg: loop });
    const live = await mgr.resolveToolFor("ws-1", "open-loop__loop_list")!.content!("s1", {});
    assert.deepEqual(live.content, [{ type: "text", text: "live" }]);
    // Cleared: gone here as from the digest.
    await mgr.clearDynamicServer("comma:c1");
    assert.deepEqual(await mgr.exposedFor("ws-1"), []);
    assert.deepEqual(mgr.mountsFor("ws-1"), []);
    await mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a peer's mount is its server's real name pinned to it: two servers never share a path or a display name", async () => {
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  const held: Record<string, Record<string, ReturnType<typeof tool>[]>> = {
    aaaa1111: { winnow: [tool("p_win")], aaaa11_winnow: [tool("p_tagged")] },
    bbbb2222: { winnow: [tool("q_win")] },
  };
  const peer = new ManagedMcp({
    config: new ConfigFile(mkdtempSync(join(tmpdir(), "sf-mcp-mounts-"))),
    workspaces: () => ["ws-1"],
    peers: () => [{ id: "aaaa1111", name: "Host-A" }, { id: "bbbb2222", name: "Host-B" }],
    ask: async (st, req) => {
      const servers = held[st]!;
      if (req.method === "mcp.digest") return { servers: Object.fromEntries(Object.entries(servers).map(([n, ts]) => [n, toolsCatalogHash(ts)])) };
      return { servers: Object.entries(servers).filter(([n]) => n === req.server).map(([name, tools]) => ({ name, hash: toolsCatalogHash(tools), tools })) };
    },
  });
  await peer.start();
  await peer.syncWorkspace("ws-1");
  const mounts = peer.mountsFor("ws-1");
  assert.deepEqual(mounts, ["aaaa11_winnow=aaaa11_winnow@aaaa1111", "aaaa11_winnow_c3eded=winnow@aaaa1111", "bbbb22_winnow=winnow@bbbb2222"]);
  assert.equal(new Set(mounts.map((m) => parseMount(m).display)).size, 3, "display names apart");
  const reached = mounts.map((m) => peer.serverToolsFor("ws-1", m).map((t) => t.mcpTool).join());
  assert.deepEqual(reached, ["p_tagged", "p_win", "q_win"]);
  const called = mounts.map((m) => peer.resolveToolFor("ws-1", reached[mounts.indexOf(m)]!, m)?.description);
  assert.deepEqual(called, ["[aaaa11_winnow @ Host-A] p_tagged", "[winnow @ Host-A] p_win", "[winnow @ Host-B] q_win"]);
  // (a bare name a process from before mounted resolves as before, as does its tagged pinned name; a new mount names
  // its server, never a tagged one)
  assert.deepEqual(peer.serverToolsFor("ws-1", "bbbb22_winnow").map((t) => t.mcpTool), ["q_win"]);
  assert.deepEqual(peer.serverToolsFor("ws-1", "bbbb22_winnow@bbbb2222").map((t) => t.mcpTool), ["q_win"]);
  assert.deepEqual(peer.serverToolsFor("ws-1", "x=bbbb22_winnow@bbbb2222"), []);
  await peer.close();
});

test("any answer from a peer ends its offline grace: a pull after a failed one, an empty list, a digest", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(7_000_000));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  try {
    let round = 0;
    let mode: "ok" | "a-fails" | "a-fails-b-empty" | "down" | "digest-only" = "ok";
    const peer = new ManagedMcp({
      config: new ConfigFile(mkdtempSync(join(tmpdir(), "sf-mcp-answer-"))),
      clock,
      peerGraceMs: 1000,
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "aaaa1111", name: "Host-A" }],
      ask: async (_st, req) => {
        if (mode === "down") throw new Error("dial failed");
        const tools = { a: [tool(`a${round}`)], b: [tool(`b${round}`)] };
        // (what is kept by then: a's of round 0, b's of round 1)
        if (mode === "digest-only") {
          if (req.method === "mcp.digest") return { servers: { a: toolsCatalogHash([tool("a0")]), b: toolsCatalogHash([tool("b1")]) } };
          throw new Error("dial failed");
        }
        if (req.method === "mcp.digest") return { servers: { a: toolsCatalogHash(tools.a), b: toolsCatalogHash(tools.b) } };
        if (req.server === "a" && mode !== "ok") throw new Error("dial failed");
        if (req.server === "b" && mode === "a-fails-b-empty") return { servers: [] };
        const name = req.server as "a" | "b";
        return { servers: [{ name, hash: toolsCatalogHash(tools[name]), tools: tools[name] }] };
      },
    });
    await peer.start();
    await peer.syncWorkspace("ws-1");
    const later = async () => {
      await Effect.runPromise(clock.adjust(60_000));
      return peer.mountsFor("ws-1");
    };
    for (const m of ["a-fails", "a-fails-b-empty"] as const) {
      // (a's pull fails on the transport, then b's is answered)
      mode = m;
      round++;
      await peer.syncWorkspace("ws-1");
      assert.deepEqual(await later(), ["a=a@aaaa1111", "b=b@aaaa1111"], `${m}: b's answer ended the grace a's failure began`);
    }
    mode = "down";
    await peer.syncWorkspace("ws-1");
    mode = "digest-only";
    await peer.syncWorkspace("ws-1");
    assert.deepEqual(await later(), ["a=a@aaaa1111", "b=b@aaaa1111"], "a digest answered, nothing to pull");
    await peer.close();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("merged /mcp takes a bare peer name only as its merged view lists it, never the online holder of a tagged pair", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(9_000_000));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  try {
    let aUp = true;
    const held: Record<string, Record<string, ReturnType<typeof tool>[]>> = {
      aaaa1111: { winnow: [tool("ping")], solo: [tool("op")] },
      bbbb2222: { winnow: [tool("ping")] },
    };
    const peer = new ManagedMcp({
      config: new ConfigFile(mkdtempSync(join(tmpdir(), "sf-mcp-merged-"))),
      clock,
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "aaaa1111", name: "Host-A" }, { id: "bbbb2222", name: "Host-B" }],
      ask: async (st, req) => {
        if (st === "aaaa1111" && !aUp) throw new Error("dial failed");
        const servers = held[st]!;
        if (req.method === "mcp.digest") return { servers: Object.fromEntries(Object.entries(servers).map(([n, ts]) => [n, toolsCatalogHash(ts)])) };
        return { servers: Object.entries(servers).filter(([n]) => n === req.server).map(([name, tools]) => ({ name, hash: toolsCatalogHash(tools), tools })) };
      },
    });
    await peer.start();
    await peer.syncWorkspace("ws-1");
    aUp = false;
    await peer.syncWorkspace("ws-1");
    // (A offline: the merged view still lists both tagged, and A's lone `solo` bare)
    const merged = (await peer.exposedFor("ws-1")).map((t) => t.name).sort();
    assert.deepEqual(merged, ["aaaa11_winnow__ping", "bbbb22_winnow__ping", "solo__op"]);
    assert.equal(peer.resolveToolFor("ws-1", "winnow__ping"), undefined, "a bare name the merged view does not list");
    assert.match(peer.resolveToolFor("ws-1", "bbbb22_winnow__ping")!.description, /Host-B/);
    assert.match(peer.resolveToolFor("ws-1", "solo__op")!.description, /Host-A/, "a bare name it lists, its holder offline");
    // (mounts for new processes still prefer the online holder)
    assert.deepEqual(peer.mountsFor("ws-1"), ["aaaa11_winnow=winnow@aaaa1111", "solo=solo@aaaa1111", "winnow=winnow@bbbb2222"]);
    await peer.close();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("a new local mount is strictly local: its server gone, it never reaches a peer's of that name; a bare one from before does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-local-mount-"));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  try {
    const cfg = new ConfigFile(dir);
    cfg.update((raw) => { raw.mcpServers = { winnow: { command: "fake" } }; });
    const mgr = new ManagedMcp({
      config: cfg,
      makeClient: () => ({ connect: async () => [tool("mine")], listTools: async () => [], callTool: async () => ({ content: [] }), close: async () => {} }),
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "bbbb2222", name: "Host-B" }],
      ask: async (_st, req) => {
        if (req.method === "mcp.digest") return { servers: { winnow: toolsCatalogHash([tool("theirs")]) } };
        return { servers: [{ name: "winnow", hash: toolsCatalogHash([tool("theirs")]), tools: [tool("theirs")] }] };
      },
    });
    await mgr.start();
    await mgr.syncWorkspace("ws-1");
    assert.deepEqual(mgr.mountsFor("ws-1"), ["bbbb22_winnow=winnow@bbbb2222", "winnow=winnow"]);
    assert.deepEqual(mgr.serverToolsFor("ws-1", "winnow=winnow").map((t) => t.mcpTool), ["mine"]);
    cfg.update((raw) => { raw.mcpServers = {}; });
    await mgr.syncConfig();
    assert.deepEqual(mgr.serverToolsFor("ws-1", "winnow=winnow"), [], "gone: nothing, never the peer's");
    assert.equal(mgr.resolveToolFor("ws-1", "theirs", "winnow=winnow"), undefined);
    assert.deepEqual(mgr.serverToolsFor("ws-1", "winnow").map((t) => t.mcpTool), ["theirs"], "a bare mount from before falls through as it did");
    await mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a transport failure of an outbound mcp.changed starts the peer's grace; a peer's error reply does not", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(11_000_000));
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-changed-"));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  try {
    for (const [failure, evicted] of [[new Refused("peer busy (409)"), false], [new Error("dial failed"), true]] as const) {
      const cfg = new ConfigFile(dir);
      cfg.update((raw) => { raw.mcpServers = {}; });
      let changed: Error | null = null;
      const mgr = new ManagedMcp({
        config: cfg,
        clock,
        peerGraceMs: 1000,
        makeClient: () => ({ connect: async () => [tool("op")], listTools: async () => [], callTool: async () => ({ content: [] }), close: async () => {} }),
        workspaces: () => ["ws-1"],
        peers: () => [{ id: "aaaa1111", name: "Host-A" }],
        ask: async (_st, req) => {
          if (req.method === "mcp.changed") {
            if (changed) throw changed;
            return { ok: true };
          }
          if (req.method === "mcp.digest") return { servers: { theirs: toolsCatalogHash([tool("t")]) } };
          return { servers: [{ name: "theirs", hash: toolsCatalogHash([tool("t")]), tools: [tool("t")] }] };
        },
      });
      await mgr.start();
      await mgr.syncWorkspace("ws-1");
      // (a shared server here now: its digest goes out, and that send fails)
      changed = failure;
      cfg.update((raw) => { raw.mcpServers = { mine: { command: "fake", shared: true } }; });
      await mgr.syncConfig();
      await settle();
      await Effect.runPromise(clock.adjust(60_000));
      assert.deepEqual(mgr.mountsFor("ws-1").filter((m) => m.includes("@")), evicted ? [] : ["theirs=theirs@aaaa1111"], failure.message);
      await mgr.close();
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("managed MCP tool limit is unified at 512 with pagination and toolsTruncated", async () => {
  assert.equal(MOST_TOOLS_PER_SERVER, 512);
  const makeTools = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      name: `tool_${start + i}`,
      description: `Tool ${start + i}`,
      inputSchema: { type: "object", properties: {} },
    }));

  const makeMockFetch = (pages: Array<{ tools: ReturnType<typeof makeTools>; nextCursor?: string }>) => {
    let idx = 0;
    return async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        const p = pages[idx++] ?? { tools: [] };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: p }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  };

  // 1. Exactly 512 tools across 32 pages (16/page, exceeds legacy 16-page cap) with no nextCursor -> not truncated.
  const exactPages = Array.from({ length: 32 }, (_, p) => ({
    tools: makeTools(p * 16, 16),
    ...(p < 31 ? { nextCursor: `p${p + 1}` } : {}),
  }));
  const dir1 = mkdtempSync(join(tmpdir(), "sf-mcp-512-exact-"));
  try {
    const cfg = new ConfigFile(dir1);
    cfg.update((raw) => {
      raw.mcpServers = { exact: { type: "http", url: "https://mcp.example.com/exact", shared: true } };
    });
    const mgr = new ManagedMcp({ config: cfg, dataDir: dir1, fetchImpl: makeMockFetch(exactPages) as any });
    await mgr.start();
    const views = mgr.view();
    assert.equal(views.length, 1);
    assert.equal(views[0]!.toolCount, 512);
    assert.equal(views[0]!.toolsTruncated, false);
    const listed = (await mgr.handlePeer("peer-1", { method: "mcp.list", workspace: "ws-1" }, "ws-1")) as { servers: Array<{ tools: unknown[]; toolsTruncated: boolean }> };
    assert.equal(listed.servers[0]!.tools.length, 512);
    assert.equal(listed.servers[0]!.toolsTruncated, false);
    await mgr.close();
  } finally {
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2. Exactly 512 tools WITH a nextCursor -> truncated.
  const exactWithCursorPages = [
    { tools: makeTools(0, 512), nextCursor: "more" },
  ];
  const dir2 = mkdtempSync(join(tmpdir(), "sf-mcp-512-cursor-"));
  try {
    const cfg = new ConfigFile(dir2);
    cfg.update((raw) => {
      raw.mcpServers = { more: { type: "http", url: "https://mcp.example.com/more", shared: true } };
    });
    const mgr = new ManagedMcp({ config: cfg, dataDir: dir2, fetchImpl: makeMockFetch(exactWithCursorPages) as any });
    await mgr.start();
    const views = mgr.view();
    assert.equal(views[0]!.toolCount, 512);
    assert.equal(views[0]!.toolsTruncated, true);
    await mgr.close();
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }

  // 3. 513 tools in one page -> capped at 512, toolsTruncated: true, persisted and restored from disk catalog.
  const overPages = [{ tools: makeTools(0, 513) }];
  const dir3 = mkdtempSync(join(tmpdir(), "sf-mcp-513-over-"));
  try {
    const cfg = new ConfigFile(dir3);
    cfg.update((raw) => {
      raw.mcpServers = { over: { type: "http", url: "https://mcp.example.com/over", shared: true } };
    });
    const mgr = new ManagedMcp({ config: cfg, dataDir: dir3, fetchImpl: makeMockFetch(overPages) as any });
    await mgr.start();
    assert.equal(mgr.view()[0]!.toolCount, 512);
    assert.equal(mgr.view()[0]!.toolsTruncated, true);
    const listed = (await mgr.handlePeer("peer-1", { method: "mcp.list", workspace: "ws-1" }, "ws-1")) as { servers: Array<{ tools: unknown[]; toolsTruncated: boolean }> };
    assert.equal(listed.servers[0]!.tools.length, 512);
    assert.equal(listed.servers[0]!.toolsTruncated, true);
    await mgr.close();

    // Restart with a never-finishing client: seeded view from mcp-catalog.json must retain 512 tools and toolsTruncated: true.
    const never = Promise.withResolvers<any>();
    const mgr2 = new ManagedMcp({
      config: cfg,
      dataDir: dir3,
      makeClient: () => ({ connect: () => never.promise, listTools: async () => [], callTool: async () => ({ content: [] }), close: async () => {} }),
    });
    void mgr2.start();
    await settle();
    assert.equal(mgr2.view()[0]!.toolCount, 512);
    assert.equal(mgr2.view()[0]!.toolsTruncated, true);
    never.resolve([]);
    await mgr2.close();
  } finally {
    rmSync(dir3, { recursive: true, force: true });
  }

  // 4. Disabled server always exposes toolsTruncated: false in maskServerView.
  const disabledView = maskServerView("off", { command: "echo", enabled: false }, { status: "ready", tools: [], toolsTruncated: true, error: null });
  assert.equal(disabledView.toolsTruncated, false);
});

test("RemoteMcpClient auto re-initializes once on HTTP 404 when mcp-session-id expired and stops on repeated 404", async () => {
  let initCount = 0;
  let notifCount = 0;
  let callCount = 0;
  let persist404 = false;
  const mockFetch = async (_url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const sid = headers["mcp-session-id"] ?? "";
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "initialize") {
      initCount++;
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": `sid-${initCount}` } },
      );
    }
    if (body.method === "notifications/initialized") {
      notifCount++;
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (body.method === "tools/call") {
      callCount++;
      if (callCount === 1 && sid === "sid-1") {
        return new Response("session expired", { status: 404 });
      }
      if (persist404) {
        return new Response("still gone", { status: 404 });
      }
      assert.equal(sid, "sid-2", "retried tools/call must carry new session id");
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "pong-reinit" }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };

  const client = new RemoteMcpClient("reinit-test", { type: "http", url: "https://comma.example/mcp" }, {}, mockFetch as any);
  const tools = await client.connect();
  assert.equal(tools.length, 1);
  assert.equal(initCount, 1);

  const res = await client.callTool("ping", {});
  assert.deepEqual(res.content, [{ type: "text", text: "pong-reinit" }]);
  assert.equal(initCount, 2);
  assert.equal(notifCount, 2);
  assert.equal(callCount, 2);

  // Repeated 404 must retry at most once and throw HTTP 404.
  persist404 = true;
  await assert.rejects(() => client.callTool("ping", {}), /HTTP 404/);
  assert.equal(initCount, 3, "persistent 404 re-initializes at most once");
  await client.close();
});

test("RemoteMcpClient 404 compare-and-clear does not clobber concurrently refreshed sessionId or re-initialize twice", async () => {
  let initCount = 0;
  let firstCallGate = Promise.withResolvers<void>();
  let firstCallStarted = Promise.withResolvers<void>();
  let callNum = 0;
  const mockFetch = async (_url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const sid = headers["mcp-session-id"] ?? "";
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "initialize") {
      initCount++;
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": `sid-${initCount}` } },
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (body.method === "tools/call") {
      callNum++;
      if (callNum === 1 && sid === "sid-1") {
        // Hold the first request while a second concurrent request hits 404 and refreshes sid-1 -> sid-2.
        firstCallStarted.resolve();
        await firstCallGate.promise;
        // Echo stale sid-1 in 404 response header to ensure non-2xx responses never overwrite sessionId.
        return new Response("session expired", { status: 404, headers: { "mcp-session-id": "sid-1" } });
      }
      if (sid === "sid-1") {
        return new Response("session expired", { status: 404 });
      }
      assert.equal(sid, "sid-2", "retried call must use concurrently refreshed sid-2");
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `ok:${body.params?.arguments?.tag ?? ""}` }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };

  const client = new RemoteMcpClient("conc-reinit", { type: "http", url: "https://comma.example/mcp" }, {}, mockFetch as any);
  await client.connect();
  assert.equal(initCount, 1);

  const p1 = client.callTool("ping", { tag: "first" });
  await firstCallStarted.promise;
  // Second call hits 404 on sid-1, re-initializes to sid-2, and succeeds.
  const r2 = await client.callTool("ping", { tag: "second" });
  assert.deepEqual(r2.content, [{ type: "text", text: "ok:second" }]);
  assert.equal(initCount, 2);

  // Release first call's stale 404; it must NOT clear sid-2 or call initialize again, just retry with sid-2.
  firstCallGate.resolve();
  const r1 = await p1;
  assert.deepEqual(r1.content, [{ type: "text", text: "ok:first" }]);
  assert.equal(initCount, 2, "concurrent stale 404 must not re-initialize a second time");
  await client.close();
});

test("RemoteMcpClient opens an expired session once for every request that hears it, never sends one bare, opens again after a failed opening, and keeps no id a late answer of an older session says", async () => {
  let live = "";
  let inits = 0;
  let notifs = 0;
  let initFails = 0;
  let gate: PromiseWithResolvers<void> | null = null;
  const initHeld = Promise.withResolvers<void>();
  let staleGate: PromiseWithResolvers<void> | null = null;
  const staleHeld = Promise.withResolvers<void>();
  const bare: string[] = [];
  const mockFetch = async (_url: string, init?: RequestInit) => {
    const sid = ((init?.headers ?? {}) as Record<string, string>)["mcp-session-id"] ?? "";
    const body = JSON.parse(String(init?.body ?? "{}"));
    const ok = (result: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json", ...headers } });
    if (body.method === "initialize") {
      if (initFails > 0) {
        initFails--;
        return new Response("upstream down", { status: 500 });
      }
      const fresh = `sid-${++inits}`;
      if (gate) {
        initHeld.resolve();
        await gate.promise;
      }
      live = fresh;
      return ok({ protocolVersion: "2025-06-18", capabilities: {} }, { "mcp-session-id": fresh });
    }
    if (body.method === "notifications/initialized") {
      notifs++;
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") return ok({ tools: [{ name: "ping", inputSchema: { type: "object" } }] });
    const tag = String(body.params?.arguments?.tag ?? "");
    if (!sid) bare.push(tag);
    if (tag === "stale" && staleGate) {
      // (answered 2xx for the old session after the next was opened: its id must not come back)
      staleHeld.resolve();
      await staleGate.promise;
      return ok({ content: [{ type: "text", text: `ok:${tag}` }] }, { "mcp-session-id": sid });
    }
    if (sid !== live) return new Response("session expired", { status: 404 });
    return ok({ content: [{ type: "text", text: `ok:${tag}:${sid}` }] });
  };
  const client = new RemoteMcpClient("single-flight", { type: "http", url: "https://comma.example/mcp" }, {}, mockFetch as any);
  await client.connect();
  assert.equal(inits, 1);

  // 1. The session expires; A hears it first and opens the next, held in its initialize. B hears it too and C starts
  // meanwhile: both wait for A's opening and its notifications/initialized, then go under the new id.
  live = "gone";
  gate = Promise.withResolvers<void>();
  const a = client.callTool("ping", { tag: "a" });
  await initHeld.promise;
  const b = client.callTool("ping", { tag: "b" });
  const c = client.callTool("ping", { tag: "c" });
  await new Promise((r) => setImmediate(r));
  assert.equal(notifs, 1, "no notifications/initialized before the opening ends");
  gate.resolve();
  gate = null;
  const [ra, rb, rc] = await Promise.all([a, b, c]);
  assert.deepEqual([ra.content, rb.content, rc.content], [[{ type: "text", text: "ok:a:sid-2" }], [{ type: "text", text: "ok:b:sid-2" }], [{ type: "text", text: "ok:c:sid-2" }]]);
  assert.equal(inits, 2, "one opening for every request that heard it");
  assert.equal(notifs, 2);
  assert.deepEqual(bare, [], "no request sent without a session");

  // 2. The next opening fails: the request that heard the 404 fails with it, the next opens the session first.
  live = "gone";
  initFails = 1;
  await assert.rejects(() => client.callTool("ping", { tag: "d" }), /HTTP 500/);
  const re = await client.callTool("ping", { tag: "e" });
  assert.deepEqual(re.content, [{ type: "text", text: "ok:e:sid-3" }]);
  assert.deepEqual(bare, [], "opened before it went, never bare");

  // 3. A request sent under sid-3 is answered late, after sid-3 expired and sid-4 was opened: its id is not kept.
  staleGate = Promise.withResolvers<void>();
  const stale = client.callTool("ping", { tag: "stale" });
  await staleHeld.promise;
  live = "gone";
  const rf = await client.callTool("ping", { tag: "f" });
  assert.deepEqual(rf.content, [{ type: "text", text: "ok:f:sid-4" }]);
  staleGate.resolve();
  await stale;
  const rg = await client.callTool("ping", { tag: "g" });
  assert.deepEqual(rg.content, [{ type: "text", text: "ok:g:sid-4" }], "still the new session, not the late answer's");
  assert.equal(inits, 4);
  await client.close();
});

test("RemoteMcpClient: an opening whose notifications/initialized is not taken is no opening, and a closed client keeps no id a late answer says", async () => {
  let live = "";
  let inits = 0;
  let notifFails = 1;
  const bare: number[] = [];
  let held: PromiseWithResolvers<void> | null = null;
  const mockFetch = async (_url: string, init?: RequestInit) => {
    const sid = ((init?.headers ?? {}) as Record<string, string>)["mcp-session-id"] ?? "";
    const body = JSON.parse(String(init?.body ?? "{}"));
    const ok = (result: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json", ...headers } });
    if (body.method === "initialize") {
      live = `sid-${++inits}`;
      if (held) await held.promise;
      return ok({ protocolVersion: "2025-06-18", capabilities: {} }, { "mcp-session-id": live });
    }
    if (body.method === "notifications/initialized") {
      if (notifFails > 0) {
        notifFails--;
        return new Response("down", { status: 500 });
      }
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") return ok({ tools: [{ name: "ping", inputSchema: { type: "object" } }] });
    if (!sid) bare.push(body.id);
    if (sid !== live) return new Response("expired", { status: 404 });
    return ok({ content: [{ type: "text", text: `ok:${sid}` }] });
  };
  const client = new RemoteMcpClient("notif", { type: "http", url: "https://comma.example/mcp" }, {}, mockFetch as any);
  notifFails = 0;
  await client.connect();
  live = "gone";
  notifFails = 1;
  await assert.rejects(() => client.callTool("ping", {}), /notifications\/initialized: HTTP 500/);
  const r = await client.callTool("ping", {});
  assert.deepEqual(r.content, [{ type: "text", text: "ok:sid-3" }], "opened again by the next request");
  assert.deepEqual(bare, [], "never a call without a session");
  // A closed client: an opening answered after the close writes back no id.
  live = "gone";
  held = Promise.withResolvers<void>();
  const late = client.callTool("ping", {}).catch((e) => e);
  await new Promise((r) => setImmediate(r));
  await client.close();
  held.resolve();
  await late;
  assert.equal((client as any).sessionId, null, "no id kept after close");
});

function spyWallAfter() {
  const orig = wall.after;
  const active = new Map<number, () => void>();
  let nextId = 1;
  let armed = 0;
  let lastId = 0;
  wall.after = (ms: number, f: () => void) => {
    const tid = nextId++;
    armed += 1;
    lastId = tid;
    const stopOrig = orig(ms, () => {
      active.delete(tid);
      f();
    });
    active.set(tid, () => {
      stopOrig();
      active.delete(tid);
      f();
    });
    return () => {
      active.delete(tid);
      stopOrig();
    };
  };
  return {
    activeCount: () => active.size,
    armedCount: () => armed,
    resetArmed: () => { armed = 0; },
    fireLast: () => {
      const fn = active.get(lastId);
      assert.ok(fn, "expected an active wall.after timer");
      fn();
    },
    restore: () => {
      wall.after = orig;
    },
  };
}

async function flushSseUnhandled(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
  }
}

async function makeConnectedSseClient(opts: {
  headers?: Record<string, string>;
  onToolPost: (info: {
    id: number;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    signal?: AbortSignal;
    pushSse: (line: string) => void;
    closeSse: () => void;
  }) => Promise<Response> | Response;
}) {
  const enc = new TextEncoder();
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let streamClosed = false;
  const pushSse = (chunk: string) => {
    if (!streamClosed && streamCtrl) streamCtrl.enqueue(enc.encode(chunk));
  };
  const closeSse = () => {
    if (streamClosed || !streamCtrl) return;
    streamClosed = true;
    streamCtrl.close();
  };
  const fetchImpl = (async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const href = String(url);
    const method = init?.method ?? "GET";
    if (method === "GET" && href === "https://sse.example/events") {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          streamCtrl = ctrl;
          ctrl.enqueue(enc.encode("event: endpoint\ndata: /messages\n\n"));
        },
        cancel() {
          streamClosed = true;
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (method === "POST" && href === "https://sse.example/messages") {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (parsed.method === "initialize") {
        pushSse(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sse-fake", version: "1" } } })}\n\n`);
        return new Response(null, { status: 202 });
      }
      if (parsed.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (parsed.method === "tools/list") {
        pushSse(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { tools: [{ name: "ping", description: "ping", inputSchema: { type: "object" } }] } })}\n\n`);
        return new Response(null, { status: 202 });
      }
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
      return await opts.onToolPost({
        id: Number(parsed.id),
        headers: { ...rawHeaders },
        body: parsed as Record<string, unknown>,
        ...(init?.signal ? { signal: init.signal } : {}),
        pushSse,
        closeSse,
      });
    }
    return new Response("not found", { status: 404 });
  }) as any;

  const client = new RemoteMcpClient("sse-fake", { type: "sse", url: "https://sse.example/events", ...(opts.headers ? { headers: opts.headers } : {}) }, {}, fetchImpl);
  await client.connect();
  return {
    client,
    pendingSize: () => ((client as unknown as { ssePending: Map<number, unknown> }).ssePending).size,
    pushSse,
    closeSse,
  };
}

test("RemoteMcpClient SSE: abort, timeout, or stream drop during pending POST emits zero unhandled rejections and cleans up ssePending and timer", async () => {
  const timers = spyWallAfter();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    // (a) Caller aborts while POST is pending.
    {
      const started = Promise.withResolvers<void>();
      const h = await makeConnectedSseClient({
        onToolPost: ({ signal }) => {
          started.resolve();
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "aborted")));
            }, { once: true });
          });
        },
      });
      try {
        const ac = new AbortController();
        const call = h.client.callTool("ping", {}, ac.signal);
        await started.promise;
        ac.abort(new Error("caller aborted during POST"));
        await assert.rejects(call, /caller aborted during POST/);
        await flushSseUnhandled();
        assert.equal(unhandled.length, 0, `expected 0 unhandled rejections on abort, got: ${String(unhandled[0])}`);
        assert.equal(h.pendingSize(), 0, "ssePending must be empty after abort during POST");
        assert.equal(timers.activeCount(), 0, "15m timer must be cleared after abort during POST");
      } finally {
        await h.client.close();
      }
    }

    // (b) 15m request timeout fires while POST is pending.
    {
      const started = Promise.withResolvers<void>();
      const h = await makeConnectedSseClient({
        onToolPost: ({ signal }) => {
          started.resolve();
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "timed out")));
            }, { once: true });
          });
        },
      });
      try {
        const call = h.client.callTool("ping", {});
        await started.promise;
        timers.fireLast();
        await assert.rejects(call, /timed out/);
        await flushSseUnhandled();
        assert.equal(unhandled.length, 0, `expected 0 unhandled rejections on timeout, got: ${String(unhandled[0])}`);
        assert.equal(h.pendingSize(), 0, "ssePending must be empty after timeout during POST");
        assert.equal(timers.activeCount(), 0, "15m timer must be cleared after timeout during POST");
      } finally {
        await h.client.close();
      }
    }

    // (c) SSE stream drops while POST is in flight and POST then returns HTTP 500.
    {
      const started = Promise.withResolvers<void>();
      const finishPost = Promise.withResolvers<Response>();
      const h = await makeConnectedSseClient({
        onToolPost: () => {
          started.resolve();
          return finishPost.promise;
        },
      });
      try {
        const call = h.client.callTool("ping", {});
        await started.promise;
        h.closeSse();
        await flushSseUnhandled();
        finishPost.resolve(new Response("boom", { status: 500 }));
        await assert.rejects(call, /HTTP 500/);
        await flushSseUnhandled();
        assert.equal(unhandled.length, 0, `expected 0 unhandled rejections on drop+500, got: ${String(unhandled[0])}`);
        assert.equal(h.pendingSize(), 0, "ssePending must be empty after drop+500");
        assert.equal(timers.activeCount(), 0, "15m timer must be cleared after drop+500");
      } finally {
        await h.client.close();
      }
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
    timers.restore();
  }
});

test("RemoteMcpClient SSE: fetch throw and pre-aborted signal clean up ssePending and 15m timer", async () => {
  const timers = spyWallAfter();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  let postCount = 0;
  let mode: "reject" | "syncThrow" = "reject";
  const h = await makeConnectedSseClient({
    onToolPost: () => {
      postCount += 1;
      if (mode === "syncThrow") throw new Error("sync fetch error");
      return Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    },
  });
  try {
    // (a) Async fetchImpl rejection (ECONNREFUSED)
    mode = "reject";
    await assert.rejects(() => h.client.callTool("ping", {}), /ECONNREFUSED/);
    await flushSseUnhandled();
    assert.equal(h.pendingSize(), 0, "ssePending must be empty after fetchImpl rejection");
    assert.equal(timers.activeCount(), 0, "15m timer must be cleared after fetchImpl rejection");
    assert.equal(unhandled.length, 0);

    // (b) Synchronous fetchImpl throw
    mode = "syncThrow";
    await assert.rejects(() => h.client.callTool("ping", {}), /sync fetch error/);
    await flushSseUnhandled();
    assert.equal(h.pendingSize(), 0, "ssePending must be empty after sync fetch throw");
    assert.equal(timers.activeCount(), 0, "15m timer must be cleared after sync fetch throw");
    assert.equal(unhandled.length, 0);

    // (c) Pre-aborted signal short-circuits before registering pending entry, arming timer, or calling fetch
    postCount = 0;
    timers.resetArmed();
    await assert.rejects(
      () => h.client.callTool("ping", {}, AbortSignal.abort(new Error("already cancelled"))),
      /already cancelled/,
    );
    await flushSseUnhandled();
    assert.equal(postCount, 0, "pre-aborted signal must not invoke fetchImpl");
    assert.equal(timers.armedCount(), 0, "pre-aborted signal must not arm a timer");
    assert.equal(h.pendingSize(), 0, "ssePending must stay empty for pre-aborted signal");
    assert.equal(timers.activeCount(), 0);
    assert.equal(unhandled.length, 0);
  } finally {
    await h.client.close();
    process.off("unhandledRejection", onUnhandled);
    timers.restore();
  }
});

test("RemoteMcpClient SSE: callTool forwards headersOverride in POST headers without mutating base headers", async () => {
  const timers = spyWallAfter();
  const seenHeaders: Record<string, string>[] = [];
  const h = await makeConnectedSseClient({
    headers: { Authorization: "Bearer base-tok", "X-Base": "keep" },
    onToolPost: ({ id, headers, pushSse }) => {
      seenHeaders.push(headers);
      pushSse(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } })}\n\n`);
      return new Response(null, { status: 202 });
    },
  });
  try {
    const override: Record<string, string> = { Authorization: "Bearer turn-tok", "X-Trace": "trace-1" };
    const call1 = h.client.callTool("ping", {}, undefined, undefined, override);
    override.Authorization = "Bearer mutated-after-call";
    const r1 = await call1;
    assert.deepEqual(r1.content, [{ type: "text", text: "ok" }]);
    assert.equal(seenHeaders[0]?.Authorization, "Bearer turn-tok", "SSE POST must forward headersOverride");
    assert.equal(seenHeaders[0]?.["X-Trace"], "trace-1", "SSE POST must forward custom override headers");
    assert.equal(seenHeaders[0]?.["X-Base"], undefined, "override replaces base custom headers like Streamable HTTP");
    assert.equal(seenHeaders[0]?.["content-type"], "application/json");
    assert.equal(seenHeaders[0]?.accept, "application/json, text/event-stream");

    const r2 = await h.client.callTool("ping", {});
    assert.deepEqual(r2.content, [{ type: "text", text: "ok" }]);
    assert.equal(seenHeaders[1]?.Authorization, "Bearer base-tok", "subsequent call without override keeps base headers");
    assert.equal(seenHeaders[1]?.["X-Base"], "keep");
    assert.equal(h.pendingSize(), 0);
    assert.equal(timers.activeCount(), 0);
  } finally {
    await h.client.close();
    timers.restore();
  }
});

test("mcp_servers confirmation cards persist across restarts and handovers with 0600 mode, scrubbed secrets, and zero main-thread sync I/O", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-mcp-persist-"));
  try {
    const config = new ConfigFile(join(dir, "config.json"));
    const mgr = new ManagedMcp({ config });
    const asksFile = join(dir, "mcp-asks.json");
    const posted: { session: string; text: string; card: Record<string, unknown>; thread: number; ts: string }[] = [];
    const notices: { session: string; text: string }[] = [];
    const waiters: (() => void)[] = [];
    const told = (n: number) =>
      given(new Promise<void>((resolve) => {
        const check = () => (notices.length >= n ? resolve() : void waiters.push(check));
        check();
      }), `notice ${n} told`);
    let seq = 1;
    let failPost = false;
    const makeAsks = () =>
      new ManagedMcpAsks({
        managedMcp: mgr,
        config,
        data: dir,
        wsOf: (s) => (s === "sess-1" ? "ws-1" : null),
        cards: {
          post: async (session, text, card) => {
            if (failPost) return null;
            const entry = { session, text, card: card as Record<string, unknown>, thread: 77, ts: `1700000001.${seq++}` };
            posted.push(entry);
            return { thread: entry.thread, ts: entry.ts };
          },
        },
        notify: (session, text) => {
          notices.push({ session, text });
          for (const w of waiters.splice(0)) w();
        },
      });

    // 1. Construct asks2 BEFORE posting (simulating Node handover boot before `await previous`).
    const asks1 = makeAsks();
    const asks2 = makeAsks();
    const [tool1] = mcpServerTools(asks1);
    const secret = "Bearer handover-secret-token-999";

    const syncPost = await syncCalls(async () => {
      const res = JSON.parse(await tool1!.run!("sess-1", {
        action: "upsert",
        args: {
          name: "mobbin",
          type: "http",
          url: "https://api.mobbin.com/mcp",
          headers: { Authorization: secret },
          shared: true,
        },
      }));
      assert.equal(res.card, "posted");
    });
    assert.deepEqual(syncPost.filter((s) => !s.includes("ConfigFile.")), [], "posting and persisting an MCP ask must not block the main thread outside ConfigFile");

    if (process.platform !== "win32") {
      assert.equal(statSync(asksFile).mode & 0o777, 0o600, "mcp-asks.json must be written 0600");
    }
    const rawPending = readFileSync(asksFile, "utf8");
    assert.ok(rawPending.includes(secret), "pending ask persists patch until decided");

    // 2. Handover race: failed cards.post returning null must reject without clobbering the persisted pending ask.
    failPost = true;
    await assert.rejects(() => tool1!.run!("sess-1", { action: "reload" }));
    failPost = false;
    assert.ok(readFileSync(asksFile, "utf8").includes("mobbin"));

    // 3. Reload asks2 asynchronously after `previous` exits, and approve with English label + confirm optionId.
    const at = { thread: posted[0]!.thread, n: 1, ts: posted[0]!.ts };
    const syncLoadMay = await syncCalls(async () => {
      await asks2.load();
      assert.equal(asks2.may({ role: "member", workspace: "ws-1", email: "m@example.com" }, posted[0]!.card, at)?.errorCode?.key, "station.refused.mcp.approveManagersOnly");
      assert.equal(asks2.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, posted[0]!.card, at), null);
    });
    assert.deepEqual(syncLoadMay, [], "load and may must not block the main thread");
    const syncApprove = await syncCalls(async () => {
      asks2.chosen({ email: "o@example.com" }, posted[0]!.card, "Approve and apply", at, "confirm");
      await asks2.written();
    });
    assert.deepEqual(syncApprove.filter((s) => !s.includes("ConfigFile.")), [], "chosen persistence and written must not block the main thread outside ConfigFile");
    await told(1);
    const savedCfg = config.raw().mcpServers as Record<string, { headers?: Record<string, string>; shared?: boolean }> | undefined;
    assert.equal(savedCfg?.mobbin?.headers?.Authorization, secret);
    assert.equal(savedCfg?.mobbin?.shared, true);
    const rawApproved = readFileSync(asksFile, "utf8");
    assert.ok(!rawApproved.includes(secret), "approved ask must scrub patch secret from mcp-asks.json");
    assert.ok(!rawApproved.includes("\"patch\":"), "approved ask must omit patch key");

    // 4. Fresh instance loaded asynchronously sees card as already decided (`askGone`).
    const asks3 = makeAsks();
    await asks3.load();
    assert.equal(asks3.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, posted[0]!.card, at)?.errorCode?.key, "station.refused.mcp.askGone");

    // 5. Decline persists state and scrubs patch secret.
    const [tool3] = mcpServerTools(asks3);
    await tool3!.run!("sess-1", {
      action: "upsert",
      args: { name: "other", type: "http", url: "https://other.example.com/mcp", headers: { Authorization: "Bearer decline-secret" } },
    });
    const at2 = { thread: posted[1]!.thread, n: 2, ts: posted[1]!.ts };
    const syncDecline = await syncCalls(async () => {
      asks3.chosen({ email: "o@example.com" }, posted[1]!.card, "Refuse", at2, "decline");
      await asks3.written();
    });
    assert.deepEqual(syncDecline, [], "decline persistence must not block the main thread");
    const rawDeclined = readFileSync(asksFile, "utf8");
    assert.ok(rawDeclined.includes("\"declined\""));
    assert.ok(!rawDeclined.includes("decline-secret"), "declined ask must scrub patch secret");

    // 6. Corrupt mcp-asks.json is set aside to mcp-asks.json.corrupt without logging file contents.
    mkdirSync(dir, { recursive: true });
    const corruptSecret = "corrupt-snippet-secret-xyz";
    writeFileSync(asksFile, `{corrupt json ${corruptSecret}`);
    const seenLogs: LogLine[] = [];
    hearLines((line) => { seenLogs.push(line); });
    try {
      const asks4 = makeAsks();
      assert.ok(!existsSync(`${asksFile}.corrupt`), "constructor must not rename corrupt file before load()");
      await asks4.load();
      assert.equal(asks4.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, posted[1]!.card, at2)?.errorCode?.key, "station.refused.mcp.askGone");
      assert.ok(readFileSync(`${asksFile}.corrupt`, "utf8").includes(corruptSecret), "corrupt file preserved as .corrupt");
      writeFileSync(asksFile, `{corrupt again ${corruptSecret}`);
      await asks4.load();
      assert.equal(asks4.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, posted[1]!.card, at2)?.errorCode?.key, "station.refused.mcp.askGone");
      const dumped = JSON.stringify(seenLogs);
      assert.ok(!dumped.includes(corruptSecret), "parser/load logs must not leak file snippet");
    } finally {
      hearLines(null);
    }

    await mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp_servers persistence hardens unreadable files, oversized set-aside, stale reconciliation, save rollback, and bounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-mcp-hardening-"));
  const canChmod = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
  const seenLogs: LogLine[] = [];
  hearLines((line) => { seenLogs.push(line); });
  try {
    const config = new ConfigFile(join(dir, "config.json"));
    const mgr = new ManagedMcp({ config });
    const asksFile = join(dir, "mcp-asks.json");
    const corruptFile = `${asksFile}.corrupt`;
    const posted: { session: string; text: string; card: Record<string, unknown>; thread: number; ts: string }[] = [];
    const withdrawn: { session: string; thread: number; ts: string }[] = [];
    const notices: { session: string; text: string }[] = [];
    const liveCards = new Set<string>();
    const isPendingCalls: { thread: number; ts: string; askId: string }[] = [];
    let seq = 1;
    let throwPending = false;
    const makeAsks = () =>
      new ManagedMcpAsks({
        managedMcp: mgr,
        config,
        data: dir,
        wsOf: (s) => (s.startsWith("sess-") ? "ws-1" : null),
        cards: {
          post: async (session, text, card) => {
            const entry = { session, text, card: card as Record<string, unknown>, thread: 77, ts: `1700000099.${seq++}` };
            posted.push(entry);
            const askId = String((card as { mcpServer?: { ask?: string } }).mcpServer?.ask ?? "");
            liveCards.add(`${entry.thread}:${entry.ts}:${askId}`);
            return { thread: entry.thread, ts: entry.ts };
          },
          isPending: (thread, ts, askId) => {
            isPendingCalls.push({ thread, ts, askId });
            if (throwPending) throw new Error("SQLITE_BUSY");
            return liveCards.has(`${thread}:${ts}:${askId}`);
          },
          withdraw: (session, thread, ts) => {
            withdrawn.push({ session, thread, ts });
            for (const k of [...liveCards]) {
              if (k.startsWith(`${thread}:${ts}:`)) liveCards.delete(k);
            }
          },
        },
        notify: (session, text) => {
          notices.push({ session, text });
        },
      });

    const validEntry = (tag: string, extraEnv?: Record<string, string>) => ({
      command: "echo",
      args: [tag],
      ...(extraEnv ? { env: extraEnv } : {}),
    });

    // 1. Strict validation: non-array root is set aside to .corrupt on load() (never in constructor); invalid items dropped & deduped.
    const rootSecret = "non-array-secret-marker";
    writeFileSync(asksFile, JSON.stringify({ not: "an array", secret: rootSecret }));
    const asks = makeAsks();
    assert.ok(!existsSync(corruptFile), "constructor must be side-effect free");
    await asks.load();
    assert.ok(readFileSync(corruptFile, "utf8").includes(rootSecret));
    assert.ok(!JSON.stringify(seenLogs).includes(rootSecret));

    const validPatch = { ok1: { command: "echo", env: { TOKEN: "keep-alive-secret" } } };
    const stalePatch = { ok2: { command: "echo", env: { TOKEN: "stale-secret-should-scrub" } } };
    const fixture = [
      { id: "mcp_bad_t0", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: validPatch, confirmLabel: "Approve", state: "asked", thread: 0, ts: "1.1", by: null },
      { id: "mcp_bad_tneg", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: validPatch, confirmLabel: "Approve", state: "asked", thread: -1, ts: "1.2", by: null },
      { id: "mcp_bad_toobig", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: validPatch, confirmLabel: "Approve", state: "asked", thread: 2147483648, ts: "1.3", by: null },
      { id: "mcp_bad_tfloat", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: validPatch, confirmLabel: "Approve", state: "asked", thread: 1.5, ts: "1.4", by: null },
      { id: "mcp_bad_ts", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: validPatch, confirmLabel: "Approve", state: "asked", thread: 10, ts: "", by: null },
      { id: "mcp_bad_2key", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: { ok1: { command: "echo" }, extra: { command: "echo" } }, confirmLabel: "Approve", state: "asked", thread: 10, ts: "1.5", by: null },
      { id: "mcp_bad_entry", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: { ok1: { type: "ftp", url: "ftp://bad" } }, confirmLabel: "Approve", state: "asked", thread: 10, ts: "1.6", by: null },
      { id: "mcp_dup", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: { ok1: { command: "old" } }, confirmLabel: "Approve", state: "asked", thread: 10, ts: "1.7", by: null },
      { id: "mcp_dup", session: "sess-a", ws: "ws-1", action: "upsert", name: "ok1", patch: validPatch, confirmLabel: "Approve", state: "asked", thread: 10, ts: "1.8", by: null },
      { id: "mcp_stale", session: "sess-b", ws: "ws-1", action: "upsert", name: "ok2", patch: stalePatch, confirmLabel: "Approve", state: "asked", thread: 20, ts: "2.1", by: null },
    ];
    liveCards.clear();
    liveCards.add("10:1.8:mcp_dup");
    writeFileSync(asksFile, JSON.stringify(fixture));
    await asks.load();
    await asks.written();
    const afterReconcile = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ id: string; state: string; ts: string | null; patch?: unknown }>;
    assert.deepEqual(afterReconcile.map((x) => x.id), ["mcp_dup", "mcp_stale"]);
    assert.equal(afterReconcile[0]!.ts, "1.8", "duplicate id keeps latest entry");
    assert.equal(afterReconcile[0]!.state, "asked", "live card stays pending");
    assert.equal(afterReconcile[1]!.state, "declined", "ended card reconciled to declined on load");
    assert.equal(afterReconcile[1]!.patch, undefined, "ended card patch scrubbed on load");

    // 2. Live pruneEnded(otherThread) makes zero isPending calls; matching thread scrubs ended card.
    isPendingCalls.length = 0;
    asks.pruneEnded(999);
    assert.equal(isPendingCalls.length, 0, "unrelated thread skips isPending lookup");
    liveCards.delete("10:1.8:mcp_dup");
    asks.pruneEnded(10);
    await asks.written();
    assert.equal(isPendingCalls.length, 1);
    const afterLivePrune = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ id: string; state: string; patch?: unknown }>;
    assert.equal(afterLivePrune.find((x) => x.id === "mcp_dup")?.state, "declined");
    assert.equal(afterLivePrune.find((x) => x.id === "mcp_dup")?.patch, undefined);

    // 3. Oversized (> 1 MiB) file is set aside to .corrupt without leaking contents.
    const bigSecret = "oversized-secret-marker-999";
    writeFileSync(asksFile, `[{"leak":"${bigSecret}${"a".repeat(1024 * 1024 + 128)}"}]`);
    await asks.load();
    assert.ok(readFileSync(corruptFile, "utf8").includes(bigSecret));
    assert.ok(!JSON.stringify(seenLogs).includes(bigSecret));

    // 4. chmod 000 unreadable file is preserved untouched, tool() refuses before posting, and recovers after chmod 600.
    const [tool] = mcpServerTools(asks);
    await tool!.run!("sess-keep", { action: "upsert", args: { name: "kept", ...validEntry("kept") } });
    const keptBefore = readFileSync(asksFile, "utf8");
    const postedBefore = posted.length;
    if (canChmod) {
      chmodSync(asksFile, 0o000);
      try {
        await asks.load();
        await assert.rejects(() => tool!.run!("sess-new", { action: "reload" }), /storage is unavailable/);
        assert.equal(posted.length, postedBefore, "must not post card while storage is blocked");
      } finally {
        chmodSync(asksFile, 0o600);
      }
      assert.equal(readFileSync(asksFile, "utf8"), keptBefore, "unreadable mcp-asks.json must remain untouched");
      await tool!.run!("sess-new", { action: "reload" });
      assert.equal(posted.length, postedBefore + 1, "storage recovers cleanly after chmod 600");
    }

    // 5. chmod 0500 dir save failure rolls back new ask, restores replaced ask, withdraws posted card, and rejects tool().
    const keepAskId = (posted[postedBefore - 1]!.card.mcpServer as { ask: string }).ask;
    const keepAt = { thread: posted[postedBefore - 1]!.thread, n: 1, ts: posted[postedBefore - 1]!.ts };
    if (canChmod) {
      const withdrawnBefore = withdrawn.length;
      chmodSync(dir, 0o500);
      try {
        await assert.rejects(() => tool!.run!("sess-keep", { action: "upsert", args: { name: "replacement", ...validEntry("rep") } }), /cannot persist/);
      } finally {
        chmodSync(dir, 0o700);
      }
      assert.equal(withdrawn.length, withdrawnBefore + 1, "failed save withdraws newly posted card");
      assert.equal(asks.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, posted[postedBefore - 1]!.card, keepAt), null, "replaced pending ask restored on save failure");
      assert.equal(asks.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, { mcpServer: { ask: keepAskId } }, keepAt), null);
    }

    // 6. Loader rejects upsert without patch (chosen ignores unknown id without touching config.json); valid upsert persists patch and reload omits it.
    const asksNoPatch = makeAsks();
    writeFileSync(asksFile, JSON.stringify([{
      id: "mcp_missing_p",
      session: "sess-np",
      ws: "ws-1",
      action: "upsert",
      name: "srv1",
      confirmLabel: "Approve",
      state: "asked",
      thread: 30,
      ts: "3.1",
      by: null,
    }]));
    await asksNoPatch.load();
    assert.equal(asksNoPatch.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, { mcpServer: { ask: "mcp_missing_p" } }, { thread: 30, n: 1, ts: "3.1" })?.errorCode?.key, "station.refused.mcp.askGone", "upsert without patch rejected at load");
    const cfgBefore = JSON.stringify(config.raw());
    const missingLogsStart = seenLogs.length;
    asksNoPatch.chosen({ email: "o@example.com" }, { mcpServer: { ask: "mcp_missing_p" } }, "Approve", { thread: 30, n: 1, ts: "3.1" }, "confirm");
    assert.equal(JSON.stringify(config.raw()), cfgBefore, "rejected upsert without patch never mutates config.json");
    assert.equal(seenLogs.slice(missingLogsStart).length, 0, "ignoring discarded id emits no missing_patch log");
    await tool!.run!("sess-direct-np", { action: "upsert", args: { name: "srvnp", ...validEntry("srvnp") } });
    const postedNp = posted.at(-1)!;
    const rawArr = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ id: string; patch?: unknown }>;
    assert.ok(rawArr.find((x) => x.id === (postedNp.card.mcpServer as { ask: string }).ask)?.patch !== undefined, "valid upsert persists patch");
    await tool!.run!("sess-reload-np", { action: "reload" });
    const postedReload = posted.at(-1)!;
    const rawAfterReload = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ id: string; patch?: unknown }>;
    assert.equal(rawAfterReload.find((x) => x.id === (postedReload.card.mcpServer as { ask: string }).ask)?.patch, undefined, "reload omits patch");

    // 7. 1 MiB byte bound & 32-entry cap: drop decided entries first without dropping live asked; refuse before posting when live asked is full.
    const bigEnv: Record<string, string> = {};
    for (let i = 0; i < 32; i++) bigEnv[`K${String(i).padStart(2, "0")}`] = "x".repeat(4000);
    const liveSeven: Array<Record<string, unknown>> = [];
    liveCards.clear();
    for (let i = 0; i < 7; i++) {
      const name = `big${i}`;
      const id = `mcp_big_${i}`;
      const thread = 50 + i;
      const ts = `5.${i + 1}`;
      liveCards.add(`${thread}:${ts}:${id}`);
      liveSeven.push({
        id,
        session: `sess-big-${i}`,
        ws: "ws-1",
        action: "upsert",
        name,
        patch: { [name]: { command: "echo", env: bigEnv } },
        confirmLabel: "Approve",
        state: "asked",
        thread,
        ts,
        by: null,
      });
    }
    const bigDecided = {
      id: "mcp_decided_big",
      session: "sess-decided",
      ws: "ws-1",
      action: "reload",
      name: null,
      confirmLabel: "y".repeat(30_000),
      state: "confirmed",
      thread: 49,
      ts: "4.9",
      by: "o@example.com",
    };
    const byteFixture = JSON.stringify([...liveSeven, bigDecided]);
    assert.ok(Buffer.byteLength(byteFixture, "utf8") < 1024 * 1024, "seed byte fixture must stay under 1 MiB cap");
    writeFileSync(asksFile, byteFixture);
    await asks.load();
    await asks.written();
    const postedBeforeByteAdd = posted.length;
    await tool!.run!("sess-big-7", { action: "upsert", args: { name: "big7", command: "echo", env: bigEnv } });
    await asks.written();
    assert.equal(posted.length, postedBeforeByteAdd + 1);
    const afterFit = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ id: string; state: string }>;
    assert.equal(afterFit.length, 8, "decided entry dropped first to stay under 1 MiB");
    assert.ok(afterFit.every((x) => x.state === "asked"), "all 8 live asked entries kept");
    assert.ok(!afterFit.some((x) => x.id === "mcp_decided_big"), "big decided entry evicted before live asks");
    const postedBeforeFull = posted.length;
    await assert.rejects(
      () => tool!.run!("sess-overflow", { action: "upsert", args: { name: "big8", command: "echo", env: bigEnv } }),
      /store is full/,
    );
    assert.equal(posted.length, postedBeforeFull, "byte-full store refuses before posting card");

    // 32-entry count cap: 32 live asked + 1 decided drops decided on load; 33rd live asked refuses before posting.
    const countFixture: Array<Record<string, unknown>> = [];
    liveCards.clear();
    countFixture.push({
      id: "mcp_cnt_decided",
      session: "sess-cnt-decided",
      ws: "ws-1",
      action: "reload",
      name: null,
      confirmLabel: "Approve",
      state: "confirmed",
      thread: 200,
      ts: "200.0",
      by: "o@example.com",
    });
    for (let i = 0; i < 32; i++) {
      const id = `mcp_cnt_${i}`;
      const thread = 300 + i;
      const ts = `300.${i + 1}`;
      liveCards.add(`${thread}:${ts}:${id}`);
      countFixture.push({
        id,
        session: `sess-cnt-${i}`,
        ws: "ws-1",
        action: "reload",
        name: null,
        confirmLabel: "Approve",
        state: "asked",
        thread,
        ts,
        by: null,
      });
    }
    writeFileSync(asksFile, JSON.stringify(countFixture));
    await asks.load();
    await asks.written();
    const afterCountCap = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ id: string; state: string }>;
    assert.equal(afterCountCap.length, 32, "32-entry cap drops decided entry on load");
    assert.ok(afterCountCap.every((x) => x.state === "asked"), "all 32 live asked entries kept");
    const postedBeforeCountFull = posted.length;
    await assert.rejects(
      () => tool!.run!("sess-cnt-overflow", { action: "reload" }),
      /store is full/,
    );
    assert.equal(posted.length, postedBeforeCountFull, "count-full store refuses before posting card");

    // 8. Round 3 P1-1: successor constructed before retiring process posts new ask never clobbers it; concurrent load() serializes.
    liveCards.clear();
    const closedSeed = {
      id: "mcp_r3_closed",
      session: "sess-r3-old",
      ws: "ws-1",
      action: "upsert",
      name: "r3old",
      patch: { r3old: { command: "echo", env: { TOKEN: "r3-old-secret" } } },
      confirmLabel: "Approve",
      state: "asked",
      thread: 400,
      ts: "400.1",
      by: null,
    };
    const seedBefore = JSON.stringify([closedSeed]);
    writeFileSync(asksFile, seedBefore);
    const handoverPrev = makeAsks();
    const handoverNext = makeAsks();
    assert.equal(readFileSync(asksFile, "utf8"), seedBefore, "successor constructor must not rewrite mcp-asks.json");
    await handoverPrev.load();
    await handoverPrev.written();
    const [toolPrev] = mcpServerTools(handoverPrev);
    await toolPrev!.run!("sess-r3-new", { action: "upsert", args: { name: "r3new", ...validEntry("r3new", { TOKEN: "r3-new-secret" }) } });
    const postedR3New = posted.at(-1)!;
    const atR3New = { thread: postedR3New.thread, n: 1, ts: postedR3New.ts };
    await Promise.all([handoverNext.load(), handoverNext.load()]);
    await handoverNext.written();
    const afterHandover = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ id: string; state: string; patch?: unknown }>;
    assert.equal(afterHandover.find((x) => x.id === "mcp_r3_closed")?.state, "declined", "closed seed scrubbed on handover load");
    assert.equal(afterHandover.find((x) => x.id === "mcp_r3_closed")?.patch, undefined, "closed seed secret scrubbed");
    assert.ok(readFileSync(asksFile, "utf8").includes("r3-new-secret"), "new ask posted by retiring process preserved");
    assert.equal(handoverNext.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, postedR3New.card, atR3New), null, "new ask remains approvable after handover");

    // 9. Round 3 P1-2: uncommitted ask stays askGone while initial save is held, for both failure and success.
    liveCards.clear();
    writeFileSync(asksFile, "[]");
    const asksUncomm = makeAsks();
    await asksUncomm.load();
    const [toolUncomm] = mcpServerTools(asksUncomm);
    const origWrite = PrivateFile.prototype.write;
    try {
      // 9a. Held write fails -> rejected with cannot persist, withdrawn, click ignored.
      const enteredFail = Promise.withResolvers<void>();
      const gateFail = Promise.withResolvers<void>();
      let holdFail = true;
      PrivateFile.prototype.write = function (this: PrivateFile, data: string | Uint8Array): Promise<void> {
        if (this.path === asksFile && holdFail) {
          holdFail = false;
          enteredFail.resolve();
          return gateFail.promise.then(() => { throw Object.assign(new Error("EIO"), { code: "EIO" }); });
        }
        return origWrite.call(this, data);
      };
      const cfgBeforeFail = JSON.stringify(config.raw());
      const noticesBeforeFail = notices.length;
      const withdrawnBeforeFail = withdrawn.length;
      const failRun = toolUncomm!.run!("sess-uncomm-fail", { action: "upsert", args: { name: "ufail", ...validEntry("ufail", { TOKEN: "ufail-secret" }) } });
      await enteredFail.promise;
      const postedFail = posted.at(-1)!;
      const atFail = { thread: postedFail.thread, n: 1, ts: postedFail.ts };
      assert.equal(asksUncomm.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, postedFail.card, atFail)?.errorCode?.key, "station.refused.mcp.askGone", "uncommitted ask rejected while write is held (fail)");
      asksUncomm.chosen({ email: "o@example.com" }, postedFail.card, "Approve", atFail, "confirm");
      assert.equal(JSON.stringify(config.raw()), cfgBeforeFail, "chosen ignored while write is held (fail)");
      assert.equal(notices.length, noticesBeforeFail);
      gateFail.resolve();
      await assert.rejects(() => failRun, /cannot persist/);
      assert.equal(withdrawn.length, withdrawnBeforeFail + 1, "failed initial write withdraws card");
      assert.equal(asksUncomm.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, postedFail.card, atFail)?.errorCode?.key, "station.refused.mcp.askGone");
      assert.equal(JSON.stringify(config.raw()), cfgBeforeFail);
      assert.equal(notices.length, noticesBeforeFail);
      await asksUncomm.written();

      // 9b. Held write succeeds -> ignored while held, approvable and applied after write completes.
      const enteredOk = Promise.withResolvers<void>();
      const gateOk = Promise.withResolvers<void>();
      let holdOk = true;
      PrivateFile.prototype.write = function (this: PrivateFile, data: string | Uint8Array): Promise<void> {
        if (this.path === asksFile && holdOk) {
          holdOk = false;
          enteredOk.resolve();
          return gateOk.promise.then(() => origWrite.call(this, data));
        }
        return origWrite.call(this, data);
      };
      const okRun = toolUncomm!.run!("sess-uncomm-ok", { action: "upsert", args: { name: "uok", ...validEntry("uok", { TOKEN: "uok-secret" }) } });
      await enteredOk.promise;
      const postedOk = posted.at(-1)!;
      const atOk = { thread: postedOk.thread, n: 1, ts: postedOk.ts };
      assert.equal(asksUncomm.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, postedOk.card, atOk)?.errorCode?.key, "station.refused.mcp.askGone", "uncommitted ask rejected while write is held (ok)");
      asksUncomm.chosen({ email: "o@example.com" }, postedOk.card, "Approve", atOk, "confirm");
      assert.equal(JSON.stringify(config.raw()), cfgBeforeFail, "chosen ignored while write is held (ok)");
      gateOk.resolve();
      const okRes = JSON.parse(await okRun) as { card: string };
      assert.equal(okRes.card, "posted");
      assert.equal(asksUncomm.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, postedOk.card, atOk), null, "committed ask becomes approvable after write resolves");
      asksUncomm.chosen({ email: "o@example.com" }, postedOk.card, "Approve", atOk, "confirm");
      await asksUncomm.written();
      await settle();
      assert.equal(notices.length, noticesBeforeFail + 1, "uncomm ok notice");
      assert.ok(JSON.stringify(config.raw()).includes("uok-secret"), "approved ask applies config after commit");
    } finally {
      PrivateFile.prototype.write = origWrite;
    }

    // 10. Round 3 P1-5: SQLite read error preserves live ask and secret, and upgrades unrelated prune to full reconcile.
    liveCards.clear();
    writeFileSync(asksFile, "[]");
    const asksErr = makeAsks();
    await asksErr.load();
    const [toolErr] = mcpServerTools(asksErr);
    await toolErr!.run!("sess-err", { action: "upsert", args: { name: "errsrv", ...validEntry("errsrv", { TOKEN: "err-keep-secret" }) } });
    const postedErr = posted.at(-1)!;
    const atErr = { thread: postedErr.thread, n: 1, ts: postedErr.ts };
    throwPending = true;
    try {
      asksErr.pruneEnded(postedErr.thread);
      await asksErr.load();
      assert.ok(readFileSync(asksFile, "utf8").includes("err-keep-secret"), "SQLite error must preserve live ask secret");
      assert.equal(asksErr.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, postedErr.card, atErr), null, "SQLite error must keep ask pending");
    } finally {
      throwPending = false;
    }
    liveCards.clear();
    asksErr.pruneEnded(999);
    await asksErr.written();
    assert.ok(!readFileSync(asksFile, "utf8").includes("err-keep-secret"), "recovery pruneEnded upgrades to full reconcile and scrubs ended secret");

    // 11. Round 3 P2-2: failed decision scrub and prune scrub retain dirty flag and retry on written()/pruneEnded().
    if (canChmod) {
      liveCards.clear();
      writeFileSync(asksFile, "[]");
      const asksRetry = makeAsks();
      await asksRetry.load();
      const [toolRetry] = mcpServerTools(asksRetry);
      await toolRetry!.run!("sess-retry-dec", { action: "upsert", args: { name: "rdec", ...validEntry("rdec", { TOKEN: "retry-decline-secret" }) } });
      const postedDec = posted.at(-1)!;
      const atDec = { thread: postedDec.thread, n: 1, ts: postedDec.ts };
      chmodSync(dir, 0o500);
      try {
        asksRetry.chosen({ email: "o@example.com" }, postedDec.card, "Refuse", atDec, "decline");
        await asksRetry.written();
      } finally {
        chmodSync(dir, 0o700);
      }
      assert.ok(readFileSync(asksFile, "utf8").includes("retry-decline-secret"), "failed scrub left old secret on disk while dir unwritable");
      await asksRetry.written();
      assert.ok(!readFileSync(asksFile, "utf8").includes("retry-decline-secret"), "written() retries dirty decision scrub after dir recovers");

      await toolRetry!.run!("sess-retry-prune", { action: "upsert", args: { name: "rprune", ...validEntry("rprune", { TOKEN: "retry-prune-secret" }) } });
      const postedPrune = posted.at(-1)!;
      liveCards.clear();
      chmodSync(dir, 0o500);
      try {
        asksRetry.pruneEnded(postedPrune.thread);
        await asksRetry.written();
      } finally {
        chmodSync(dir, 0o700);
      }
      assert.ok(readFileSync(asksFile, "utf8").includes("retry-prune-secret"), "failed prune scrub left secret on disk while dir unwritable");
      asksRetry.pruneEnded(999);
      await asksRetry.written();
      assert.ok(!readFileSync(asksFile, "utf8").includes("retry-prune-secret"), "pruneEnded() retries dirty scrub after dir recovers");
    }

    // 12. Round 4 P2-A: same session posting on two different threads keeps both pending asks before and after reload.
    liveCards.clear();
    writeFileSync(asksFile, "[]");
    const ctPosted: { thread: number; ts: string; card: Record<string, unknown> }[] = [];
    let ctThread = 10;
    let ctSeq = 1;
    let ctWithdrawn = 0;
    const makeCrossThreadAsks = () =>
      new ManagedMcpAsks({
        managedMcp: mgr,
        config,
        data: dir,
        wsOf: (s) => (s === "sess-ct" ? "ws-1" : null),
        cards: {
          post: async (_session, _text, card) => {
            const thread = ctThread;
            const ts = `1700000200.${ctSeq++}`;
            const askId = String((card as { mcpServer?: { ask?: string } }).mcpServer?.ask ?? "");
            liveCards.add(`${thread}:${ts}:${askId}`);
            ctPosted.push({ thread, ts, card: card as Record<string, unknown> });
            return { thread, ts };
          },
          isPending: (thread, ts, askId) => liveCards.has(`${thread}:${ts}:${askId}`),
          withdraw: () => { ctWithdrawn += 1; },
        },
        notify: () => {},
      });
    const asksCt = makeCrossThreadAsks();
    await asksCt.load();
    const [toolCt] = mcpServerTools(asksCt);
    ctThread = 10;
    const ctRes1 = JSON.parse(await toolCt!.run!("sess-ct", { action: "upsert", args: { name: "ct1", ...validEntry("ct1", { TOKEN: "ct-secret-10" }) } })) as { card: string };
    ctThread = 11;
    const ctRes2 = JSON.parse(await toolCt!.run!("sess-ct", { action: "upsert", args: { name: "ct2", ...validEntry("ct2", { TOKEN: "ct-secret-11" }) } })) as { card: string };
    assert.equal(ctRes1.card, "posted");
    assert.equal(ctRes2.card, "posted");
    assert.equal(ctWithdrawn, 0, "cross-thread posting must not withdraw prior card");
    const ctSaved = JSON.parse(readFileSync(asksFile, "utf8")) as Array<{ thread: number; state: string }>;
    assert.equal(ctSaved.filter((x) => x.state === "asked").length, 2, "both cross-thread asks persisted");
    const atCt1 = { thread: ctPosted[0]!.thread, n: 1, ts: ctPosted[0]!.ts };
    const atCt2 = { thread: ctPosted[1]!.thread, n: 1, ts: ctPosted[1]!.ts };
    assert.equal(asksCt.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, ctPosted[0]!.card, atCt1), null, "thread 10 ask stays pending before reload");
    assert.equal(asksCt.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, ctPosted[1]!.card, atCt2), null, "thread 11 ask stays pending before reload");
    const asksCtReload = makeCrossThreadAsks();
    await asksCtReload.load();
    assert.equal(asksCtReload.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, ctPosted[0]!.card, atCt1), null, "thread 10 ask stays pending after reload");
    assert.equal(asksCtReload.may({ role: "owner", workspace: "ws-1", email: "o@example.com" }, ctPosted[1]!.card, atCt2), null, "thread 11 ask stays pending after reload");

    await mgr.close();
  } finally {
    hearLines(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
