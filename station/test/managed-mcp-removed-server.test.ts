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

test("removed MCP server returns actionable message naming replacement server instead of unknown tool", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(clock.setTime(10_000_000));
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-removed-"));
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
  let peerOnline = true;
  let peerHasMonoidGarden = true;
  try {
    const cfg = new ConfigFile(dir);
    const mgr = new ManagedMcp({
      config: cfg,
      makeClient: () => ({
        connect: async () => [tool("whoami")],
        listTools: async () => [tool("whoami")],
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

    const mount = "MonoidGarden=MonoidGarden@668efec48052";
    const beforeMounts = mgr.mountsFor("ws-1");
    assert.deepEqual(beforeMounts, [mount]);

    // Transient disconnect within 15m grace keeps mount set unchanged (no warm process churn).
    peerOnline = false;
    await mgr.syncWorkspace("ws-1");
    await Effect.runPromise(clock.adjust(60_000));
    assert.deepEqual(mgr.mountsFor("ws-1"), beforeMounts, "mount set stays stable during 15m grace");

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

    const afterMounts = mgr.mountsFor("ws-1");
    assert.deepEqual(afterMounts, ["garden=garden"]);
    assert.notDeepEqual(afterMounts, beforeMounts, "mount set changes when server is replaced");

    const msg = mgr.missingServerMessage("ws-1", mount, "whoami");
    assert.ok(msg, "missingServerMessage returns guidance when server is removed");
    assert.match(msg, /sf-MonoidGarden/);
    assert.match(msg, /removed or renamed/);
    assert.match(msg, /new turn/);
    assert.match(msg, /sf-garden/);

    const noRepl = mgr.missingServerMessage("ws-1", mount, "only_on_old_server");
    assert.ok(noRepl);
    assert.doesNotMatch(noRepl, /sf-garden/);

    // Verify McpEndpoint surfaces the actionable message as an isError tool result instead of -32602 unknown tool.
    const endpoint = new McpEndpoint(
      (t) => (t === "tok-1" ? "s1" : undefined),
      [],
      undefined,
      undefined,
      {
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

    await mgr.close();
  } finally {
    Effect.runSync(Scope.close(scope, undefined as any));
    rmSync(dir, { recursive: true, force: true });
  }
});
