// Lifecycle, socket teardown, and closing guards for openAgentsDoor and isUnixSocketListening:
// upgrades after close() are refused 503, sync throws in part/peer hooks never escape,
// grace timeouts close passthrough streams and half-written sockets while still flushing 503 to wedged calls,
// stalled mid-body /jobs/notify aborts on grace timeout without running the handler, and
// door.close() releases ownPorts with shared-shown refcounting.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { ownPorts } from "../src/ops/own.ts";
import type { DoorRoute } from "../src/parts.ts";
import { type PeerRoute, isUnixSocketListening, mcpSocket, openAgentsDoor } from "../src/tools/http.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";
import { settle } from "./hub-fakes.ts";

const connectTcp = (port: number) =>
  new Promise<ReturnType<typeof createConnection>>((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    sock.once("connect", () => resolve(sock));
    sock.once("error", reject);
  });

const readAll = (sock: ReturnType<typeof createConnection>): Promise<string> =>
  new Promise((resolve) => {
    let data = "";
    sock.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    sock.on("error", () => {});
    sock.once("end", () => resolve(data));
    sock.once("close", () => resolve(data));
  });

test("WebSocket upgrade on open keep-alive connection after door.close() starts is refused 503 without invoking part or peer upgrade", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let partUpgrades = 0;
  let peerUpgrades = 0;

  const mcp = new McpEndpoint(() => "s1", [
    {
      name: "hold",
      description: "",
      inputSchema: {},
      run: async () => {
        started.resolve();
        await release.promise;
        return "ok";
      },
    },
  ]);
  const partRoute: DoorRoute = {
    prefix: "part",
    request: async (_req, res) => {
      res.writeHead(200).end("ok");
    },
    upgrade: async (_req, socket) => {
      partUpgrades++;
      socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
    },
  };
  const peerRoute: PeerRoute = {
    tunnel: async () => null,
    request: async (_req, res) => {
      res.writeHead(200).end("ok");
    },
    upgrade: async (_req, socket) => {
      peerUpgrades++;
      socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
    },
  };

  const door = await openAgentsDoor(
    { port: 0 },
    mcp,
    () => ({ status: 404, body: undefined }),
    () => peerRoute,
    () => [partRoute],
  );
  const sockHold = await connectTcp(door.port);
  const sockPart = await connectTcp(door.port);
  const sockPeer = await connectTcp(door.port);
  try {
    const holdBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold", arguments: {} } });
    const holdReq = `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\nAuthorization: Bearer tok\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(holdBody)}\r\n\r\n${holdBody}`;
    const partReq = `GET /part/ws HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;
    const peerReq = `GET /peer/other/8080/ws HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;

    const holdOut = readAll(sockHold);
    const partOut = readAll(sockPart);
    const peerOut = readAll(sockPeer);

    sockHold.write(holdReq);
    await started.promise;

    // Write partial upgrade lines before close() so closeIdleConnections() keeps both sockets alive.
    const partSplit = partReq.indexOf("\r\n");
    const peerSplit = peerReq.indexOf("\r\n");
    sockPart.write(partReq.slice(0, partSplit));
    sockPeer.write(peerReq.slice(0, peerSplit));
    await settle();

    const closing = door.close(5_000);
    sockPart.write(partReq.slice(partSplit));
    sockPeer.write(peerReq.slice(peerSplit));

    const [partReply, peerReply] = await wall.within(1_000, Promise.all([partOut, peerOut]), "upgrade requests during close must be refused 503");
    assert.match(partReply, /HTTP\/1\.1 503 Service Unavailable[\s\S]*connection: close[\s\S]*station is closing/i);
    assert.match(peerReply, /HTTP\/1\.1 503 Service Unavailable[\s\S]*connection: close[\s\S]*station is closing/i);
    assert.equal(partUpgrades, 0, "part.upgrade must not run once closing is true");
    assert.equal(peerUpgrades, 0, "peer.upgrade must not run once closing is true");

    release.resolve();
    await closing;
    assert.match(await holdOut, /HTTP\/1\.1 200 OK/i);
  } finally {
    release.resolve();
    sockHold.destroy();
    sockPart.destroy();
    sockPeer.destroy();
    await door.close(0);
  }
});

test("synchronous throws in part and peer request/upgrade hooks destroy connections without crashing the server", async () => {
  const partRoute: DoorRoute = {
    prefix: "part",
    request: () => {
      throw new Error("sync part request boom");
    },
    upgrade: () => {
      throw new Error("sync part upgrade boom");
    },
  };
  const peerRoute: PeerRoute = {
    tunnel: async () => null,
    request: () => {
      throw new Error("sync peer request boom");
    },
    upgrade: () => {
      throw new Error("sync peer upgrade boom");
    },
  };

  const door = await openAgentsDoor(
    { port: 0 },
    new McpEndpoint(() => "s1", []),
    () => ({ status: 404, body: undefined }),
    () => peerRoute,
    () => [partRoute],
  );
  try {
    const reqPart = await connectTcp(door.port);
    const reqPartDone = readAll(reqPart);
    reqPart.write(`GET /part/x HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\n\r\n`);
    await wall.within(500, reqPartDone, "sync-throwing part.request should destroy connection");

    const reqPeer = await connectTcp(door.port);
    const reqPeerDone = readAll(reqPeer);
    reqPeer.write(`GET /peer/other/8080/x HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\n\r\n`);
    await wall.within(500, reqPeerDone, "sync-throwing peer.request should destroy connection");

    const upPart = await connectTcp(door.port);
    const upPartDone = readAll(upPart);
    upPart.write(`GET /part/ws HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    await wall.within(500, upPartDone, "sync-throwing part.upgrade should destroy socket");

    const upPeer = await connectTcp(door.port);
    const upPeerDone = readAll(upPeer);
    upPeer.write(`GET /peer/other/8080/ws HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    await wall.within(500, upPeerDone, "sync-throwing peer.upgrade should destroy socket");

    assert.equal((await fetch(`http://127.0.0.1:${door.port}/health`)).status, 200);
  } finally {
    await door.close(0);
  }
});

test("door.close grace timeout closes open passthrough streams while still sending 503 to wedged MCP calls", async () => {
  const mcpStarted = Promise.withResolvers<void>();
  const streamStarted = Promise.withResolvers<void>();
  const mcp = new McpEndpoint(() => "s1", [
    {
      name: "hang",
      description: "",
      inputSchema: {},
      run: async () => {
        mcpStarted.resolve();
        return await new Promise<string>(() => {});
      },
    },
  ]);
  const partRoute: DoorRoute = {
    prefix: "part",
    request: async (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("streaming\n");
      streamStarted.resolve();
      await new Promise<void>(() => {});
    },
    upgrade: async (_req, socket) => {
      socket.destroy();
    },
  };
  const door = await openAgentsDoor(
    { port: 0 },
    mcp,
    () => ({ status: 404, body: undefined }),
    () => null,
    () => [partRoute],
  );
  const streamSock = await connectTcp(door.port);
  try {
    const streamClosed = readAll(streamSock);
    streamSock.write(`GET /part/stream HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\n\r\n`);
    await streamStarted.promise;

    const mcpCall = fetch(door.url, {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hang", arguments: {} } }),
    });
    await mcpStarted.promise;

    await door.close(20);
    await wall.within(500, streamClosed, "passthrough part stream must close when door.close grace timeout fires");

    const res = await mcpCall;
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("connection")?.toLowerCase(), "close");
  } finally {
    streamSock.destroy();
    await door.close(0);
  }
});

test("door.close grace timeout closes partial-header sockets on both TCP and Unix doors instead of waiting for headersTimeout", async () => {
  const mcpStarted = Promise.withResolvers<void>();
  const mcp = new McpEndpoint(() => "s1", [
    {
      name: "hang",
      description: "",
      inputSchema: {},
      run: async () => {
        mcpStarted.resolve();
        return await new Promise<string>(() => {});
      },
    },
  ]);
  const dir = process.platform !== "win32" ? mkdtempSync(join("/tmp", "door-half-")) : null;
  const sockPath = dir ? mcpSocket(dir) : undefined;
  const door = await openAgentsDoor(
    { port: 0 },
    mcp,
    () => ({ status: 404, body: undefined }),
    () => null,
    () => [],
    () => ({ status: 404, body: undefined }),
    sockPath,
  );
  const halfTcp = await connectTcp(door.port);
  const halfUnix = sockPath
    ? await new Promise<ReturnType<typeof createConnection>>((resolve, reject) => {
        const s = createConnection({ path: sockPath });
        s.once("connect", () => resolve(s));
        s.once("error", reject);
      })
    : null;
  try {
    const tcpClosed = readAll(halfTcp);
    const unixClosed = halfUnix ? readAll(halfUnix) : Promise.resolve("");

    // Partial request headers keep both sockets non-idle so closeIdleConnections() skips them.
    halfTcp.write("GET /health HTTP/1.1\r");
    halfUnix?.write("POST /mcp HTTP/1.1\r");
    await settle();

    const mcpCall = fetch(door.url, {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hang", arguments: {} } }),
    });
    await mcpStarted.promise;

    await door.close(20);
    await wall.within(500, tcpClosed, "partial-header TCP socket must close when door.close grace timeout fires");
    await wall.within(500, unixClosed, "partial-header Unix socket must close when door.close grace timeout fires");

    const res = await mcpCall;
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("connection")?.toLowerCase(), "close");
  } finally {
    halfTcp.destroy();
    halfUnix?.destroy();
    await door.close(0);
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

test("door.close releases ownPorts with shared shown-port refcounting, and isUnixSocketListening handles live/dead sockets", async () => {
  const sharedShown = 49991;
  const externalPort = 49992;
  ownPorts.add(externalPort);
  let door1: Awaited<ReturnType<typeof openAgentsDoor>> | null = null;
  let door2: Awaited<ReturnType<typeof openAgentsDoor>> | null = null;
  let door3: Awaited<ReturnType<typeof openAgentsDoor>> | null = null;
  const dir = process.platform !== "win32" ? mkdtempSync(join("/tmp", "door-probe-")) : null;
  try {
    const sockPath = dir ? mcpSocket(dir) : undefined;
    door1 = await openAgentsDoor(
      { port: 0, shown: sharedShown },
      new McpEndpoint(() => "s1", []),
      () => ({ status: 404, body: undefined }),
      () => null,
      () => [],
      () => ({ status: 404, body: undefined }),
      sockPath,
    );
    door2 = await openAgentsDoor(
      { port: 0, shown: sharedShown },
      new McpEndpoint(() => "s1", []),
      () => ({ status: 404, body: undefined }),
    );
    door3 = await openAgentsDoor(
      { port: 0, shown: externalPort },
      new McpEndpoint(() => "s1", []),
      () => ({ status: 404, body: undefined }),
    );

    assert.equal(ownPorts.has(door1.port), true);
    assert.equal(ownPorts.has(door2.port), true);
    assert.equal(ownPorts.has(sharedShown), true);
    if (sockPath) {
      assert.equal(await isUnixSocketListening(sockPath, 500), true, "live 0o600 mcp.sock must report listening");
    }

    await door1.close(0);
    assert.equal(ownPorts.has(door1.port), false, "closed door's ephemeral port must be removed from ownPorts");
    assert.equal(ownPorts.has(sharedShown), true, "shared shown port must remain in ownPorts while door2 is still open");
    assert.equal(ownPorts.has(door2.port), true);
    if (sockPath) {
      assert.equal(await isUnixSocketListening(sockPath, 500), false, "closed door's unlinked mcp.sock must report not listening");
    }

    await door2.close(0);
    assert.equal(ownPorts.has(door2.port), false);
    assert.equal(ownPorts.has(sharedShown), false, "shared shown port must be removed once the last door closes");

    await door3.close(0);
    assert.equal(ownPorts.has(door3.port), false);
    assert.equal(ownPorts.has(externalPort), true, "ports already in ownPorts before openAgentsDoor must stay untouched");
  } finally {
    await door1?.close(0);
    await door2?.close(0);
    await door3?.close(0);
    ownPorts.delete(externalPort);
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
