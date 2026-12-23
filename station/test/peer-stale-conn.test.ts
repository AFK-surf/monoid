// A connection kept to a station that closed a moment before this station heard it (its front let the shell's handle
// go, `conn.forget`, ahead of telling `conn.closed`): a request opening its stream there is told the connection is
// closed (an older front: `no handle <id>`) with nothing written, so the connection is let go and the request dialed
// anew, once. Nothing else a stream fails with redials: a stream failing on a connection still open (FB-34), a request
// that may only reuse, a local socket handoff failing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, mayHaveRun, peerCall, servePeer } from "../src/mesh/peer.ts";
import { LocalStreamHandoffError } from "../src/mesh/front.ts";
import type { Connection, Endpoint } from "../src/mesh/native.ts";
import { REUSE_ONLY } from "../src/mesh/bus.ts";
import { memoryMesh } from "./memory-mesh.ts";

const cloudOf = (station: string, peers: string[]): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "ws", workspace_name: "ws", name: "", station, peers: peers.map((id) => ({ id })), revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });

function serving(endpoint: Endpoint, peers: string[], asked: string[]) {
  const remote: any = { handle: async (_ws: string, _peer: string, request: any) => (asked.push(request.method), { ok: request.method }) };
  void (async () => {
    for (;;) {
      const conn = await endpoint.accept();
      if (!conn) return;
      void servePeer(conn, cloudOf(endpoint.id(), peers), remote).catch(() => {});
    }
  })();
}

const settled = <T>(p: Promise<T>) => p.then((v) => ({ v }), (e: Error) => ({ e }));

/// A station and another serving it; each connection dialed is kept in `dialed`, its `openBi` failing by `fail` (given
/// the connection's index) where that says an error.
async function setup() {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [source, target] = await Promise.all([bind(), bind()]);
  const asked: string[] = [];
  serving(target, [source.id()], asked);
  const dialed: Connection[] = [];
  const closedNow = new Set<number>();
  const state = { fail: (_i: number, _conn: Connection): Error | null => null };
  const proxied = new Proxy(source, {
    get(e, prop) {
      if (prop === "connect") return async (...args: unknown[]) => {
        const conn = await (e.connect as (...a: unknown[]) => Promise<Connection>)(...args);
        const i = dialed.length;
        const wrapped = new Proxy(conn, {
          get(c, p) {
            if (p === "isClosed") return () => closedNow.has(i) || c.isClosed();
            if (p === "openBi") return async () => {
              const error = state.fail(i, c);
              if (error !== null) throw error;
              return c.openBi();
            };
            const v = (c as any)[p];
            return typeof v === "function" ? v.bind(c) : v;
          },
        });
        dialed.push(wrapped);
        return wrapped;
      };
      const v = (e as any)[prop];
      return typeof v === "function" ? v.bind(e) : v;
    },
  });
  const call = peerCall(proxied, cloudOf(source.id(), [target.id()]), (id) => ({ id }), undefined, 60_000, { checkMs: 60_000, heardMs: 20 });
  return { source, target, call, dialed, asked, state, closedNow };
}

for (const words of ["no handle 224182", "the connection is closed"]) {
  test(`a kept connection whose stream is refused as \`${words}\` is let go and the request dialed anew once, answered there`, async () => {
    const { source, target, call, dialed, asked, state } = await setup();
    try {
      assert.deepEqual(await call(target.id(), "ws", { method: "first" }), { ok: "first" });
      state.fail = (i) => (i === 0 ? new Error(words) : null);
      assert.deepEqual(await call(target.id(), "ws", { method: "second" }), { ok: "second" });
      assert.equal(dialed.length, 2, "dialed anew once");
      assert.equal(dialed[0].isClosed(), true, "the one let go is closed");
      assert.deepEqual(await call(target.id(), "ws", { method: "third" }), { ok: "third" });
      assert.equal(dialed.length, 2, "the new connection is kept");
      assert.deepEqual(asked, ["first", "second", "third"]);
    } finally { await Promise.all([source.close(), target.close()]); }
  });
}

test("a kept connection found closed as its stream failed is dialed anew once", async () => {
  const { source, target, call, dialed, state, closedNow } = await setup();
  try {
    assert.deepEqual(await call(target.id(), "ws", { method: "first" }), { ok: "first" });
    state.fail = (i) => {
      if (i !== 0) return null;
      closedNow.add(0);
      return new Error("stream failed");
    };
    assert.deepEqual(await call(target.id(), "ws", { method: "second" }), { ok: "second" });
    assert.equal(dialed.length, 2);
  } finally { await Promise.all([source.close(), target.close()]); }
});

test("a new connection refused as closed again is not dialed a third time: the request fails, nothing said to have run", async () => {
  const { source, target, call, dialed, asked, state } = await setup();
  try {
    assert.deepEqual(await call(target.id(), "ws", { method: "first" }), { ok: "first" });
    state.fail = () => new Error("the connection is closed");
    const failed = await settled(call(target.id(), "ws", { method: "second" }));
    assert.ok("e" in failed, "the request failed");
    assert.match(failed.e.message, /the connection is closed/);
    assert.equal(mayHaveRun(failed.e), false, "nothing was written");
    assert.equal(dialed.length, 2, "dialed anew once, not again");
    assert.deepEqual(asked, ["first"]);
  } finally { await Promise.all([source.close(), target.close()]); }
});

test("a request that may only reuse, a local socket handoff failing, and a stream failing on a connection still open are not dialed anew", async () => {
  const { source, target, call, dialed, asked, state } = await setup();
  try {
    assert.deepEqual(await call(target.id(), "ws", { method: "first" }), { ok: "first" });
    // (REUSE_ONLY: never dials)
    state.fail = () => new Error("no handle 1");
    const reuse = await settled(call(target.id(), "ws", { method: "reuse", [REUSE_ONLY]: true } as any));
    assert.ok("e" in reuse, "the reuse-only request failed");
    assert.equal(dialed.length, 1, "a reuse-only request dials nothing");
    // (the local handoff: the connection is healthy, kept)
    state.fail = () => new LocalStreamHandoffError("backlog full");
    const handoff = await settled(call(target.id(), "ws", { method: "handoff" }));
    assert.ok("e" in handoff && handoff.e instanceof LocalStreamHandoffError);
    assert.equal(dialed.length, 1, "a failed handoff dials nothing");
    assert.equal(dialed[0].isClosed(), false, "and keeps its connection");
    // (FB-34: a stream failing on a connection still open fails as it failed)
    state.fail = () => new Error("stream failed");
    const failedOpen = await settled(call(target.id(), "ws", { method: "stream" }));
    assert.ok("e" in failedOpen);
    assert.match(failedOpen.e.message, /stream failed/);
    assert.equal(dialed.length, 1, "a stream failing on an open connection is not dialed anew by the request");
    assert.deepEqual(asked, ["first"]);
  } finally { await Promise.all([source.close(), target.close()]); }
});
