// Cross-station connect routing by runtime capability and refusal failover.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceConnects, mayHaveTaken, stationSupportsRuntime } from "../src/connects/workspace.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { Remote } from "../src/jobs/remote.ts";
import { PeerBus, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { allowedIn, hubConfig } from "../src/sessions/config.ts";
import type { ChatSurface } from "../src/sessions/chat.ts";
import { Store } from "../src/store/store.ts";
import { Rig, message, settle } from "./hub-fakes.ts";

type Json = any;

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function across(v: Json): Json {
  const bytes = bytesOf(v);
  const copy = JSON.parse(JSON.stringify(v));
  return bytes === null ? copy : withBytes(copy, bytes);
}

type NodeStation = {
  id: string;
  name: string;
  rig: Rig;
  bus: PeerBus;
  connects: WorkspaceConnects;
  up: boolean;
  describePayload: (ws: string) => Json;
};

function makeCluster(specs: { id: string; name: string; profiles: Json[]; describePayload: (ws: string) => Json }[]) {
  const stations = new Map<string, NodeStation>();
  const roster = specs.map((s) => ({ id: s.id, name: s.name }));

  for (const spec of specs) {
    const rig = new Rig({ place: { workspace: "ws1", station: spec.id } });
    rig.raw.profiles = spec.profiles;
    const node = {
      id: spec.id,
      name: spec.name,
      rig,
      up: true,
      describePayload: spec.describePayload,
    } as NodeStation;

    const bus = new PeerBus({ sleep: async () => {} });
    bus.attach(async (to, ws, request) => {
      const target = stations.get(to);
      if (target === undefined || !target.up || !node.up) throw new Error("station unreachable");
      const answer = across(await target.bus.handle(ws ?? "ws1", spec.id, across(request)));
      if (!target.up) throw new Error("station unreachable");
      return answer;
    });
    bus.on("describe", async (_peer, _req, workspace) => node.describePayload(workspace ?? "ws1"));
    node.bus = bus;

    node.connects = new WorkspaceConnects({
      data: rig.dir,
      hub: () => rig.hub,
      store: rig.store,
      config: { raw: () => rig.raw, updateSoon: async (f) => f(rig.raw) },
      bus,
      here: () => spec.id,
      home: () => "ws1",
      stations: (ws) => (ws === "ws1" ? roster : []),
      names: () => null,
      selfLoad: async (ws) => node.describePayload(ws),
    });

    const config = () => {
      const read = hubConfig(rig.raw, rig.dir);
      read.connects.push(...node.connects.remote.connects());
      return read;
    };
    Object.defineProperty(rig, "config", { get: config, configurable: true });
    const local = new Map<string, ChatSurface>([["cl", rig.chat], ["gpt", rig.gptChat], ["team", rig.teamChat]]);
    rig.hub = rig.newHub({
      chats: (c) => (rig.raw.connects.some((e: Json) => e.id === c) ? local.get(c) : undefined) ?? node.connects.remote.surface(c),
    });

    stations.set(spec.id, node);
  }

  return {
    get: (id: string) => stations.get(id)!,
    close: async () => {
      for (const st of stations.values()) await st.rig.close();
    },
  };
}

function claudeProfile(id = "p-claude") {
  return { id, runtime: "claude", access: { kind: "anthropic-api", apiKey: "sk-test" }, home: id };
}

function codexProfile(id = "p-codex") {
  return { id, runtime: "codex", access: { kind: "openai-api", apiKey: "sk-test" }, home: id };
}

test("stationSupportsRuntime checks runtimes, falls back to accountSummary, and fails open for legacy stations", () => {
  assert.equal(stationSupportsRuntime({ runtimes: ["claude"] }, "codex"), false);
  assert.equal(stationSupportsRuntime({ runtimes: [] }, "codex"), false);
  assert.equal(stationSupportsRuntime({ runtimes: ["claude", "codex"] }, "codex"), true);
  assert.equal(stationSupportsRuntime({ runtimes: [] }, ""), true);
  assert.equal(stationSupportsRuntime({ runtimes: [] }, undefined), true);

  assert.equal(stationSupportsRuntime({ scheduling: { accountSummary: [{ runtime: "claude" }] } }, "codex"), false);
  assert.equal(stationSupportsRuntime({ scheduling: { accountSummary: [{ runtime: "codex" }] } }, "codex"), true);
  assert.equal(stationSupportsRuntime({ scheduling: { accountSummary: [{ runtimes: ["claude", "codex"] }] } }, "codex"), true);
  assert.equal(stationSupportsRuntime({ scheduling: { accountSummary: [] } }, "codex"), false);

  // Legacy station advertising neither `runtimes` nor `scheduling.accountSummary` fails open.
  assert.equal(stationSupportsRuntime({ sessions: true, load: { running: { turns: 0 } } }, "codex"), true);
});

test("manual allowlist and autoStation skip idle stations lacking target runtime and route to busy station with it", async () => {
  const cluster = makeCluster([
    {
      id: "station-h",
      name: "holder",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: false, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-a",
      name: "idle-claude-only",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-b",
      name: "busy-with-codex",
      profiles: [claudeProfile(), codexProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude", "codex"], load: { running: { turns: 3 } } }),
    },
  ]);
  cleanups.push(() => cluster.close());

  const h = cluster.get("station-h");
  const a = cluster.get("station-a");
  const b = cluster.get("station-b");

  // (1) Manual multi-station allowlist binding codex.
  const gpt = h.rig.raw.connects.find((c: Json) => c.id === "gpt");
  gpt.stations = ["station-a", "station-b"];
  delete gpt.autoStation;

  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "100.1", ts: "100.1", text: "hi codex", addressed: true }) });
  await settle();

  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "100.1"), "station-b");
  assert.equal(a.rig.store.listSessions().length, 0);
  assert.equal(b.rig.store.listSessions().length, 1);

  // (2) autoStation mode binding codex.
  delete gpt.stations;
  gpt.autoStation = true;

  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "100.2", ts: "100.2", text: "hi auto", addressed: true }) });
  await settle();

  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "100.2"), "station-b");
  assert.equal(a.rig.store.listSessions().length, 0);
  assert.equal(b.rig.store.listSessions().length, 2);

  // (3) Explicit message.model.runtime overrides connect.bind.runtime.
  const cl = h.rig.raw.connects.find((c: Json) => c.id === "cl");
  cl.stations = ["station-a", "station-b"];
  await h.connects.receive("cl", {
    type: "message",
    message: message({ threadTs: "100.3", ts: "100.3", text: "use codex", addressed: true, model: { runtime: "codex", model: null } }),
  });
  await settle();

  assert.equal(h.rig.store.connectThreadStation("cl", "C1", "100.3"), "station-b");
  assert.equal(a.rig.store.listSessions().length, 0);
});

test("legacy station without codex profile refuses connect.event cleanly and holder fails over without pinning", async () => {
  const cluster = makeCluster([
    {
      id: "station-h",
      name: "holder",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: false, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-a",
      name: "legacy-claude-only",
      profiles: [claudeProfile()],
      // Legacy describe: omits `runtimes` and `scheduling.accountSummary`.
      describePayload: () => ({ sessions: true, acceptAutoChats: true, load: { running: { turns: 0 } } }),
    },
    {
      id: "station-b",
      name: "busy-with-codex",
      profiles: [claudeProfile(), codexProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude", "codex"], load: { running: { turns: 2 } } }),
    },
  ]);
  cleanups.push(() => cluster.close());

  const h = cluster.get("station-h");
  const a = cluster.get("station-a");
  const b = cluster.get("station-b");

  const gpt = h.rig.raw.connects.find((c: Json) => c.id === "gpt");
  gpt.stations = ["station-a", "station-b"];

  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "200.1", ts: "200.1", text: "hello", addressed: true }) });
  await settle();

  // station-a must NOT have created a session or posted an error notice to the thread.
  assert.equal(a.rig.store.listSessions().length, 0);
  assert.equal(h.rig.gptChat.posts.some(([, text]) => text.includes("⚠️")), false);
  // Thread must be pinned to station-b, which ran the session.
  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "200.1"), "station-b");
  assert.equal(b.rig.store.listSessions().length, 1);
});

test("all reachable allowlisted stations lacking target runtime report sessionFailed instead of stationAway and refuse local fallback", async () => {
  const cluster = makeCluster([
    {
      id: "station-h",
      name: "holder",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-a",
      name: "peer-a",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-b",
      name: "peer-b-legacy",
      profiles: [claudeProfile()],
      // Legacy peer that omits `runtimes` and refuses on connect.event.
      describePayload: () => ({ sessions: true, acceptAutoChats: true, load: { running: { turns: 1 } } }),
    },
  ]);
  cleanups.push(() => cluster.close());

  const h = cluster.get("station-h");
  const a = cluster.get("station-a");
  const b = cluster.get("station-b");

  const gpt = h.rig.raw.connects.find((c: Json) => c.id === "gpt");

  // (1) Filtered out by describe.runtimes (manual allowlist including `here`).
  gpt.stations = ["station-h", "station-a"];
  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "300.1", ts: "300.1", text: "hello", addressed: true }) });

  assert.equal(h.rig.store.listSessions().length, 0);
  assert.equal(a.rig.store.listSessions().length, 0);
  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "300.1"), null);
  const posted1 = h.rig.gptChat.posts.filter(([t]) => t.threadTs === "300.1").map(([, text]) => text).join("\n");
  assert.match(posted1, /no profile to run on/);
  assert.doesNotMatch(posted1, /peer-a/);

  // (2) All legacy stations refuse connect.event.
  gpt.stations = ["station-a", "station-b"];
  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "300.2", ts: "300.2", text: "hello", addressed: true }) });

  assert.equal(a.rig.store.listSessions().length, 0);
  assert.equal(b.rig.store.listSessions().length, 0);
  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "300.2"), null);
  const posted2 = h.rig.gptChat.posts.filter(([t]) => t.threadTs === "300.2").map(([, text]) => text).join("\n");
  assert.match(posted2, /no profile to run on/);
  assert.doesNotMatch(posted2, /peer-b-legacy/);

  // (3) All allowlisted stations truly offline -> still reports stationAway.
  a.up = false;
  b.up = false;
  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "300.3", ts: "300.3", text: "hello", addressed: true }) });

  const posted3 = h.rig.gptChat.posts.filter(([t]) => t.threadTs === "300.3").map(([, text]) => text).join("\n");
  assert.match(posted3, /peer-a/);
  assert.doesNotMatch(posted3, /no profile to run on/);
});

test("Remote.describe and selfDescribe filter enabled, withheld, and borrowed workspaces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-rt-test-"));
  dirs.push(dir);
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store = Store.open(":memory:", null, clock);
  const jobs = new Jobs({ data: dir, store, notify: () => {}, link: () => null, clock });

  const raw = {
    profiles: [
      { id: "p-claude", runtime: "claude", access: { kind: "anthropic-api", apiKey: "sk-1" }, home: "p-claude" },
      { id: "p-disabled", runtime: "codex", enabled: false, access: { kind: "subscription" }, home: "p-disabled" },
      { id: "p-withheld", runtime: "agy", withheld: ["ws2"], access: { kind: "subscription" }, home: "p-withheld" },
      { id: "p-borrowed", runtime: "codex", share: { borrowed: true, workspaces: ["ws2"] }, access: { kind: "subscription" }, home: "p-borrowed" },
    ],
  };
  const cfg = hubConfig(raw, dir);
  const remote = new Remote({
    data: dir,
    store,
    jobs,
    notify: () => {},
    clock,
    runtimes: (ws) => {
      const out = new Set<string>();
      for (const p of cfg.profiles) {
        if (p.enabled === false || !allowedIn(p, ws ?? null, "ws1")) continue;
        for (const r of p.runtimes) out.add(r);
      }
      return [...out].sort();
    },
  });
  cleanups.push(async () => {
    await remote.close();
    store.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  const selfWs1 = await remote.selfDescribe("ws1");
  // Multi-runtime anthropic-api profile expands to claude/dsh/mar/pi; agy is allowed in ws1; disabled & ws2-borrowed codex are excluded.
  assert.deepEqual(selfWs1.runtimes, ["agy", "claude", "dsh", "mar", "pi"]);

  const selfWs2 = await remote.selfDescribe("ws2");
  // agy is withheld in ws2; borrowed codex is allowed in ws2.
  assert.deepEqual(selfWs2.runtimes, ["claude", "codex", "dsh", "mar", "pi"]);

  const peerWs1 = await remote.bus.handle("ws1", "station-peer", { method: "describe", workspace: "ws1" });
  assert.deepEqual(peerWs1.runtimes, ["agy", "claude", "dsh", "mar", "pi"]);

  const peerWs2 = await remote.bus.handle("ws2", "station-peer", { method: "describe", workspace: "ws2" });
  assert.deepEqual(peerWs2.runtimes, ["claude", "codex", "dsh", "mar", "pi"]);

  assert.equal(mayHaveTaken(new Error("connect.event refused: no profile to run on")), false);
});

test("P1-1: stale pinned thread refused with CONNECT_REFUSED drops pin and reroutes on mention (or reports sessionFailed)", async () => {
  const cluster = makeCluster([
    {
      id: "station-h",
      name: "holder",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: false, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-a",
      name: "stale-claude-only",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-b",
      name: "healthy-codex",
      profiles: [claudeProfile(), codexProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude", "codex"], load: { running: { turns: 2 } } }),
    },
  ]);
  cleanups.push(() => cluster.close());

  const h = cluster.get("station-h");
  const a = cluster.get("station-a");
  const b = cluster.get("station-b");

  const gpt = h.rig.raw.connects.find((c: Json) => c.id === "gpt");
  gpt.stations = ["station-a", "station-b"];

  // (1) Pre-pin thread 400.1 to station-a (which has no codex profile and no session for 400.1).
  h.rig.store.setConnectThreadStation("gpt", "C1", "400.1", "station-a");
  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "400.1", ts: "400.1", text: "retry here", addressed: true }) });
  await settle();

  // Holder must drop stale pin, reroute to station-b, pin to station-b, and NOT post stationAway.
  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "400.1"), "station-b");
  assert.equal(a.rig.store.listSessions().length, 0);
  assert.equal(b.rig.store.listSessions().length, 1);
  const posted400 = h.rig.gptChat.posts.filter(([t]) => t.threadTs === "400.1").map(([, text]) => text).join("\n");
  assert.doesNotMatch(posted400, /stale-claude-only/);

  // (2) Stale pin when all stations lack codex -> drops pin and reports sessionFailed, never stationAway.
  gpt.stations = ["station-a"];
  h.rig.store.setConnectThreadStation("gpt", "C1", "400.2", "station-a");
  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "400.2", ts: "400.2", text: "still no codex", addressed: true }) });
  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "400.2"), null);
  const posted400b = h.rig.gptChat.posts.filter(([t]) => t.threadTs === "400.2").map(([, text]) => text).join("\n");
  assert.match(posted400b, /no profile to run on/);
  assert.doesNotMatch(posted400b, /stale-claude-only/);
});

test("P1-2: single-station manual allowlist refuses local fallback on CONNECT_REFUSED even when holder has the runtime", async () => {
  const cluster = makeCluster([
    {
      id: "station-h",
      name: "holder-with-codex",
      profiles: [claudeProfile(), codexProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: false, runtimes: ["claude", "codex"], load: { running: { turns: 0 } } }),
    },
    {
      id: "station-a",
      name: "target-claude-only",
      profiles: [claudeProfile()],
      describePayload: () => ({ sessions: true, acceptAutoChats: true, runtimes: ["claude"], load: { running: { turns: 0 } } }),
    },
  ]);
  cleanups.push(() => cluster.close());

  const h = cluster.get("station-h");
  const a = cluster.get("station-a");

  const gpt = h.rig.raw.connects.find((c: Json) => c.id === "gpt");
  gpt.stations = ["station-a"];

  await h.connects.receive("gpt", { type: "message", message: message({ threadTs: "500.1", ts: "500.1", text: "single station test", addressed: true }) });

  // Must NOT fall back to holder station-h even though station-h has codex.
  assert.equal(h.rig.store.listSessions().length, 0);
  assert.equal(a.rig.store.listSessions().length, 0);
  assert.equal(h.rig.store.connectThreadStation("gpt", "C1", "500.1"), null);
  const posted = h.rig.gptChat.posts.filter(([t]) => t.threadTs === "500.1").map(([, text]) => text).join("\n");
  assert.match(posted, /no profile to run on/);
  assert.doesNotMatch(posted, /target-claude-only/);
});
