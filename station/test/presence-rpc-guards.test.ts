import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Fiber, Stream, SubscriptionRef } from "effect";
import WebSocket from "ws";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import { presence } from "../src/cloud/presence.ts";
import { Cloud } from "../src/cloud/state.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";

const drain = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function startPresence(t: test.TestContext, provider: "stillfail" | "comma") {
  const fake = new FakeControlPlane({ provider });
  if (provider === "stillfail") {
    const baseState = fake.state.bind(fake);
    fake.state = (station: string) => ({
      ...baseState(station),
      org: { id: "org1", name: "Org", managed: true, mode: "agent" },
    });
  }
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "presence-guards-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", provider);
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  if (provider === "stillfail") {
    state.update((st) => {
      st.org = { id: "org1", name: "Org", managed: true, mode: "agent" };
    });
  }
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  const beats: (() => void)[] = [];
  const every = (_ms: number, f: () => void) => {
    beats.push(f);
    return () => {};
  };
  const fiber = Effect.runFork(presence({ cloud: { state, changes: Stream.never }, key, up, spec, every }));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    await state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  await fake.when(() => fake.sockets.length === 1);
  // Wait for the client side `open` listener to wire hooks and heartbeat.
  await new Promise<void>((resolve) => {
    const check = () => {
      if (beats.length > 0) resolve();
      else setImmediate(check);
    };
    check();
  });
  return { fake, state, beats };
}

function captureUnhandled(t: test.TestContext) {
  const reasons: unknown[] = [];
  const first = Promise.withResolvers<unknown>();
  const onUnhandled = (reason: unknown) => {
    reasons.push(reason);
    first.resolve(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  return { reasons, first: first.promise };
}

test("presence org_rpc catches synchronous throws without leaking in-flight slots", async (t) => {
  const unhandled = captureUnhandled(t);
  const { fake, state } = await startPresence(t, "stillfail");

  let calls = 0;
  state.orgRpcCalls = ((req) => {
    calls++;
    if (req.method === "sync-throw") throw new Error("sync boom");
    return Promise.resolve({ status: 200, body: { ok: true, method: req.method } });
  }) as NonNullable<Cloud["orgRpcCalls"]>;

  const ws = fake.sockets[0]!;
  // Send 17 synchronous throws (more than ORG_RPC_MAX_INFLIGHT = 16) followed by one valid call.
  for (let i = 1; i <= 17; i++) {
    ws.send(JSON.stringify({ type: "org_rpc", id: `sync-${i}`, method: "sync-throw", params: {}, actor: "a" }));
  }
  ws.send(JSON.stringify({ type: "org_rpc", id: "ok-18", method: "accounts.list", params: {}, actor: "a" }));

  await Promise.race([
    fake.when(() => fake.heard.filter((h) => h.type === "org_rpc_reply").length >= 18),
    unhandled.first,
  ]);
  await drain();

  assert.equal(unhandled.reasons.length, 0, "org_rpc sync throws must not emit unhandled rejections");
  assert.equal(calls, 18);
  const replies = fake.heard.filter((h) => h.type === "org_rpc_reply");
  assert.equal(replies.length, 18);
  const last = replies.find((r) => r.id === "ok-18");
  assert.equal(last?.status, 200, "in-flight counter must not leak after sync throws");
  assert.deepEqual(last?.body, { ok: true, method: "accounts.list" });
  const first = replies.find((r) => r.id === "sync-1");
  assert.equal(first?.status, 500);
});

test("presence org_rpc catches unserializable bodies and nullish results without unhandled rejections", async (t) => {
  const unhandled = captureUnhandled(t);
  const { fake, state } = await startPresence(t, "stillfail");

  state.orgRpcCalls = (async (req) => {
    if (req.method === "bigint") return { status: 200, body: { n: 1n } };
    if (req.method === "nullish") return null as any;
    return { status: 200, body: { ok: true } };
  }) as NonNullable<Cloud["orgRpcCalls"]>;

  const ws = fake.sockets[0]!;
  ws.send(JSON.stringify({ type: "org_rpc", id: "rpc-big", method: "bigint", params: {}, actor: "a" }));
  ws.send(JSON.stringify({ type: "org_rpc", id: "rpc-null", method: "nullish", params: {}, actor: "a" }));
  ws.send(JSON.stringify({ type: "org_rpc", id: "rpc-ok", method: "ok", params: {}, actor: "a" }));

  await Promise.race([
    fake.when(() => fake.heard.filter((h) => h.type === "org_rpc_reply").length >= 3),
    unhandled.first,
  ]);
  await drain();

  assert.equal(unhandled.reasons.length, 0, "org_rpc serialization/shape errors must not leak unhandled rejections");
  const replies = fake.heard.filter((h) => h.type === "org_rpc_reply");
  assert.equal(replies.length, 3);
  assert.equal(replies.find((r) => r.id === "rpc-big")?.status, 500);
  assert.equal(replies.find((r) => r.id === "rpc-null")?.status, 500);
  assert.equal(replies.find((r) => r.id === "rpc-ok")?.status, 200);
});

test("presence tool catches synchronous throws and unserializable results without unhandled rejections", async (t) => {
  const unhandled = captureUnhandled(t);
  const { fake, state } = await startPresence(t, "comma");

  state.toolCalls = ((req: any) => {
    if (req?.kind === "sync") throw new Error("tool sync boom");
    if (req?.kind === "bigint") return Promise.resolve({ big: 1n });
    return Promise.resolve({ ok: true });
  }) as NonNullable<Cloud["toolCalls"]>;

  fake.tool("t-sync", { kind: "sync" });
  fake.tool("t-big", { kind: "bigint" });
  fake.tool("t-ok", { kind: "ok" });

  await Promise.race([
    fake.when(() => fake.heard.filter((h) => h.type === "tool_result").length >= 3),
    unhandled.first,
  ]);
  await drain();

  assert.equal(unhandled.reasons.length, 0, "tool handler errors must not leak unhandled rejections");
  const replies = fake.heard.filter((h) => h.type === "tool_result");
  assert.equal(replies.length, 3);
  assert.equal(replies.find((r) => r.id === "t-sync")?.response?.ok, false);
  assert.equal(replies.find((r) => r.id === "t-big")?.response?.ok, false);
  assert.deepEqual(replies.find((r) => r.id === "t-ok")?.response, { ok: true });
});

test("presence heartbeat ping and presenceSend survive a throwing socket.send without crashing", async (t) => {
  const { state, beats } = await startPresence(t, "stillfail");

  const origSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function patchedSend(this: WebSocket, ...args: any[]) {
    if (args[0] === "ping" || (typeof args[0] === "string" && args[0].includes("probe-throw"))) {
      throw new Error("WebSocket is not open: readyState 2 (CLOSING)");
    }
    return origSend.apply(this, args as any);
  } as typeof WebSocket.prototype.send;
  t.after(() => {
    WebSocket.prototype.send = origSend;
  });

  assert.doesNotThrow(() => beats[0]!(), "heartbeat ping timer must not throw when socket.send fails");
  assert.equal(state.presenceSend?.({ type: "probe-throw" }), false, "presenceSend must return false instead of throwing");
});
