import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { RemoteMcpClient, StdioMcpClient } from "../src/tools/managed-mcp-client.ts";

function spyWallAfter() {
  const orig = wall.after;
  const active = new Map<number, () => void>();
  let nextId = 1;
  let lastId = 0;
  wall.after = (ms: number, f: () => void) => {
    const tid = nextId++;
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
    fireLast: () => {
      const fn = active.get(lastId);
      assert.ok(fn, "expected an active wall.after timer");
      fn();
    },
    fireAll: () => {
      for (const fn of [...active.values()]) fn();
    },
    restore: () => {
      wall.after = orig;
    },
  };
}

async function flushTurns(count = 6): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
  }
}

function makeTrackedResponse(bodyText: string, init: ResponseInit): { response: Response; cancelled: () => boolean } {
  let wasCancelled = false;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bodyText.length > 0) controller.enqueue(enc.encode(bodyText));
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return {
    response: new Response(stream, init),
    cancelled: () => wasCancelled,
  };
}

test("RemoteMcpClient SSE: clean EOF before endpoint rejects immediately without waiting for handshake timeout", async () => {
  const timers = spyWallAfter();
  let exitCalls = 0;
  const fetchImpl = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );

  const client = new RemoteMcpClient(
    "eof-before-endpoint",
    { type: "sse", url: "https://mcp.example/sse" },
    { onExit: () => { exitCalls += 1; } },
    fetchImpl as any,
  );

  try {
    let settled = false;
    let caught: unknown = null;
    const connecting = client.connect().then(
      () => { settled = true; },
      (err) => {
        settled = true;
        caught = err;
      },
    );
    await flushTurns();
    const settledBeforeTimer = settled;
    if (!settled) timers.fireAll();
    await connecting;

    assert.equal(settledBeforeTimer, true, "openSse must reject immediately on EOF before endpoint instead of waiting for handshake timeout");
    assert.match(String(caught), /SSE stream closed by server/);
    assert.equal(timers.activeCount(), 0, "handshake timer must be cleaned up");
    assert.equal(exitCalls, 0, "failed connect must not fire a separate onExit after connect rejects");
  } finally {
    await client.close();
    timers.restore();
  }
});

test("RemoteMcpClient SSE: invalid endpoint URL aborts and cancels the background SSE stream immediately", async () => {
  const timers = spyWallAfter();
  const enc = new TextEncoder();
  let streamCancelled = false;
  let streamSignal: AbortSignal | undefined;
  let exitCalls = 0;

  const fetchImpl = async (_url: string | URL, init?: RequestInit) => {
    streamSignal = init?.signal ?? undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("event: endpoint\ndata: http://[::1\n\n"));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const client = new RemoteMcpClient(
    "bad-endpoint",
    { type: "sse", url: "https://mcp.example/sse" },
    { onExit: () => { exitCalls += 1; } },
    fetchImpl as any,
  );

  try {
    await assert.rejects(() => client.connect(), /Invalid URL/);
    await flushTurns();
    assert.equal(streamSignal?.aborted, true, "background SSE fetch signal must be aborted on invalid endpoint");
    assert.equal(streamCancelled, true, "background SSE reader must be cancelled on invalid endpoint");
    assert.equal(timers.activeCount(), 0);
    assert.equal(exitCalls, 0);
  } finally {
    await client.close();
    timers.restore();
  }
});

test("RemoteMcpClient SSE: unexpected stream drop closes client so subsequent calls fail immediately and onExit fires once", async () => {
  const timers = spyWallAfter();
  const enc = new TextEncoder();
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let toolPosts = 0;
  let exitCalls = 0;

  const fetchImpl = async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamCtrl = controller;
          controller.enqueue(enc.encode("event: endpoint\ndata: /messages\n\n"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "initialize") {
      streamCtrl!.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } })}\n\n`));
      return new Response(null, { status: 202 });
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/list") {
      streamCtrl!.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } })}\n\n`));
      return new Response(null, { status: 202 });
    }
    toolPosts += 1;
    assert.equal(String(url), "https://mcp.example/messages");
    return new Response(null, { status: 202 });
  };

  const client = new RemoteMcpClient(
    "drop-terminal",
    { type: "sse", url: "https://mcp.example/sse" },
    { onExit: () => { exitCalls += 1; } },
    fetchImpl as any,
  );

  try {
    await client.connect();
    streamCtrl!.close();
    await flushTurns();
    assert.equal(exitCalls, 1, "unexpected stream drop must invoke onExit once");

    let settled = false;
    let caught: unknown = null;
    const call = client.callTool("ping", {}).then(
      () => { settled = true; },
      (err) => {
        settled = true;
        caught = err;
      },
    );
    await flushTurns();
    const settledImmediately = settled;
    if (!settled) timers.fireAll();
    await call;

    assert.equal(settledImmediately, true, "callTool after unexpected SSE drop must fail immediately instead of hanging until timeout");
    assert.equal(toolPosts, 0, "callTool after unexpected SSE drop must not POST to dead endpoint");
    assert.match(String(caught), /closed/);
    assert.equal(timers.activeCount(), 0);
    assert.equal(exitCalls, 1);
  } finally {
    await client.close();
    timers.restore();
  }
});

test("RemoteMcpClient: cancels unread response bodies, parses trailing SSE line at EOF, and enforces 12 MiB limit across multi-line data events", async () => {
  const timers = spyWallAfter();
  const enc = new TextEncoder();

  try {
    // (a) SSE open failure, notify, POST 202/500, and HTTP close DELETE all cancel unread response bodies.
    {
      const openErr = makeTrackedResponse("service unavailable", { status: 503 });
      const badOpen = new RemoteMcpClient("sse-503", { type: "sse", url: "https://mcp.example/sse" }, {}, (async () => openErr.response) as any);
      await assert.rejects(() => badOpen.connect(), /HTTP 503/);
      await flushTurns();
      assert.equal(openErr.cancelled(), true, "non-OK openSse response body must be cancelled");

      let sseCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const postBodies: Array<() => boolean> = [];
      let failToolPost = false;
      const sseFetch = async (_url: string | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                sseCtrl = controller;
                controller.enqueue(enc.encode("event: endpoint\ndata: /rpc\n\n"));
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        const tracked = makeTrackedResponse("accepted", { status: failToolPost ? 500 : 202 });
        postBodies.push(tracked.cancelled);
        if (body.method === "initialize") {
          sseCtrl!.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } })}\n\n`));
        } else if (body.method === "tools/list") {
          sseCtrl!.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } })}\n\n`));
        } else if (body.method === "tools/call" && !failToolPost) {
          sseCtrl!.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } })}\n\n`));
        }
        return tracked.response;
      };
      const sseClient = new RemoteMcpClient("sse-drain", { type: "sse", url: "https://mcp.example/sse" }, {}, sseFetch as any);
      try {
        await sseClient.connect();
        await sseClient.callTool("ping", {});
        failToolPost = true;
        await assert.rejects(() => sseClient.callTool("ping", {}), /HTTP 500/);
        await flushTurns();
        assert.equal(postBodies.length, 5, "expected initialize, initialized notify, tools/list, 202 call, and 500 call POSTs");
        assert.equal(postBodies.every((fn) => fn()), true, "every SSE POST and notify response body must be cancelled");
      } finally {
        await sseClient.close();
      }

      const deleteTracked = makeTrackedResponse("bye", { status: 200 });
      const httpFetch = async (_url: string | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") return deleteTracked.response;
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sid-del" },
          });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const httpClient = new RemoteMcpClient("http-del", { type: "http", url: "https://mcp.example/mcp" }, {}, httpFetch as any);
      await httpClient.connect();
      await httpClient.close();
      await flushTurns();
      assert.equal(deleteTracked.cancelled(), true, "HTTP DELETE close response body must be cancelled");
    }

    // (b) Trailing SSE line without trailing newline at EOF is parsed and flushed.
    {
      const httpFetch = async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        if (body.method === "tools/list") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "tail", inputSchema: { type: "object" } }] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const payload = `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "tail-ok" }] } })}`;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode(payload));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };
      const client = new RemoteMcpClient("http-tail", { type: "http", url: "https://mcp.example/mcp" }, {}, httpFetch as any);
      try {
        await client.connect();
        const reply = await client.callTool("tail", {});
        assert.deepEqual(reply.content, [{ type: "text", text: "tail-ok" }]);
      } finally {
        await client.close();
      }
    }

    // (c) Multi-line data: event exceeding 12 MiB fails with frame limit error and cancels reader.
    {
      let readerCancelled = false;
      const line64k = `data: ${"x".repeat(64 * 1024)}\n`;
      const httpFetch = async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        if (body.method === "tools/list") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "huge", inputSchema: { type: "object" } }] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        let sent = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= 210) {
                controller.enqueue(enc.encode("\n"));
                controller.close();
                return;
              }
              sent += 1;
              controller.enqueue(enc.encode(line64k));
            },
            cancel() {
              readerCancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };
      const client = new RemoteMcpClient("http-huge", { type: "http", url: "https://mcp.example/mcp" }, {}, httpFetch as any);
      try {
        await client.connect();
        await assert.rejects(() => client.callTool("huge", {}), /SSE frame exceeded 12 MiB limit/);
        assert.equal(readerCancelled, true, "oversized multi-line SSE stream must cancel underlying reader");
      } finally {
        await client.close();
      }
    }
  } finally {
    timers.restore();
  }
});

test("RemoteMcpClient HTTP: close() aborts in-flight requests and in-flight session reopen immediately", async () => {
  const timers = spyWallAfter();
  try {
    // (a) In-flight callTool aborts on close().
    {
      const callStarted = Promise.withResolvers<void>();
      let callSignal: AbortSignal | undefined;
      const fetchImpl = async (_url: string | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") return new Response("", { status: 200 });
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sid-1" },
          });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        if (body.method === "tools/list") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "hang", inputSchema: { type: "object" } }] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        callSignal = init?.signal ?? undefined;
        callStarted.resolve();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"));
          }, { once: true });
        });
      };

      const client = new RemoteMcpClient("http-abort-call", { type: "http", url: "https://mcp.example/mcp" }, {}, fetchImpl as any);
      await client.connect();
      let settled = false;
      const call = client.callTool("hang", {}).then(
        () => { settled = true; },
        () => { settled = true; },
      );
      await callStarted.promise;
      await client.close();
      await flushTurns();
      const settledOnClose = settled;
      if (!settled) timers.fireAll();
      await call;
      assert.equal(callSignal?.aborted, true, "close() must abort in-flight HTTP callTool signal");
      assert.equal(settledOnClose, true, "in-flight HTTP callTool must settle immediately on close()");
      assert.equal(timers.activeCount(), 0);
    }

    // (b) In-flight 404 reopen initialize aborts on close().
    {
      const reinitStarted = Promise.withResolvers<void>();
      let initCount = 0;
      let reinitSignal: AbortSignal | undefined;
      const fetchImpl = async (_url: string | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") return new Response("", { status: 200 });
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "initialize") {
          initCount += 1;
          if (initCount === 1) {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), {
              status: 200,
              headers: { "content-type": "application/json", "mcp-session-id": "sid-old" },
            });
          }
          reinitSignal = init?.signal ?? undefined;
          reinitStarted.resolve();
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"));
            }, { once: true });
          });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        if (body.method === "tools/list") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("expired", { status: 404 });
      };

      const client = new RemoteMcpClient("http-abort-reopen", { type: "http", url: "https://mcp.example/mcp" }, {}, fetchImpl as any);
      await client.connect();
      let settled = false;
      const call = client.callTool("ping", {}).then(
        () => { settled = true; },
        () => { settled = true; },
      );
      await reinitStarted.promise;
      await client.close();
      await flushTurns();
      const settledOnClose = settled;
      if (!settled) timers.fireAll();
      await call;
      assert.equal(reinitSignal?.aborted, true, "close() must abort in-flight reopen initialize signal");
      assert.equal(settledOnClose, true, "call waiting on reopen must settle immediately on close()");
      assert.equal(timers.activeCount(), 0);
    }
  } finally {
    timers.restore();
  }
});

test("StdioMcpClient: failed connect() terminates the spawned subprocess instead of leaking it", async () => {
  const script = [
    'const net = require("node:net");',
    'const readline = require("node:readline");',
    'const srv = net.createServer().listen(0, "127.0.0.1");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "init refused" } }) + "\\n");',
    '  }',
    '});',
    'process.on("SIGTERM", () => { srv.close(); process.exit(0); });',
  ].join("\n");

  const client = new StdioMcpClient("stdio-fail-connect", {
    command: process.execPath,
    args: ["-e", script],
  });

  try {
    await assert.rejects(() => client.connect(), /init refused/);
    const child = (client as unknown as { child: ChildProcess | null }).child;
    assert.ok(child, "expected spawned child handle");
    assert.equal(
      child.exitCode !== null || child.signalCode !== null,
      true,
      "StdioMcpClient.connect() failure must terminate the spawned child instead of leaking it",
    );
  } finally {
    const child = (client as unknown as { child: ChildProcess | null }).child;
    await client.close().catch(() => {});
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { child.kill("SIGKILL"); } catch {}
    }
  }
});

test("StdioMcpClient: attaches stdin error listener, rejects async write errors, and makes concurrent close() wait for child exit", async () => {
  const script = [
    'const net = require("node:net");',
    'const readline = require("node:readline");',
    'const srv = net.createServer().listen(0, "127.0.0.1");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");',
    '  } else if (msg.method === "tools/list") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } }) + "\\n");',
    '  }',
    '});',
    'process.on("SIGTERM", () => { process.stderr.write("GOT_TERM\\n"); });',
    'process.on("SIGUSR1", () => { srv.close(); process.exit(0); });',
  ].join("\n");

  const client = new StdioMcpClient("stdio-close-race", {
    command: process.execPath,
    args: ["-e", script],
  });

  let child: ChildProcess | null = null;
  try {
    await client.connect();
    child = (client as unknown as { child: ChildProcess | null }).child;
    assert.ok(child && child.stdin && child.stderr && child.pid, "expected live stdio child");

    // (a) stdin must have an error listener so async EPIPE never crashes the process.
    assert.ok(child.stdin.listenerCount("error") >= 1, "child.stdin must attach an error listener to prevent uncaught EPIPE crash");

    // (b) Concurrent close() callers must both wait until the child exits (not resolve early on `if (this.closed) return`).
    const gotTerm = Promise.withResolvers<void>();
    child.stderr.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes("GOT_TERM")) gotTerm.resolve();
    });

    let close1Done = false;
    let close2Done = false;
    const c1 = client.close().then(() => { close1Done = true; });
    const c2 = client.close().then(() => { close2Done = true; });

    await gotTerm.promise;
    await flushTurns();
    assert.equal(close1Done, false, "first close() must wait for child exit");
    assert.equal(close2Done, false, "second concurrent close() must also wait for child exit");

    process.kill(child.pid, "SIGUSR1");
    await Promise.all([c1, c2]);
    assert.equal(close1Done, true);
    assert.equal(close2Done, true);
    assert.equal(child.exitCode !== null || child.signalCode !== null, true);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { child.kill("SIGKILL"); } catch {}
    }
  }
});

test("StdioMcpClient: async stdin write error rejects callTool cleanly with timer cleanup, and pre-aborted connect() spawns no process", async () => {
  const timers = spyWallAfter();
  const script = [
    'const net = require("node:net");',
    'const readline = require("node:readline");',
    'const srv = net.createServer().listen(0, "127.0.0.1");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");',
    '  } else if (msg.method === "tools/list") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } }) + "\\n");',
    '  }',
    '});',
    'process.on("SIGTERM", () => { srv.close(); process.exit(0); });',
  ].join("\n");

  const abortedClient = new StdioMcpClient("stdio-pre-aborted", {
    command: process.execPath,
    args: ["-e", script],
  });
  const client = new StdioMcpClient("stdio-write-err", {
    command: process.execPath,
    args: ["-e", script],
  });

  try {
    await assert.rejects(() => abortedClient.connect(AbortSignal.abort(new Error("already aborted"))), /already aborted/);
    assert.equal(
      (abortedClient as unknown as { child: ChildProcess | null }).child,
      null,
      "pre-aborted connect() must not spawn a child process",
    );

    await client.connect();
    const child = (client as unknown as { child: ChildProcess | null }).child;
    assert.ok(child && child.stdin, "expected live stdio child");
    const stdin = child.stdin;
    (stdin as unknown as { write: (chunk: unknown, cb?: (err?: Error | null) => void) => boolean }).write = (_chunk, cb) => {
      queueMicrotask(() => {
        const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
        stdin.emit("error", err);
        cb?.(err);
      });
      return false;
    };

    let settled = false;
    let caught: unknown = null;
    const call = client.callTool("echo", {}).then(
      () => { settled = true; },
      (err) => {
        settled = true;
        caught = err;
      },
    );
    await flushTurns();
    const settledBeforeTimer = settled;
    if (!settled) timers.fireAll();
    await call;

    assert.equal(settledBeforeTimer, true, "async stdin write error must reject callTool immediately");
    assert.match(String(caught), /EPIPE/);
    assert.equal(((client as unknown as { pending: Map<number, unknown> }).pending).size, 0, "pending RPC map must be cleared on write error");
    assert.equal(timers.activeCount(), 0, "15m request timer must be cleared on write error");
  } finally {
    await abortedClient.close().catch(() => {});
    await client.close().catch(() => {});
    timers.restore();
  }
});

