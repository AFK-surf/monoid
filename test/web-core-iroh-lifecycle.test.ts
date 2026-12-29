import assert from "node:assert/strict";
import { test } from "node:test";
import { pionNetwork } from "../web/src/core/pion-network.ts";
import type { LoadIroh } from "../web/src/core/pion-iroh.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

const endpointKey = new Uint8Array(32).fill(7);
const addr = { id: "peer-1", relays: ["https://relay.example.invalid"] };
const bindArgs = { relayUrls: ["https://relay.example.invalid"] };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeFrame(onFrame?: (id: bigint, text: string, bytes?: Uint8Array) => void) {
  return (id: bigint, text: string, bytes?: Uint8Array) => {
    onFrame?.(id, text, bytes);
    const body = encoder.encode(text);
    const out = new Uint8Array(body.length + (bytes?.length ?? 0));
    out.set(body, 0);
    if (bytes) out.set(bytes, body.length);
    return out;
  };
}

function decodeJson(bytes: Uint8Array) {
  return JSON.parse(decoder.decode(bytes));
}

class FakeStream {
  reads: (Uint8Array | null)[] = [];
  writes: Uint8Array[] = [];
  finishes = 0;
  resets: number[] = [];
  frees = 0;
  readImpl?: () => Promise<Uint8Array | null>;
  writeImpl?: (bytes: Uint8Array) => Promise<void>;
  finishImpl?: () => Promise<void>;
  stoppedImpl?: () => Promise<number | null>;

  async read() {
    if (this.readImpl) return this.readImpl();
    return this.reads.shift() ?? null;
  }

  async write(bytes: Uint8Array) {
    this.writes.push(bytes);
    if (this.writeImpl) return this.writeImpl(bytes);
  }

  async finish() {
    this.finishes++;
    if (this.finishImpl) return this.finishImpl();
  }

  async stopped() {
    if (this.stoppedImpl) return this.stoppedImpl();
    return null;
  }

  async reset(code: number) {
    this.resets.push(code);
  }

  free() {
    this.frees++;
  }
}

class FakeConnection {
  remote = addr.id;
  gone = deferred<{ kind: string; reason: string }>();
  closes: [number, string][] = [];
  frees = 0;
  statsCalls = 0;
  statsAfterFree = 0;
  stream = new FakeStream();
  resolveGoneOnClose = false;

  remoteId() {
    return this.remote;
  }

  paths() {
    return [];
  }

  stats() {
    this.statsCalls++;
    if (this.frees > 0) this.statsAfterFree++;
    return { rxBytes: 1, txBytes: 2 };
  }

  closeReason() {
    return null;
  }

  closedInfo() {
    return this.gone.promise;
  }

  async openBi() {
    return this.stream;
  }

  async openUni() {
    return this.stream;
  }

  async acceptBi() {
    return this.stream;
  }

  close(code: number, reason: string) {
    this.closes.push([code, reason]);
    if (this.resolveGoneOnClose) {
      this.gone.resolve({ kind: "local", reason });
    }
  }

  free() {
    this.frees++;
  }
}

function makeHarness(onFrame?: (id: bigint, text: string, bytes?: Uint8Array) => void) {
  let peer = new FakeConnection();
  const endpoint = {
    id: () => "endpoint-1",
    addAddr() {},
    relayStatus: () => [],
    setRelayEntries: async () => {},
    setDisabledRelays: async () => {},
    insertRelay: async () => {},
    removeRelay: async () => {},
    networkChange: async () => {},
    noteWake() {},
    meshConfigure: async () => ({}),
    meshUseLeaf: async () => {},
    meshDetachLeaf: async () => {},
    meshRemove: async () => {},
    connect: async () => peer,
    close: async () => {},
    free() {},
  };
  const load: LoadIroh = async () => ({
    bind: async () => endpoint,
  });
  const net = pionNetwork(makeFrame(onFrame), load);
  let callId = 1n;
  const iroh = (op: string, args: Record<string, unknown>, body?: Uint8Array) => net.iroh(callId++, op, args, body);
  return {
    net,
    iroh,
    get peer() {
      return peer;
    },
    set peer(next: FakeConnection) {
      peer = next;
    },
    async bindAndConnect() {
      const bound = decodeJson(await iroh("iroh.bind", bindArgs, endpointKey)) as { id: number };
      const connected = decodeJson(await iroh("iroh.connect", { id: bound.id, addr })) as { id: number };
      return { epId: bound.id, connId: connected.id };
    },
  };
}

test("bidirectional stream stays registered and unfreed until pending istream.stopped is interrupted by conn.close", async () => {
  const h = makeHarness();
  const { connId } = await h.bindAndConnect();
  const stream = h.peer.stream;
  const stoppedGate = deferred<number | null>();
  stream.stoppedImpl = () => stoppedGate.promise;

  const { id: sid } = decodeJson(await h.iroh("conn.openBi", { id: connId })) as { id: number };
  const pendingStopped = h.iroh("istream.stopped", { id: sid });
  let stoppedState: { kind: "pending" } | { kind: "resolved"; value: unknown } | { kind: "rejected"; message: string } = { kind: "pending" };
  void pendingStopped.then(
    bytes => { stoppedState = { kind: "resolved", value: decodeJson(bytes) }; },
    err => { stoppedState = { kind: "rejected", message: err instanceof Error ? err.message : String(err) }; },
  );

  await h.iroh("istream.finish", { id: sid });
  assert.deepEqual(decodeJson(await h.iroh("istream.read", { id: sid })), { end: true });

  // istream.stopped is still awaiting: the stream handle must remain open and unfreed.
  assert.equal(stream.frees, 0);
  assert.equal(stoppedState.kind, "pending");

  // Closing the connection must still find and interrupt the pending istream.stopped call.
  await h.iroh("conn.close", { id: connId, code: 0, reason: "closing" });
  await flushMicrotasks();

  assert.deepEqual(stoppedState, { kind: "rejected", message: "handle closed" });
  assert.deepEqual(stream.resets, [0]);
  assert.equal(stream.frees, 1);

  // Late native settlement must not double-free.
  stoppedGate.resolve(null);
  await flushMicrotasks();
  assert.equal(stream.frees, 1);
  h.net.shutdown();
});

test("bidirectional stream frees native handle once the last concurrent sibling op settles cleanly or fails", async () => {
  const h = makeHarness();
  const { connId } = await h.bindAndConnect();

  // Subcase A: pending istream.stopped resolves normally after finish + read EOF.
  const first = new FakeStream();
  const stoppedGate = deferred<number | null>();
  first.stoppedImpl = () => stoppedGate.promise;
  h.peer.stream = first;
  const { id: sidA } = decodeJson(await h.iroh("conn.openBi", { id: connId })) as { id: number };
  const stoppedCall = h.iroh("istream.stopped", { id: sidA });
  await h.iroh("istream.finish", { id: sidA });
  assert.deepEqual(decodeJson(await h.iroh("istream.read", { id: sidA })), { end: true });
  assert.equal(first.frees, 0);
  stoppedGate.resolve(0);
  assert.deepEqual(decodeJson(await stoppedCall), { code: 0 });
  assert.equal(first.frees, 1);

  // Subcase B: pending istream.write rejects after finish + read EOF.
  const second = new FakeStream();
  const writeGate = deferred<void>();
  second.writeImpl = () => writeGate.promise;
  h.peer.stream = second;
  const { id: sidB } = decodeJson(await h.iroh("conn.openBi", { id: connId })) as { id: number };
  const writeCall = h.iroh("istream.write", { id: sidB }, Uint8Array.of(1, 2, 3));
  await h.iroh("istream.finish", { id: sidB });
  assert.deepEqual(decodeJson(await h.iroh("istream.read", { id: sidB })), { end: true });
  assert.equal(second.frees, 0);
  writeGate.reject(new Error("transport reset"));
  await assert.rejects(() => writeCall, /iroh operation failed/);
  assert.equal(second.frees, 1);

  // Subcase C: pending istream.read returns a chunk via early return after sibling EOF + finish.
  const third = new FakeStream();
  const chunkGate = deferred<Uint8Array | null>();
  let readCalls = 0;
  third.readImpl = () => (++readCalls === 1 ? chunkGate.promise : Promise.resolve(null));
  h.peer.stream = third;
  const { id: sidC } = decodeJson(await h.iroh("conn.openBi", { id: connId })) as { id: number };
  const earlyRead = h.iroh("istream.read", { id: sidC });
  assert.deepEqual(decodeJson(await h.iroh("istream.read", { id: sidC })), { end: true });
  await h.iroh("istream.finish", { id: sidC });
  assert.equal(third.frees, 0);
  chunkGate.resolve(Uint8Array.of(42));
  const chunkFrame = await earlyRead;
  assert.equal(chunkFrame[chunkFrame.length - 1], 42);
  assert.equal(third.frees, 1);

  h.net.shutdown();
});

test("unidirectional stream stays registered and resettable while istream.write is still pending after finish and stopped", async () => {
  const h = makeHarness();
  const { connId } = await h.bindAndConnect();
  const stream = h.peer.stream;
  const writeGate = deferred<void>();
  stream.writeImpl = () => writeGate.promise;

  const { id: sid } = decodeJson(await h.iroh("conn.openUni", { id: connId })) as { id: number };
  const writeCall = h.iroh("istream.write", { id: sid }, Uint8Array.of(9));
  let writeState: { kind: "pending" } | { kind: "rejected"; message: string } = { kind: "pending" };
  void writeCall.then(
    () => {},
    err => { writeState = { kind: "rejected", message: err instanceof Error ? err.message : String(err) }; },
  );

  await h.iroh("istream.finish", { id: sid });
  assert.deepEqual(decodeJson(await h.iroh("istream.stopped", { id: sid })), { code: null });

  assert.equal(stream.frees, 0);
  assert.equal(writeState.kind, "pending");

  await h.iroh("istream.reset", { id: sid, code: 11 });
  await flushMicrotasks();

  assert.deepEqual(writeState, { kind: "rejected", message: "handle closed" });
  assert.deepEqual(stream.resets, [11]);
  assert.equal(stream.frees, 1);

  writeGate.resolve();
  await flushMicrotasks();
  assert.equal(stream.frees, 1);
  h.net.shutdown();
});

test("iroh.connect failure while answering discards native connection once without leaking handle or calling stats after free", async () => {
  let failNextId = false;
  let capturedId: number | undefined;
  const h = makeHarness((_id, text) => {
    if (!failNextId) return;
    failNextId = false;
    capturedId = (JSON.parse(text) as { id?: number }).id;
    throw new Error("frame encoding failed");
  });
  h.peer.resolveGoneOnClose = true;

  const { id: epId } = decodeJson(await h.iroh("iroh.bind", bindArgs, endpointKey)) as { id: number };
  failNextId = true;
  await assert.rejects(() => h.iroh("iroh.connect", { id: epId, addr }), /iroh operation failed/);
  await flushMicrotasks();

  assert.equal(typeof capturedId, "number");
  assert.deepEqual(h.peer.closes, [[0, ""]]);
  assert.equal(h.peer.frees, 1);
  assert.equal(h.peer.statsAfterFree, 0);
  assert.throws(() => h.net.ask("conn.remoteId", { id: capturedId! }), /no handle/);
  h.net.shutdown();
});

for (const op of ["conn.openBi", "conn.openUni", "conn.acceptBi"] as const) {
  test(`${op} failure while answering resets and frees native stream without leaking handle`, async () => {
    let failNextId = false;
    let capturedId: number | undefined;
    const h = makeHarness((_id, text) => {
      if (!failNextId) return;
      failNextId = false;
      capturedId = (JSON.parse(text) as { id?: number }).id;
      throw new Error("frame encoding failed");
    });

    const { connId } = await h.bindAndConnect();
    const stream = new FakeStream();
    h.peer.stream = stream;

    failNextId = true;
    await assert.rejects(() => h.iroh(op, { id: connId }), /iroh operation failed/);
    await flushMicrotasks();

    assert.equal(typeof capturedId, "number");
    assert.deepEqual(stream.resets, [0]);
    assert.equal(stream.frees, 1);
    await assert.rejects(() => h.iroh("istream.read", { id: capturedId! }), /no handle/);
    h.net.shutdown();
  });
}
