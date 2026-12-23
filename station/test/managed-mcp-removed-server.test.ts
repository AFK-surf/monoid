import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import { ConfigFile } from "../src/ops/config.ts";
import { ManagedMcp, toolsCatalogHash } from "../src/tools/managed-mcp.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";
import { normalizeMcpMounts } from "../src/tools/mcp-mounts.ts";

test("removed MCP server returns actionable message, empty-tools server is not reported removed, and session-owned server keeps unknown tool", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(10_000_000));
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-removed-"));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  let peerOnline = true;
  let peerHasMonoidGarden = true;
  try {
    const cfg = new ConfigFile(dir);
    cfg.update((raw) => {
      raw.mcpServers = { empty_srv: { command: "fake", enabled: true } };
    });
    const mgr = new ManagedMcp({
      config: cfg,
      makeClient: (name) => ({
        connect: async () => (name === "empty_srv" ? [] : [tool("whoami")]),
        listTools: async () => (name === "empty_srv" ? [] : [tool("whoami")]),
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
        close: async () => {},
      }),
      workspaces: () => ["ws-1"],
      peers: () => [{ id: "668efec48052", name: "tokyo-mac-studio-0" }],
      ask: async (_st, req) => {
        if (!peerOnline) throw new Error("dial failed");
        if (req.method === "mcp.digest") {
          return { servers: peerHasMonoidGarden ? { MonoidGarden: toolsCatalogHash([tool("whoami")]) } : {} };
        }
        return {
          servers: peerHasMonoidGarden
            ? [{ name: "MonoidGarden", hash: toolsCatalogHash([tool("whoami")]), tools: [tool("whoami")] }]
            : [],
        };
      },
      clock,
    });
    await mgr.start();
    await mgr.syncWorkspace("ws-1");

    // Shared parity vector with Pion `warm_mcp_mounts_test.pion` (`normalize_mcp_mounts`).
    assert.deepEqual(
      normalizeMcpMounts([
        "bbbb22_winnow=winnow@bbbb2222",
        "garden=garden",
        "aaaa11_winnow=winnow@aaaa1111",
        "winnow=winnow@bbbb2222",
        "solo",
      ]),
      ["garden", "solo", "winnow@aaaa1111", "winnow@bbbb2222"],
      "parity vector matches Pion normalize_mcp_mounts",
    );

    // Display-prefix changes across peer online/offline states normalize to the exact same (real, station) key set.
    assert.deepEqual(
      normalizeMcpMounts(["aaaa11_winnow=winnow@aaaa1111", "bbbb22_winnow=winnow@bbbb2222"]),
      normalizeMcpMounts(["aaaa11_winnow=winnow@aaaa1111", "winnow=winnow@bbbb2222"]),
      "peer online state display rename keeps normalized mount set unchanged",
    );

    const mount = "MonoidGarden=MonoidGarden@668efec48052";
    const beforeMounts = normalizeMcpMounts(mgr.mountsFor("ws-1"));
    assert.deepEqual(beforeMounts, ["MonoidGarden@668efec48052"]);

    // Configured local server with empty tools must NOT be reported as removed.
    assert.equal(mgr.missingServerMessage("ws-1", "empty_srv=empty_srv", "ping"), undefined);

    // Transient disconnect within 15m grace keeps normalized mount set unchanged.
    peerOnline = false;
    await mgr.syncWorkspace("ws-1");
    await Effect.runPromise(clock.adjust(60_000));
    assert.deepEqual(normalizeMcpMounts(mgr.mountsFor("ws-1")), beforeMounts, "mount set stays stable during 15m grace");

    // While server exists, an invalid tool name still returns undefined (falls through to unknown tool).
    assert.equal(mgr.missingServerMessage("ws-1", mount, "does_not_exist"), undefined);

    // Peer removes MonoidGarden and local workspace dynamic `garden` is added with `whoami`.
    peerOnline = true;
    peerHasMonoidGarden = false;
    await mgr.syncWorkspace("ws-1");
    await mgr.setDynamicServer("garden:ws-1", {
      name: "garden",
      workspace: "ws-1",
      cfg: { type: "http", url: "https://monoid.garden/mcp", enabled: true, shared: false },
    });

    const afterMounts = normalizeMcpMounts(mgr.mountsFor("ws-1"));
    assert.deepEqual(afterMounts, ["garden"]);
    assert.notDeepEqual(afterMounts, beforeMounts, "normalized mount set changes when server is replaced");

    const msg = mgr.missingServerMessage("ws-1", mount, "whoami");
    assert.ok(msg, "missingServerMessage returns guidance when server is removed");
    assert.match(msg, /sf-MonoidGarden/);
    assert.match(msg, /removed or renamed/);
    assert.match(msg, /new turn/);
    assert.match(msg, /sf-garden/);

    const noRepl = mgr.missingServerMessage("ws-1", mount, "only_on_old_server");
    assert.ok(noRepl);
    assert.doesNotMatch(noRepl, /sf-garden/);

    // Verify McpEndpoint:
    // 1) Removed managed server returns actionable isError tool result instead of -32602 unknown tool.
    // 2) Session-owned server calling an unknown tool STILL returns -32602 unknown tool (never missingServerMessage).
    const endpoint = new McpEndpoint(
      (t) => (t === "tok-1" ? "s1" : undefined),
      [],
      undefined,
      undefined,
      {
        sessionTools: () => ({ tools: [], shadowedServers: new Set(["own_srv"]) }),
        resolveDynamicTool: (_s, name, srv) => mgr.resolveToolFor("ws-1", name, srv),
        missingServerMessage: (_s, srv, toolName) => mgr.missingServerMessage("ws-1", srv, toolName),
      },
    );
    const res = await endpoint.handle(
      "POST",
      "Bearer tok-1",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
      undefined,
      { kind: "server", server: mount },
    );
    const body = res.body as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown };
    assert.equal(body.error, undefined, "no JSON-RPC -32602 error for removed server");
    assert.equal(body.result?.isError, true);
    assert.match(body.result?.content?.[0]?.text ?? "", /sf-MonoidGarden.*sf-garden/);

    const ownRes = await endpoint.handle(
      "POST",
      "Bearer tok-1",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "no_such_tool", arguments: {} } }),
      undefined,
      { kind: "server", server: "own_srv=own_srv" },
    );
    const ownBody = ownRes.body as { error?: { code?: number; message?: string }; result?: unknown };
    assert.equal(ownBody.result, undefined);
    assert.equal(ownBody.error?.code, -32602);
    assert.match(ownBody.error?.message ?? "", /unknown tool/);

    await mgr.close();
  } finally {
    Effect.runSync(Scope.close(scope, undefined as any));
    rmSync(dir, { recursive: true, force: true });
  }
});
