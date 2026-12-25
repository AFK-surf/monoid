import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Front, withFront } from "../src/mesh/front.ts";
import type { Mesh } from "../src/mesh/native.ts";

const END = 0xffff_fffe;
const FAILED = 0xffff_fffd;
const FRAME_MOST = 1 << 20;

const tick = () => new Promise<void>((r) => setImmediate(r));

function be64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n), 0);
  return b;
}

function be32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function streamHead(conn: number, id: number, kind: 0 | 1 | 2, index?: number): Buffer {
  return kind === 2
    ? Buffer.concat([be64(conn), be64(id), Buffer.from([kind]), be64(index ?? 0)])
    : Buffer.concat([be64(conn), be64(id), Buffer.from([kind])]);
}

function frameBytes(payload: Buffer): Buffer {
  return Buffer.concat([be32(payload.length), payload]);
}

function failedFrame(message: string): Buffer {
  const body = Buffer.from(message, "utf8");
  return Buffer.concat([be32(FAILED), be32(body.length), body]);
}

async function openMockFront(
  handler: (req: any, sock: Socket, link: number) => void,
): Promise<{ sockPath: string; links: Socket[]; close: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "front-lifecycle-"));
  const sockPath = join(dir, "front.sock");
  const links: Socket[] = [];
  const server = createServer((s) => {
    const link = links.push(s);
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const line = pending.slice(0, at);
        if (line === "") continue;
        handler(JSON.parse(line), s, link);
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  return {
    sockPath,
    links,
    close: async () => {
      for (const s of links) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("FrontEndpoint.close() cancels reconnect backoff, unblocks accept(), and sends no stale bind", async () => {
  const binds: number[] = [];
  const mock = await openMockFront((req, s, link) => {
    if (req.op === "bind") {
      binds.push(link);
      s.write(JSON.stringify({ id: req.id, ok: { id: "station-1", sockets: [] } }) + "\n");
      return;
    }
    if (req.op === "relayStatus") {
      s.write(JSON.stringify({ id: req.id, ok: [] }) + "\n");
      return;
    }
    if (req.op === "accept") return;
    s.write(JSON.stringify({ id: req.id, ok: null }) + "\n");
  });
  try {
    const mesh = withFront({} as Mesh, mock.sockPath);
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32, 1), alpns: [], relayUrls: [] });
    const accepting = endpoint.accept();

    mock.links[0]!.destroy();
    while (mesh.frontLink!() === "ok") await tick();

    await endpoint.close();
    const conn = await accepting;
    assert.equal(conn, null, "accept() must resolve null promptly when endpoint closes during reconnect");
    assert.deepEqual(binds, [1], "closed endpoint must not reconnect and send a stale bind");
  } finally {
    await mock.close();
  }
});

test("FrontEndpoint.close() during reconnect state replay closes the new Front and removes its streams socket", async () => {
  let link2Streams = "";
  const keepReceived = Promise.withResolvers<{ id: number; sock: Socket }>();
  const mock = await openMockFront((req, s, link) => {
    if (req.op === "bind") {
      if (link === 2) link2Streams = String(req.streams ?? "");
      s.write(JSON.stringify({ id: req.id, ok: { id: "station-2", sockets: [] } }) + "\n");
      return;
    }
    if (req.op === "relayStatus") {
      s.write(JSON.stringify({ id: req.id, ok: [] }) + "\n");
      return;
    }
    if (req.op === "keep" && link === 2) {
      keepReceived.resolve({ id: req.id, sock: s });
      return;
    }
    s.write(JSON.stringify({ id: req.id, ok: null }) + "\n");
  });
  try {
    const mesh = withFront({} as Mesh, mock.sockPath);
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32, 2), alpns: [], relayUrls: [] });
    endpoint.keep(["https://relay.example"]);

    mock.links[0]!.destroy();
    const { id: keepId, sock: link2 } = await keepReceived.promise;
    assert.ok(link2Streams !== "", "reconnect bind must provide a streams socket path");

    const link2Closed = Promise.withResolvers<void>();
    link2.once("close", () => link2Closed.resolve());

    const closing = endpoint.close();
    if (!link2.destroyed) link2.write(JSON.stringify({ id: keepId, ok: null }) + "\n");
    await closing;
    await link2Closed.promise;
    await assert.rejects(access(link2Streams), "reconnecting Front's streams socket must be unlinked on close()");
  } finally {
    await mock.close();
  }
});

test("FrontStream.read() after EOF or FAILED returns terminal state without hanging", async () => {
  let streamsPath = "";
  const mock = await openMockFront((req, s) => {
    if (req.op === "bind") {
      streamsPath = String(req.streams);
      s.write(JSON.stringify({ id: req.id, ok: { id: "station-3", sockets: [] } }) + "\n");
      return;
    }
    if (req.op === "relayStatus") {
      s.write(JSON.stringify({ id: req.id, ok: [] }) + "\n");
      return;
    }
    if (req.op === "accept") {
      s.write(JSON.stringify({ id: req.id, ok: { conn: 7, remote: "peer-1", alpn: "01", via: null, paths: [], stats: {} } }) + "\n");
      return;
    }
    if (req.op === "conn.closed") return;
    s.write(JSON.stringify({ id: req.id, ok: null }) + "\n");
  });
  const mesh = withFront({} as Mesh, mock.sockPath);
  const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32, 3), alpns: [], relayUrls: [] });
  const sockets: Socket[] = [];
  try {
    const conn = await endpoint.accept();
    assert.ok(conn !== null);

    const sA = connect(streamsPath);
    sockets.push(sA);
    sA.on("error", () => {});
    await new Promise<void>((resolve, reject) => sA.once("connect", resolve).once("error", reject));
    sA.write(Buffer.concat([streamHead(7, 100, 0), frameBytes(Buffer.from("hi")), be32(END)]));

    const streamA = await conn.acceptBi();
    assert.ok(streamA !== null);
    assert.deepEqual(await streamA.read(), Buffer.from("hi"));
    assert.equal(await streamA.read(), null);
    assert.equal(await streamA.read(), null, "repeated read() after END must return null instead of hanging");

    const sB = connect(streamsPath);
    sockets.push(sB);
    sB.on("error", () => {});
    await new Promise<void>((resolve, reject) => sB.once("connect", resolve).once("error", reject));
    sB.write(Buffer.concat([streamHead(7, 101, 0), failedFrame("peer reset")]));

    const streamB = await conn.acceptBi();
    assert.ok(streamB !== null);
    await assert.rejects(streamB.read(), /peer reset/);
    await assert.rejects(streamB.read(), /peer reset/, "repeated read() after FAILED must re-throw instead of hanging");
  } finally {
    for (const s of sockets) s.destroy();
    await endpoint.close();
    await mock.close();
  }
});

test("FrontStream rejects frames larger than FRAME_MOST on both data and FAILED headers", async () => {
  let streamsPath = "";
  const mock = await openMockFront((req, s) => {
    if (req.op === "bind") {
      streamsPath = String(req.streams);
      s.write(JSON.stringify({ id: req.id, ok: { id: "station-4", sockets: [] } }) + "\n");
      return;
    }
    if (req.op === "relayStatus") {
      s.write(JSON.stringify({ id: req.id, ok: [] }) + "\n");
      return;
    }
    if (req.op === "accept") {
      s.write(JSON.stringify({ id: req.id, ok: { conn: 8, remote: "peer-2", alpn: "01", via: null, paths: [], stats: {} } }) + "\n");
      return;
    }
    if (req.op === "conn.closed") return;
    s.write(JSON.stringify({ id: req.id, ok: null }) + "\n");
  });
  const mesh = withFront({} as Mesh, mock.sockPath);
  const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32, 4), alpns: [], relayUrls: [] });
  const sockets: Socket[] = [];
  try {
    const conn = await endpoint.accept();
    assert.ok(conn !== null);

    const sData = connect(streamsPath);
    sockets.push(sData);
    sData.on("error", () => {});
    await new Promise<void>((resolve, reject) => sData.once("connect", resolve).once("error", reject));
    sData.write(Buffer.concat([streamHead(8, 200, 0), be32(FRAME_MOST + 1)]));

    const streamData = await conn.acceptBi();
    assert.ok(streamData !== null);
    await assert.rejects(streamData.read(), /invalid frame/);

    const sFail = connect(streamsPath);
    sockets.push(sFail);
    sFail.on("error", () => {});
    await new Promise<void>((resolve, reject) => sFail.once("connect", resolve).once("error", reject));
    sFail.write(Buffer.concat([streamHead(8, 201, 0), be32(FAILED), be32(FRAME_MOST + 1)]));

    const streamFail = await conn.acceptBi();
    assert.ok(streamFail !== null);
    await assert.rejects(streamFail.read(), /invalid frame/);
  } finally {
    for (const s of sockets) s.destroy();
    await endpoint.close();
    await mock.close();
  }
});

test("FrontEndpoint.connect() waits for in-flight reconnect instead of failing on the dead front", async () => {
  const mock = await openMockFront((req, s) => {
    if (req.op === "bind") {
      s.write(JSON.stringify({ id: req.id, ok: { id: "station-5", sockets: [] } }) + "\n");
      return;
    }
    if (req.op === "relayStatus") {
      s.write(JSON.stringify({ id: req.id, ok: [] }) + "\n");
      return;
    }
    if (req.op === "connect") {
      s.write(JSON.stringify({ id: req.id, ok: { conn: 9, remote: "peer-3", alpn: "01", via: null, paths: [], stats: {} } }) + "\n");
      return;
    }
    if (req.op === "conn.closed") return;
    s.write(JSON.stringify({ id: req.id, ok: null }) + "\n");
  });
  const mesh = withFront({} as Mesh, mock.sockPath);
  const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32, 5), alpns: [], relayUrls: [] });
  try {
    mock.links[0]!.destroy();
    while (mesh.frontLink!() === "ok") await tick();

    const conn = await endpoint.connect({ id: "peer-3", ips: [] }, Buffer.from([1]));
    assert.equal(conn.remoteId(), "peer-3");
  } finally {
    await endpoint.close();
    await mock.close();
  }
});

test("FrontEndpoint.connect() does not send giveUp after connect has already settled", async () => {
  const ops: string[] = [];
  const mock = await openMockFront((req, s) => {
    ops.push(String(req.op));
    if (req.op === "bind") {
      s.write(JSON.stringify({ id: req.id, ok: { id: "station-6", sockets: [] } }) + "\n");
      return;
    }
    if (req.op === "relayStatus") {
      s.write(JSON.stringify({ id: req.id, ok: [] }) + "\n");
      return;
    }
    if (req.op === "connect") {
      s.write(JSON.stringify({ id: req.id, ok: { conn: 10, remote: "peer-4", alpn: "01", via: null, paths: [], stats: {} } }) + "\n");
      return;
    }
    if (req.op === "conn.closed") return;
    s.write(JSON.stringify({ id: req.id, ok: null }) + "\n");
  });
  const mesh = withFront({} as Mesh, mock.sockPath);
  const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32, 6), alpns: [], relayUrls: [] });
  try {
    const givenUp = Promise.withResolvers<void>();
    const conn = await endpoint.connect({ id: "peer-4", ips: [] }, Buffer.from([1]), undefined, givenUp.promise);
    assert.equal(conn.remoteId(), "peer-4");

    givenUp.resolve();
    await endpoint.online();
    assert.equal(
      ops.includes("giveUp"),
      false,
      "giveUp must not be sent after connect() has already settled",
    );
  } finally {
    await endpoint.close();
    await mock.close();
  }
});

test("Front destroys stream sockets accepted concurrently with Front.close()", async () => {
  const mock = await openMockFront(() => {});
  const front = await Front.open(mock.sockPath);
  const client = connect(front.streamsPath);
  client.on("error", () => {});
  try {
    const closed = Promise.withResolvers<void>();
    client.once("close", () => closed.resolve());
    front.close();
    await closed.promise;
  } finally {
    client.destroy();
    await mock.close();
  }
});
