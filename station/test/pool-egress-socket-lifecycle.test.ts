import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { PoolEgressProxy } from "../src/browser/pool-egress-proxy.ts";
import { PoolEgressTcpProxy, dialUpstreamProxyConnect } from "../src/ops/pool-egress-tcp-proxy.ts";

const tick = () => new Promise<void>((r) => setImmediate(r));

function makeFakeSocket(): Socket {
  const s = new Duplex({
    read() {},
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return s as unknown as Socket;
}

test("PoolEgressProxy keeps an error listener on dialed sockets across connect and returns 502 on immediate reset", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-err-"));
  const sockPath = join(dir, "egress.sock");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dialEntered = Promise.withResolvers<Socket>();
  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: null,
    noteRequest: () => {},
    dial: () => {
      const s = makeFakeSocket();
      queueMicrotask(() => dialEntered.resolve(s));
      return s;
    },
  });
  await proxy.listen();
  t.after(() => proxy.close());

  const client = createConnection(sockPath);
  client.on("error", () => {});
  t.after(() => client.destroy());
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve);
    client.once("error", reject);
  });

  const reply = new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    client.on("data", (c) => chunks.push(c));
    client.once("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
  });

  client.write("CONNECT 93.184.216.34:443 HTTP/1.1\r\nHost: 93.184.216.34:443\r\n\r\n");
  const upstream = await dialEntered.promise;

  // Emit connect and then synchronously emit an error before #dialPinned's awaited continuation attaches #bridge().
  // Without a persistent baseline error listener, Node throws an uncaught 'error' event here.
  assert.doesNotThrow(() => {
    upstream.emit("connect");
    upstream.emit("error", new Error("ECONNRESET right after connect"));
  }, "emitting error immediately after connect must not throw unhandled 'error'");

  assert.equal(upstream.destroyed, true);
  assert.match(await reply, /^HTTP\/1\.1 502 Bad Gateway/, "dead upstream must reply 502 instead of 200");
});

test("PoolEgressProxy aborts in-flight dials immediately on client disconnect and proxy.close()", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-dial-abort-"));
  const sockPath = join(dir, "egress.sock");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dialedIps: string[] = [];
  const dialedSockets: Socket[] = [];
  let onDial: ((s: Socket) => void) | null = null;

  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: null,
    noteRequest: () => {},
    resolve: async () => [{ address: "93.184.216.34" }, { address: "93.184.216.35" }],
    dial: (host) => {
      dialedIps.push(host);
      const s = makeFakeSocket();
      dialedSockets.push(s);
      onDial?.(s);
      return s;
    },
  });
  await proxy.listen();
  t.after(() => proxy.close());

  // Subcase A: client disconnects while dial #1 is pending -> socket #1 destroyed immediately and IP #2 never dialed.
  const firstDial = Promise.withResolvers<Socket>();
  onDial = (s) => firstDial.resolve(s);
  const c1 = createConnection(sockPath);
  c1.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    c1.once("connect", resolve);
    c1.once("error", reject);
  });
  c1.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
  const s1 = await firstDial.promise;
  assert.equal(s1.destroyed, false);

  c1.destroy();
  for (let i = 0; i < 6 && !s1.destroyed; i++) await tick();
  assert.equal(s1.destroyed, true, "in-flight dial socket must be destroyed when client disconnects");
  assert.deepEqual(dialedIps, ["93.184.216.34"], "must not dial subsequent IPs after client disconnected");

  // Subcase B: proxy.close() while dial #2 is pending -> in-flight dial socket is tracked and destroyed immediately.
  const secondDial = Promise.withResolvers<Socket>();
  onDial = (s) => secondDial.resolve(s);
  const c2 = createConnection(sockPath);
  c2.on("error", () => {});
  t.after(() => c2.destroy());
  await new Promise<void>((resolve, reject) => {
    c2.once("connect", resolve);
    c2.once("error", reject);
  });
  c2.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
  const s2 = await secondDial.promise;
  assert.equal(s2.destroyed, false);

  await proxy.close();
  assert.equal(s2.destroyed, true, "proxy.close() must destroy tracked in-flight dial sockets");
});

test("PoolEgressProxy bridge tears down the peer socket on abrupt close in either direction", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-bridge-close-"));
  const sockPath = join(dir, "egress.sock");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const upstreams: Socket[] = [];
  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: null,
    noteRequest: () => {},
    dial: () => {
      const s = makeFakeSocket();
      upstreams.push(s);
      queueMicrotask(() => s.emit("connect"));
      return s;
    },
  });
  await proxy.listen();
  t.after(() => proxy.close());

  const openTunnel = async () => {
    const client = createConnection(sockPath);
    client.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    const established = new Promise<void>((resolve) => {
      let buf = "";
      const onData = (c: Buffer) => {
        buf += c.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          client.off("data", onData);
          resolve();
        }
      };
      client.on("data", onData);
    });
    client.write("CONNECT 93.184.216.34:443 HTTP/1.1\r\nHost: 93.184.216.34:443\r\n\r\n");
    await established;
    const upstream = upstreams.at(-1)!;
    return { client, upstream };
  };

  // Direction 1: client destroys abruptly without FIN -> upstream must be destroyed promptly.
  const t1 = await openTunnel();
  t1.client.destroy();
  for (let i = 0; i < 6 && !t1.upstream.destroyed; i++) await tick();
  assert.equal(t1.upstream.destroyed, true, "abrupt client close must destroy bridged upstream socket");

  // Direction 2: upstream destroys abruptly without EOF -> client socket must close promptly.
  const t2 = await openTunnel();
  t.after(() => t2.client.destroy());
  let clientClosed = false;
  t2.client.once("close", () => { clientClosed = true; });
  t2.upstream.destroy();
  for (let i = 0; i < 6 && !clientClosed; i++) await tick();
  assert.equal(clientClosed, true, "abrupt upstream close must close bridged client socket");
});

test("PoolEgressProxy falls through immediately to next IP when a dialing socket closes without error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-close-dial-"));
  const sockPath = join(dir, "egress.sock");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dialed: string[] = [];
  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: null,
    noteRequest: () => {},
    dialTimeoutMs: 60_000,
    resolve: async () => [{ address: "93.184.216.34" }, { address: "93.184.216.35" }],
    dial: (host) => {
      dialed.push(host);
      const s = makeFakeSocket();
      if (dialed.length === 1) {
        // Closes without emitting 'connect' or 'error'.
        queueMicrotask(() => s.destroy());
      } else {
        queueMicrotask(() => s.emit("connect"));
      }
      return s;
    },
  });
  await proxy.listen();
  t.after(() => proxy.close());

  const client = createConnection(sockPath);
  client.on("error", () => {});
  t.after(() => client.destroy());
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve);
    client.once("error", reject);
  });

  const reply = new Promise<string>((resolve) => {
    let buf = "";
    const onData = (c: Buffer) => {
      buf += c.toString("latin1");
      if (buf.includes("\r\n\r\n")) {
        client.off("data", onData);
        resolve(buf);
      }
    };
    client.on("data", onData);
  });
  client.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");

  const head = await reply;
  assert.match(head, /^HTTP\/1\.1 200 Connection Established/);
  assert.deepEqual(dialed, ["93.184.216.34", "93.184.216.35"]);
});

test("PoolEgressProxy close() during listen() tears down the socket file cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-listen-close-"));
  const sockPath = join(dir, "egress.sock");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: null,
    noteRequest: () => {},
  });

  const listenPromise = proxy.listen();
  const close1 = proxy.close();
  const close2 = proxy.close();

  await assert.rejects(listenPromise, /closed/i, "listen() interrupted by close() must reject instead of leaking a listening server");
  await Promise.all([close1, close2]);
  await assert.rejects(access(sockPath), "egress.sock must not remain on disk after close() during listen()");
});

test("dialUpstreamProxyConnect keeps an error listener after 200 handshake and aborts when client closes", async () => {
  // Subcase A: error emitted right after 200 response before caller awaits resolution must not throw unhandled 'error'.
  let created: Socket | null = null;
  const pending = dialUpstreamProxyConnect(
    { host: "10.77.1.1", port: 12360 },
    "example.com",
    443,
    5_000,
    () => {
      const s = makeFakeSocket();
      created = s;
      queueMicrotask(() => {
        s.emit("connect");
        s.emit("data", Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"));
      });
      return s;
    },
  );
  const res = await pending;
  assert.ok(res !== null && created !== null);
  assert.doesNotThrow(() => {
    res.socket.emit("error", new Error("ECONNRESET before bridge attaches"));
  }, "socket returned by dialUpstreamProxyConnect must retain an error listener");
  assert.equal(res.socket.destroyed, true);

  // Subcase B: client closing mid-handshake aborts the in-flight upstream dial socket immediately.
  const client = makeFakeSocket();
  const upReady = Promise.withResolvers<Socket>();
  const tracked: Socket[] = [];
  const aborted = dialUpstreamProxyConnect(
    { host: "10.77.1.1", port: 12360 },
    "example.com",
    443,
    60_000,
    () => {
      const s = makeFakeSocket();
      queueMicrotask(() => upReady.resolve(s));
      return s;
    },
    { track: (s) => tracked.push(s), client },
  );
  const up = await upReady.promise;
  assert.deepEqual(tracked, [up]);
  assert.equal(up.destroyed, false);
  client.destroy();
  assert.equal(await aborted, null);
  assert.equal(up.destroyed, true, "upstream handshake socket must be destroyed when client closes");
});

test("PoolEgressTcpProxy closes cleanly when close() races listen() and destroys peer on abrupt close", async (t) => {
  // Subcase A: close() racing listen() rejects listen() and leaves server not listening.
  const racing = new PoolEgressTcpProxy({ sourceIp: "127.0.0.1" });
  const lp = racing.listen();
  const c1 = racing.close();
  const c2 = racing.close();
  await assert.rejects(lp, /closed/i, "TCP proxy listen() interrupted by close() must reject");
  await Promise.all([c1, c2]);
  assert.equal(racing.alive, false);

  // Subcase B: abrupt client close tears down bridged upstream socket in PoolEgressTcpProxy.
  let acceptedOnUpstream: Socket | null = null;
  const upstreamClosed = Promise.withResolvers<void>();
  const { createServer } = await import("node:net");
  const upstreamSrv = createServer((s) => {
    acceptedOnUpstream = s;
    s.on("error", () => {});
    s.once("close", () => upstreamClosed.resolve());
  });
  await new Promise<void>((resolve) => upstreamSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => upstreamSrv.close(() => resolve())));
  const upPort = (upstreamSrv.address() as { port: number }).port;

  const proxy = new PoolEgressTcpProxy({ sourceIp: "127.0.0.1", allowTestLoopback: true });
  await proxy.listen();
  t.after(() => proxy.close());

  const parsed = new URL(proxy.url);
  const auth = "Basic " + Buffer.from(`${parsed.username}:${parsed.password}`).toString("base64");
  const client = createConnection({ host: "127.0.0.1", port: Number(parsed.port) });
  client.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve);
    client.once("error", reject);
  });
  const established = new Promise<void>((resolve) => {
    let buf = "";
    const onData = (c: Buffer) => {
      buf += c.toString("latin1");
      if (buf.includes("\r\n\r\n")) {
        client.off("data", onData);
        resolve();
      }
    };
    client.on("data", onData);
  });
  client.write(`CONNECT 127.0.0.1:${upPort} HTTP/1.1\r\nHost: 127.0.0.1:${upPort}\r\nProxy-Authorization: ${auth}\r\n\r\n`);
  await established;
  assert.ok(acceptedOnUpstream !== null);

  client.destroy();
  await upstreamClosed.promise;
});
