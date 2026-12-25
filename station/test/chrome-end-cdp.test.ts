// Real WebSocket `connectCdp` lifecycle, per-request abort, close-race, and send-error regressions (no sleeps).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { connectCdp } from "../src/browser/cdp.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function wsAccept(key: string): string {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function readHttpUpgradeKey(sock: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    const onData = (chunk: Buffer) => {
      raw += chunk.toString("latin1");
      if (!raw.includes("\r\n\r\n")) return;
      sock.off("data", onData);
      const match = /sec-websocket-key:\s*([^\r\n]+)/i.exec(raw);
      if (!match) reject(new Error("missing sec-websocket-key"));
      else resolve(match[1]!.trim());
    };
    sock.on("data", onData);
    sock.once("error", reject);
  });
}

test("N3: connectCdp aborts pending request immediately and clears timer without closing connection", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as { port: number };
  let received = 0;
  let resolveFirst!: () => void;
  const firstSeen = new Promise<void>((r) => (resolveFirst = r));
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      received++;
      if (msg.method === "Target.getTargets") resolveFirst();
      else if (msg.method === "Browser.getVersion") ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/test" } }));
    });
  });
  const cdp = await connectCdp(`ws://127.0.0.1:${addr.port}/devtools/browser/test`);
  try {
    const ac = new AbortController();
    const pending = cdp.send("Target.getTargets", {}, undefined, { signal: ac.signal, timeoutMs: 30_000 });
    await firstSeen;
    const t0 = performance.now();
    ac.abort();
    await assert.rejects(pending, /aborted/);
    assert.ok(performance.now() - t0 < 2_000, "abort should reject promptly, not wait for timeout");
    const ver = await cdp.send("Browser.getVersion", {}, undefined, { timeoutMs: 5_000 });
    assert.equal(ver.product, "Chrome/test");
    assert.equal(received, 2);

    const pre = new AbortController();
    pre.abort();
    await assert.rejects(cdp.send("Target.getTargets", {}, undefined, { signal: pre.signal }), /aborted/);
    assert.equal(received, 2);
  } finally {
    cdp.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test("connectCdp rejects send immediately with closed when WS enters CLOSING state before TCP close, then resolves closed", async () => {
  const sockets = new Set<Socket>();
  let serverSock: Socket | null = null;
  const srv = createTcpServer({ allowHalfOpen: true }, (sock) => {
    sockets.add(sock);
    serverSock = sock;
    sock.on("error", () => {});
    sock.on("close", () => sockets.delete(sock));
    void readHttpUpgradeKey(sock).then((key) => {
      const head =
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`;
      // Send HTTP 101 + WS Close frame (code 1000) while holding server write-side open so ws.readyState stays CLOSING until server FIN.
      const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xe8]);
      sock.write(Buffer.concat([Buffer.from(head, "latin1"), closeFrame]));
    }).catch(() => sock.destroy());
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;

  let cdp: Awaited<ReturnType<typeof connectCdp>> | null = null;
  try {
    cdp = await connectCdp(`ws://127.0.0.1:${port}/devtools/browser/closing-in-101`);
    // On unpatched cdp.ts, ws.send() silently drops frames in CLOSING state and hangs until timeoutMs ("did not answer").
    const t0 = performance.now();
    await assert.rejects(
      cdp.send("Target.getTargets", {}, undefined, { timeoutMs: 250 }),
      /DevTools connection closed/,
    );
    assert.ok(performance.now() - t0 < 200, "send on CLOSING socket must reject immediately without waiting for timeout");
    const s = serverSock as Socket | null;
    s?.end();
    await cdp.closed;
  } finally {
    cdp?.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("connectCdp settles closed when server sends HTTP 101 + WS Close + TCP FIN in one write", async () => {
  const sockets = new Set<Socket>();
  const srv = createTcpServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => sockets.delete(sock));
    void readHttpUpgradeKey(sock).then((key) => {
      const head =
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`;
      const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xe8]);
      sock.end(Buffer.concat([Buffer.from(head, "latin1"), closeFrame]));
    }).catch(() => sock.destroy());
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;

  let cdp: Awaited<ReturnType<typeof connectCdp>> | null = null;
  try {
    cdp = await connectCdp(`ws://127.0.0.1:${port}/devtools/browser/immediate-close`);
    await cdp.closed;
    await assert.rejects(cdp.send("Browser.getVersion", {}, undefined, { timeoutMs: 500 }), /DevTools connection closed/);
  } finally {
    cdp?.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("connectCdp send serialization failure returns rejected promise without leaking pending state, timer, or unhandled rejection", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as AddressInfo;

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);

  const cdp = await connectCdp(`ws://127.0.0.1:${addr.port}/devtools/browser/serialize-err`);
  try {
    const ac = new AbortController();
    let syncErr: unknown = null;
    let sendPromise: Promise<unknown> | null = null;
    try {
      sendPromise = cdp.send("Runtime.evaluate", { bad: 1n } as unknown as object, undefined, {
        signal: ac.signal,
        timeoutMs: 250,
      });
    } catch (e) {
      syncErr = e;
    }
    assert.equal(syncErr, null, "cdp.send must return a rejected promise rather than throwing synchronously");
    assert.ok(sendPromise !== null);
    await assert.rejects(sendPromise, TypeError);

    // Abort and close immediately: no orphaned promise, timer, or abort listener may trigger unhandledRejection.
    ac.abort();
    cdp.close();
    await nextTurn();
    await nextTurn();
    assert.deepEqual(unhandled, [], "serialization failure must not leak an orphaned pending promise");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    cdp.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test("connectCdp rejects immediately when server drops TCP during WebSocket handshake without response", async () => {
  const srv = createTcpServer((sock) => {
    sock.once("data", () => sock.destroy());
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;

  try {
    const t0 = performance.now();
    await assert.rejects(connectCdp(`ws://127.0.0.1:${port}/devtools/browser/drop`));
    assert.ok(performance.now() - t0 < 2_000, "dropped handshake must fail immediately");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("connectCdp clears event listeners on close and ignores listeners added after close", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as AddressInfo;
  let serverWs: import("ws").WebSocket | null = null;
  wss.on("connection", (ws) => { serverWs = ws; });

  const cdp = await connectCdp(`ws://127.0.0.1:${addr.port}/devtools/browser/listeners`);
  try {
    let seen = 0;
    const offBefore = cdp.on(() => { seen++; });
    cdp.close();
    await cdp.closed;
    const offAfter = cdp.on(() => { seen++; });
    offBefore();
    offAfter();
    assert.equal(seen, 0);
    assert.ok(serverWs !== null);
  } finally {
    cdp.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
