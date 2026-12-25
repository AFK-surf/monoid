import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Effect, Exit, Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { ConfigFile } from "../src/ops/config.ts";
import { MCP_CATALOG_FILE, ManagedMcp } from "../src/tools/managed-mcp.ts";
import type { McpClient } from "../src/tools/managed-mcp-client.ts";

const tick = () => new Promise<void>((r) => setImmediate(r));

test("same-generation onExit during failing connect counts once and trips circuit breaker after 5 attempts", async (t) => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-double-fail-"));
  t.after(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });

  const config = new ConfigFile(dir);
  config.update((raw) => {
    raw.mcpServers = { flaky: { command: "fake-stdio" } };
  });

  let attempts = 0;
  let mgr: ManagedMcp | null = null;
  try {
    mgr = new ManagedMcp({
      config,
      clock,
      makeClient: (_name, _cfg, events): McpClient => ({
        connect: async () => {
          attempts++;
          const err = new Error(`exited with code 1 (attempt #${attempts})`);
          // Mirrors StdioMcpClient.handleExit: emits onExit AND rejects the in-flight connect() request.
          events.onExit?.(err);
          throw err;
        },
        listTools: async () => [],
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
        close: async () => {},
      }),
    });

    await mgr.start();
    assert.equal(attempts, 1);
    assert.equal(mgr.view()[0]?.status, "reconnecting");

    // Exact BACKOFF_MS schedule: 1s -> attempt 2, 2s -> attempt 3, 4s -> attempt 4, 8s -> attempt 5 (trips breaker).
    for (const [ms, expectedAttempts, expectedStatus] of [
      [1_000, 2, "reconnecting"],
      [2_000, 3, "reconnecting"],
      [4_000, 4, "reconnecting"],
      [8_000, 5, "failed"],
    ] as const) {
      await Effect.runPromise(clock.adjust(`${ms} millis`));
      await tick();
      await tick();
      assert.equal(attempts, expectedAttempts, `expected ${expectedAttempts} attempts after +${ms}ms`);
      assert.equal(mgr.view()[0]?.status, expectedStatus, `expected status ${expectedStatus} after attempt ${expectedAttempts}`);
    }

    // Circuit breaker stays open after attempt 5.
    await Effect.runPromise(clock.adjust("120000 millis"));
    await tick();
    assert.equal(attempts, 5);
  } finally {
    await mgr?.close();
  }
});

test("duplicate same-generation onExit after connect counts once and closes stale client", async (t) => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-dup-exit-"));
  t.after(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });

  const config = new ConfigFile(dir);
  config.update((raw) => {
    raw.mcpServers = { srv: { command: "fake-stdio" } };
  });

  let attempts = 0;
  let firstClosed = 0;
  let fireFirstExit: ((err: Error) => void) | undefined;
  let mgr: ManagedMcp | null = null;
  try {
    mgr = new ManagedMcp({
      config,
      clock,
      makeClient: (_name, _cfg, events): McpClient => {
        const idx = ++attempts;
        if (idx === 1) fireFirstExit = events.onExit;
        return {
          connect: async () => [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }],
          listTools: async () => [],
          callTool: async () => ({ content: [{ type: "text", text: "pong" }] }),
          close: async () => {
            if (idx === 1) firstClosed += 1;
          },
        };
      },
    });

    await mgr.start();
    assert.equal(attempts, 1);
    assert.equal(mgr.view()[0]?.status, "ready");

    // Fire two same-generation exits on client #1; second must be ignored and backoff must remain 1s (not 2s).
    fireFirstExit?.(new Error("eof 1"));
    fireFirstExit?.(new Error("eof 2"));
    assert.equal(firstClosed, 1, "stale client must be closed once on unexpected exit");
    assert.equal(mgr.view()[0]?.status, "reconnecting");

    await Effect.runPromise(clock.adjust("1000 millis"));
    await tick();
    await tick();
    assert.equal(attempts, 2, "1s backoff must trigger reconnect (proving failure count stayed 1)");
    assert.equal(mgr.view()[0]?.status, "ready");
  } finally {
    await mgr?.close();
  }
});

test("close during start catalog load prevents late server activation, exposed tools, or post-close callbacks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-close-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(
    join(dir, MCP_CATALOG_FILE),
    JSON.stringify({
      v: 1,
      local: { srv: { tools: [{ name: "cached_tool", description: "cached", inputSchema: { type: "object", properties: {} } }] } },
      peers: {},
    }),
  );

  const config = new ConfigFile(dir);
  config.update((raw) => {
    raw.mcpServers = { srv: { command: "fake-stdio" } };
  });

  let connects = 0;
  let closedDone = false;
  let callbacksAfterClose = 0;

  const mgr = new ManagedMcp({
    config,
    dataDir: dir,
    onStatusChanged: () => {
      if (closedDone) callbacksAfterClose += 1;
    },
    makeClient: (): McpClient => ({
      connect: async () => {
        connects += 1;
        return [{ name: "live_tool", description: "live", inputSchema: { type: "object", properties: {} } }];
      },
      listTools: async () => [],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      close: async () => {},
    }),
  });

  // Start loads catalog asynchronously; close immediately before loadCatalog finishes.
  const starting = mgr.start();
  await mgr.close();
  closedDone = true;
  await starting;

  // Post-close calls must remain no-ops.
  await mgr.syncConfig();
  await mgr.clearDynamicServer("comma:c1");
  await mgr.reload("srv");

  assert.equal(connects, 0, "closed manager must not connect servers");
  assert.equal(mgr.exposed().length, 0, "closed manager must not re-expose cached or live tools");
  assert.equal(callbacksAfterClose, 0, "closed manager must not fire onStatusChanged after close()");
});

test("reload while stopped does not flash connecting, and concurrent close() calls await full teardown", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-stop-close-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const config = new ConfigFile(dir);
  config.update((raw) => {
    raw.mcpServers = { srv: { command: "fake-stdio" } };
  });

  let blockClose = false;
  let closeStarted = Promise.withResolvers<void>();
  let releaseClose = Promise.withResolvers<void>();

  const mgr = new ManagedMcp({
    config,
    makeClient: (): McpClient => ({
      connect: async () => [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }],
      listTools: async () => [],
      callTool: async () => ({ content: [{ type: "text", text: "pong" }] }),
      close: async () => {
        if (blockClose) {
          closeStarted.resolve();
          await releaseClose.promise;
        }
      },
    }),
  });

  await mgr.start();
  assert.equal(mgr.view()[0]?.status, "ready");

  await mgr.stop();
  assert.equal(mgr.view()[0]?.status, "stopped");

  // Reloading while stopped must NOT synchronously flip status to "connecting".
  const reloadPromise = mgr.reload("srv");
  assert.equal(mgr.view()[0]?.status, "stopped", "reload while stopped must not flash connecting");
  await reloadPromise;
  assert.equal(mgr.view()[0]?.status, "stopped");

  // Restart, then verify two concurrent close() calls both wait until client.close() finishes.
  await mgr.start();
  assert.equal(mgr.view()[0]?.status, "ready");

  blockClose = true;
  let c1Done = false;
  let c2Done = false;
  const c1 = mgr.close().then(() => { c1Done = true; });
  await closeStarted.promise;
  const c2 = mgr.close().then(() => { c2Done = true; });
  await tick();
  await tick();

  assert.equal(c1Done, false);
  assert.equal(c2Done, false, "second concurrent close() must wait for shutdown teardown to complete");

  releaseClose.resolve();
  await Promise.all([c1, c2]);
  assert.equal(c1Done, true);
  assert.equal(c2Done, true);
});
