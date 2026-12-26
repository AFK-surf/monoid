import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { test } from "node:test";
import { Shares, answerAdb, tunnel } from "../src/adb/link.ts";
import type { GrantServers } from "../src/adb/servers.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import type { Connection, Stream } from "../src/mesh/native.ts";
import { wall } from "../src/ops/fibers.ts";

const VIEWER: Viewer = { sub: "u1", email: "pat@example.com", name: "Pat", role: "member", workspace: "ws", device: "d" };
const TEST_PORTS = { start: 28100, end: 29100 };

function flushTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeStream(opts: {
  chunks?: Array<Buffer | Error | null>;
  read?: () => Promise<Buffer | null>;
  write?: (b: Buffer) => Promise<void>;
  finish?: () => Promise<void>;
  stopped?: () => Promise<number | null>;
  onReset?: (code: number) => void;
} = {}): { stream: Stream; wrote: Buffer[]; resetCodes: number[]; finished: boolean } {
  const wrote: Buffer[] = [];
  const resetCodes: number[] = [];
  const queue = [...(opts.chunks ?? [])];
  const state = { finished: false };
  const stream: Stream = {
    read:
      opts.read ??
      (async () => {
        const next = queue.shift();
        if (next === undefined || next === null) return null;
        if (next instanceof Error) throw next;
        return next;
      }),
    write:
      opts.write ??
      (async (b) => {
        wrote.push(b);
      }),
    finish:
      opts.finish ??
      (async () => {
        state.finished = true;
      }),
    stopped: opts.stopped ?? (() => new Promise<number | null>(() => {})),
    reset: async (code) => {
      resetCodes.push(code);
      opts.onReset?.(code);
    },
  };
  return {
    stream,
    wrote,
    resetCodes,
    get finished() {
      return state.finished;
    },
  };
}

async function socketPair(): Promise<{ client: net.Socket; serverSide: net.Socket; close: () => Promise<void> }> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  srv.unref();
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  const accepted = new Promise<net.Socket>((resolve) => srv.once("connection", resolve));
  const client = net.connect({ host: "127.0.0.1", port: addr.port });
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve());
    client.once("error", reject);
  });
  const serverSide = await accepted;
  client.on("error", () => {});
  serverSide.on("error", () => {});
  return {
    client,
    serverSide,
    close: async () => {
      client.destroy();
      serverSide.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

test("tunnel() destroys socket immediately on an already-aborted signal without calling openBi()", async (t) => {
  const pair = await socketPair();
  t.after(() => pair.close());
  let openBiCalls = 0;
  const conn = {
    openBi: async () => {
      openBiCalls += 1;
      return makeStream().stream;
    },
  } as unknown as Connection;

  const ac = new AbortController();
  ac.abort();
  await tunnel(conn, "connect", pair.serverSide, ac.signal);

  assert.equal(openBiCalls, 0);
  assert.equal(pair.serverSide.destroyed, true);
});

test("tunnel() aborts immediately while openBi() is pending and resets the late-opened stream", async (t) => {
  const pair = await socketPair();
  t.after(() => pair.close());
  let resolveOpen!: (s: Stream) => void;
  const conn = {
    openBi: () =>
      new Promise<Stream>((resolve) => {
        resolveOpen = resolve;
      }),
  } as unknown as Connection;

  const ac = new AbortController();
  const pending = tunnel(conn, "connect", pair.serverSide, ac.signal);
  ac.abort();

  await pending;
  assert.equal(pair.serverSide.destroyed, true);

  const late = makeStream();
  resolveOpen(late.stream);
  await flushTurn();

  assert.deepEqual(late.resetCodes, [0]);
  assert.equal(late.wrote.length, 0);
});

test("tunnel() resets a late-opened stream after TUNNEL_OPEN times out", async (t) => {
  const pair = await socketPair();
  t.after(() => pair.close());
  t.mock.method(wall, "within", async () => {
    throw new Error("the phone did not take the tunnel");
  });

  let resolveOpen!: (s: Stream) => void;
  const conn = {
    openBi: () =>
      new Promise<Stream>((resolve) => {
        resolveOpen = resolve;
      }),
  } as unknown as Connection;

  await assert.rejects(tunnel(conn, "connect", pair.serverSide), /the phone did not take the tunnel/);
  assert.equal(pair.serverSide.destroyed, true);

  const late = makeStream();
  resolveOpen(late.stream);
  await flushTurn();

  assert.deepEqual(late.resetCodes, [0]);
  assert.equal(late.wrote.length, 0);
});

test("tunnel() rejects non-object JSON answers, destroys the socket, and resets the stream", async (t) => {
  for (const raw of ["123\n", '["unexpected"]\n']) {
    const pair = await socketPair();
    t.after(() => pair.close());
    const mock = makeStream({ chunks: [Buffer.from(raw)] });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;

    await assert.rejects(tunnel(conn, "connect", pair.serverSide), /invalid tunnel answer/);
    assert.equal(pair.serverSide.destroyed, true);
    assert.deepEqual(mock.resetCodes, [0]);
    await pair.close();
  }
});

test("tunnel() tears down the opposite duplex pump direction when write or read fails", async (t) => {
  // Subcase A: uplink s.write() fails while downlink s.read() stays pending.
  {
    const pair = await socketPair();
    t.after(() => pair.close());
    let writes = 0;
    let reads = 0;
    const mock = makeStream({
      read: () => {
        reads += 1;
        if (reads === 1) return Promise.resolve(Buffer.from("{}\n"));
        return new Promise<Buffer | null>(() => {});
      },
      write: async () => {
        writes += 1;
        if (writes === 1) return; // handshake line
        throw new Error("quic write failed");
      },
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;

    const running = tunnel(conn, "connect", pair.serverSide);
    pair.client.write("payload");

    await assert.rejects(running, /quic write failed/);
    assert.equal(pair.serverSide.destroyed, true);
    assert.deepEqual(mock.resetCodes, [0]);
    await pair.close();
  }

  // Subcase B: downlink s.read() fails while client socket stays open and idle.
  {
    const pair = await socketPair();
    t.after(() => pair.close());
    let reads = 0;
    const mock = makeStream({
      read: async () => {
        reads += 1;
        if (reads === 1) return Buffer.from("{}\n");
        throw new Error("quic read failed");
      },
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;

    await assert.rejects(tunnel(conn, "connect", pair.serverSide), /quic read failed/);
    assert.equal(pair.serverSide.destroyed, true);
    assert.deepEqual(mock.resetCodes, [0]);
    await pair.close();
  }
});

test("offer() retires share when initial status-200 write fails and cleans up on rejected stream.stopped()", async (t) => {
  // Subcase A: initial writeLine({ status: 200 }) rejects -> share must not leak in shares.byKey.
  {
    const stated: Array<unknown> = [];
    const shares = new Shares({
      ports: TEST_PORTS,
      adb: () => null,
      stated: (_email, state) => stated.push(state),
    });
    t.after(() => shares.close());

    const phoneId = randomBytes(32).toString("hex");
    const conn = {
      remoteId: () => phoneId,
      closed: () => new Promise<void>(() => {}),
    } as unknown as Connection;
    const offerStream = makeStream({
      write: async () => {
        throw new Error("initial write broke");
      },
    });

    await assert.rejects(
      answerAdb(shares, conn, VIEWER, { adb: { op: "share", device: "Pixel", android: "15", phone: phoneId } }, offerStream.stream),
      /initial write broke/,
    );
    assert.equal(shares.byKey.size, 0);
    assert.equal(stated.at(-1), null);
    await shares.close();
  }

  // Subcase B: stream.stopped() rejects -> unlisten() and share.streams-- still run cleanly.
  {
    let unlistened = 0;
    let notifyRemoved = () => {};
    const shares = new Shares({
      ports: TEST_PORTS,
      adb: () => null,
      cloud: {
        removed: () => false,
        listen: (cb) => {
          notifyRemoved = cb;
          return () => {
            unlistened += 1;
          };
        },
      },
    });
    t.after(() => shares.close());

    const phoneId = randomBytes(32).toString("hex");
    let rejectStopped!: (err: Error) => void;
    let notifyListening!: () => void;
    const listening = new Promise<void>((resolve) => {
      notifyListening = resolve;
    });
    const offerStream = makeStream({
      write: async () => {
        notifyListening();
      },
      stopped: () =>
        new Promise<number | null>((_resolve, reject) => {
          rejectStopped = reject;
        }),
    });
    const conn = {
      remoteId: () => phoneId,
      closed: () => new Promise<void>(() => {}),
    } as unknown as Connection;

    const offerPromise = answerAdb(
      shares,
      conn,
      VIEWER,
      { adb: { op: "share", device: "Pixel", android: "15", phone: phoneId } },
      offerStream.stream,
    );
    await listening;
    await flushTurn();
    const share = [...shares.byKey.values()][0]!;
    assert.equal(share.streams, 1);

    // Trigger stream.stopped() rejection, then stop shares to avoid GRACE wait.
    rejectStopped(new Error("transport reset"));
    await flushTurn();
    await shares.close();
    await offerPromise;

    assert.equal(unlistened, 1);
    assert.equal(share.streams, 0);
    void notifyRemoved;
  }
});

test("listen() destroys accepted socket with zero unhandled rejections when servers.owner() rejects", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const fakeServers = {
    owner: async () => {
      throw new Error("owner probe failed");
    },
    ensure: async () => null,
  } as unknown as GrantServers;

  const shares = new Shares({
    ports: TEST_PORTS,
    adb: () => null,
    granted: () => ["g1"],
    servers: fakeServers,
  });
  t.after(() => shares.close());

  const phoneId = randomBytes(32).toString("hex");
  let notifyReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    notifyReady = resolve;
  });
  const offerStream = makeStream({
    write: async () => {
      notifyReady();
    },
  });
  const conn = {
    remoteId: () => phoneId,
    closed: () => new Promise<void>(() => {}),
    openBi: async () => makeStream().stream,
  } as unknown as Connection;

  const offerPromise = answerAdb(
    shares,
    conn,
    VIEWER,
    { adb: { op: "share", device: "Pixel", android: "15", phone: phoneId } },
    offerStream.stream,
  );
  await ready;
  const share = [...shares.byKey.values()][0]!;

  const client = net.connect({ host: "127.0.0.1", port: share.port });
  client.on("error", () => {});
  t.after(() => client.destroy());

  // The server must reject the connection by closing the client socket rather than hanging or leaking an unhandled rejection.
  await new Promise<void>((resolve) => client.once("close", () => resolve()));
  await flushTurn();

  assert.deepEqual(unhandled, []);
  await shares.close();
  await offerPromise;
});
