import assert from "node:assert/strict";
import test from "node:test";
import { Clock, Effect, Queue } from "effect";
import { testClock } from "../../../station/test/hub-fakes.ts";
import { CoreError } from "../src/error.ts";
import type { DuplexSocket, Host, WsFrame } from "../src/host.ts";
import { hubOperation } from "../src/ops.ts";
import { Runner } from "../src/runtime.ts";
import { moveToHub, moveToStation } from "../src/station/hub-connect-move.ts";
import { mergeHubConnectSettings } from "../src/station/hub-connectors.ts";
import { HubConnectorRefused, HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";

test("Hub capability gates connector calls and status events on the existing socket", async (t) => {
  for (const supported of [false, true]) {
    const inbox = Effect.runSync(Queue.unbounded<WsFrame | null>());
    const say = (frame: object) => { Queue.offerUnsafe(inbox, JSON.stringify(frame)); };
    const calls: string[] = [];
    const changes: [string, boolean][] = [];
    const sock = {
      take: Queue.take(inbox),
      send: (raw: WsFrame) => Effect.sync(() => {
        if (typeof raw !== "string") return;
        const frame = JSON.parse(raw);
        calls.push(frame.type);
        if (frame.type === "hello") {
          say({ type: "welcome", caps: supported ? ["streams-v1", "connectors"] : ["streams-v1"] });
        } else if (frame.type === "client.stations") {
          say({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [] });
        } else if (frame.type === "connect.list") {
          say({ type: "connect.status.event", workspace: "other", connectId: "example" });
          say({ type: "connect.status.event", workspace: "ws", connectId: "example" });
          say({ type: "connect.list.ok", id: frame.id, connects: [{ connectId: "example", kind: "slack" }] });
        } else {
          say({ type: "error", id: frame.id, code: "forbidden", error: "workspace owner required" });
        }
      }),
    } as DuplexSocket;
    const host = {
      nowMs: () => 0, monotonicMs: () => 0,
      websocketDuplex: () => Effect.sync(() => {
        say({ type: "challenge", nonce: "demo" });
        return sock;
      }),
    } as unknown as Host;
    const runner = new Runner();
    const wire = new HubStationWire({ request: () => Effect.fail(new CoreError("offline", "offline")) }, {
      host, runner, pqKey: makeClientHubPqKey(new Uint8Array(32)),
      hubFor: () => ({ url: "ws://127.0.0.1/hub" }),
      connectorsChanged: (workspace, available) => changes.push([workspace, available]),
    });
    t.after(() => { wire.closeAll(); runner.shutdown(); });
    if (supported) {
      const answer = await Effect.runPromise(wire.connector("ws", "connect.list"));
      assert.deepEqual(answer.connects, [{ connectId: "example", kind: "slack" }]);
      assert.equal(wire.connectorsAvailable("ws"), true);
      assert.deepEqual(changes, [["ws", true], ["ws", true]]);
      await assert.rejects(Effect.runPromise(wire.connector("ws", "connect.delete", { connectId: "example" })), HubConnectorRefused);
      wire.closeAll();
      assert.deepEqual(changes.at(-1), ["ws", false]);
    } else {
      await assert.rejects(Effect.runPromise(wire.connector("ws", "connect.list")), (e: unknown) => e instanceof CoreError && e.code === "unsupported");
      assert.equal(wire.connectorsAvailable("ws"), false);
      assert.deepEqual(calls, ["hello", "client.stations"]);
      assert.deepEqual(changes, []);
    }
  }
});

test("Slack callback locates the workspace from Hub OAuth state and preserves the Station path", () => {
  const code = "fictional-code";
  const state = "ws/hub~A123~nonce";
  assert.deepEqual(hubOperation("slack.installed", { code, state, workspace: "ws" }), {
    workspace: "ws", action: "admin", body: { kind: "slack", action: "installApp", params: { state, code } },
  });
  assert.equal(hubOperation("slack.installed", { state: "ws/st~A123~nonce", code }), null);
  assert.throws(() => hubOperation("slack.installed", { code, state, workspace: "other" }));
  assert.throws(() => hubOperation("slack.installed", { state: "ws/hub~A123", code }));
  assert.throws(() => hubOperation("connect.hubAdmin", { workspace: "ws", kind: "slack", action: "exportForStation", id: "test" }));
});

const prepared = {
  id: "connect", localId: "local", token: "demo", config: { kind: "feishu" },
  threads: [{ channel: "group", threadTs: "thread", station: "station" }],
  feishuThreads: { chats: {}, topics: {}, seen: {} },
};

test("Station handoff preserves provider threads and routes before enabling and finishing", async () => {
  const sent: unknown[][] = [];
  await Effect.runPromise(moveToHub((method, body) => Effect.sync(() => {
    sent.push([method, body]);
    if (method === "connect.list") return { connects: [] };
    if (method === "connect.upsert") return { revision: 42 };
    return {};
  }), (id, phase, body) => Effect.sync(() => {
    sent.push([id, phase, body]);
    return prepared;
  }), "local"));
  assert.deepEqual(sent, [
    ["local", "prepare", {}],
    ["connect.list", undefined],
    ["connect.upsert", { connectId: "connect", expectedRev: 0, config: { kind: "feishu", enabled: false } }],
    ["connect.admin", { connectId: "connect", action: "importThreads", params: prepared.feishuThreads }],
    ["connect.route", { connectId: "connect", channel: "group", threadTs: "thread", station: "station", expectedRev: 0 }],
    ["connect.upsert", { connectId: "connect", expectedRev: 42, config: { enabled: true } }],
    ["local", "finish", { token: "demo" }],
  ]);
});

test("a refused activation aborts on the Station, and a lost successful activation only finishes", async () => {
  for (const lost of [false, true]) {
    const phases: string[] = [];
    let read = 0;
    const operation = moveToHub((method, body) => Effect.suspend<unknown, CoreError, never>(() => {
      if (method === "connect.list") return Effect.succeed({ connects: read++ === 0 ? [] : [{ connectId: "connect", enabled: true }] });
      if (method === "connect.upsert" && (body?.config as { enabled: boolean }).enabled) {
        return Effect.fail(lost ? new CoreError("hub_timeout", "lost") : new HubConnectorRefused("duplicate", "duplicate"));
      }
      return Effect.succeed({ revision: 42 });
    }), (_id, phase) => Effect.sync(() => { phases.push(phase); return prepared; }), "local");
    if (lost) {
      assert.deepEqual(await Effect.runPromise(operation), { id: "connect" });
      assert.deepEqual(phases, ["prepare", "finish"]);
    } else {
      await assert.rejects(Effect.runPromise(operation), /duplicate/);
      assert.deepEqual(phases, ["prepare", "abort"]);
    }
  }
});

test("move to Station waits for explicit lease release before exporting and deleting", async () => {
  const steps: string[] = [];
  const time = testClock();
  let listed = 0;
  const config = { enabled: false, kind: "feishu" };
  const work = moveToStation((method, body) => Effect.sync(() => {
    steps.push(method);
    if (method === "connect.list") {
      listed++;
      return { connects: [{ connectId: "connect", enabled: listed === 1, leaseHeld: listed !== 3, revision: listed === 1 ? 4 : 5 }] };
    }
    if (method === "connect.admin") return { result: { connectId: "connect", revision: 5, config, feishuThreads: prepared.feishuThreads } };
    if (method === "connect.delete") assert.deepEqual(body, { connectId: "connect", expectedRev: 5 });
    return { revision: 5 };
  }), (id, phase, body) => Effect.sync(() => {
    steps.push(phase);
    assert.equal(id, "connect");
    assert.deepEqual(body, { config, feishuThreads: prepared.feishuThreads });
    return { id: "local" };
  }), "connect", 4);
  const result = Effect.runPromise(Effect.provideService(work, Clock.Clock, time.clock));
  await time.begun(1);
  assert.deepEqual(steps, ["connect.list", "connect.upsert", "connect.list"]);
  await time.adjust(250);
  assert.deepEqual(await result, { id: "local" });
  assert.deepEqual(steps, ["connect.list", "connect.upsert", "connect.list", "connect.list", "connect.admin", "import", "connect.delete"]);
});

test("Hub edits preserve settings omitted by the caller", () => {
  const patches = [
    { domain: "lark", threads: true, directThreads: false },
    { team: { id: "T123", name: "Example" }, botImage: "https://example.com/bot.png" },
  ];
  for (const settings of patches) {
    const previous = { settings: { ...settings, botName: "Original" } };
    const patch = { settings: { botName: "Renamed" }, mode: "single-session" };
    assert.deepEqual(mergeHubConnectSettings(patch, previous), {
      ...patch, settings: { ...settings, botName: "Renamed" },
    });
    assert.equal(previous.settings.botName, "Original");
  }
});
