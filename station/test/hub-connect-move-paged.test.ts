import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { pageFeishuThreadsSnapshot } from "../src/connects/hub.ts";
import { WorkspaceConnects } from "../src/connects/workspace.ts";
import { FeishuThreads } from "../src/feishu/threads.ts";
import { Store } from "../src/store/store.ts";
import { HUB_CONNECTORS } from "../src/mesh/hub-protocol.ts";
import { HubClient } from "../src/mesh/hub-client.ts";
import { hubConfig } from "../src/sessions/config.ts";

const WORKSPACE = "ws-demo";
const HERE = "st-here";

function pad5(n: number): string {
  return String(n).padStart(5, "0");
}

function fakeHub() {
  const rows: any[] = [];
  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: HERE,
    cursorPath: null,
    workspaces: () => [WORKSPACE],
    dial: (_url, events) => {
      const say = (frame: unknown) => queueMicrotask(() => events.message(JSON.stringify(frame)));
      queueMicrotask(() => {
        events.open();
        say({ type: "challenge", nonce: "paged-test" });
      });
      return {
        send: (data: string | Uint8Array) => {
          if (typeof data !== "string") return;
          const msg = JSON.parse(data);
          if (msg.type === "hello") {
            say({ type: "welcome", protocol: 1, hubId: "fixture", station: HERE, epoch: msg.epoch, caps: [HUB_CONNECTORS] });
          } else if (msg.type === "connect.list") {
            say({ type: "connect.list.ok", id: msg.id, connects: rows });
          }
        },
        close: () => {},
      };
    },
  });
  const opened = new Promise<void>((resolve) => { client.onConnected(resolve); });
  client.start();
  return { client, rows, opened };
}

test("Node hubMigration paged export streams 10050 routes with keyset cursor and enforces token", async (t) => {
  const f = fakeHub();
  t.after(() => f.client.stop());
  await f.opened;

  const data = await mkdtemp(join(tmpdir(), "hub-move-paged-node-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const dbPath = join(data, "stillfail.db");
  const store = Store.open(dbPath);
  t.after(() => store.close());

  // Seed 10,050 valid routes (5,025 local-only, 5,025 peer-routed with 500 overlapping) + 10 invalid stations.
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("BEGIN");
  const insThread = rawDb.prepare("INSERT INTO threads (id, surface, channel, thread_ts, created_at) VALUES (?, 'slack', ?, ?, 1)");
  const insTs = rawDb.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, ?, 1)");
  const insCt = rawDb.prepare("INSERT INTO connect_threads (connect, channel, thread_ts, station) VALUES (?, ?, ?, ?)");
  for (let i = 0; i < 5525; i += 1) {
    const ch = `C${pad5(Math.floor(i / 50))}`;
    const ts = `${pad5(i)}.001`;
    insThread.run(i + 1, ch, ts);
    insTs.run(i + 1, `sess_${pad5(i)}`, "demo@origin");
  }
  for (let i = 5025; i < 10050; i += 1) {
    const ch = `C${pad5(Math.floor(i / 50))}`;
    const ts = `${pad5(i)}.001`;
    const st = i % 2 === 0 ? "ws-demo/peer_a" : "peer_b";
    insCt.run("demo@origin", ch, ts, st);
  }
  for (let i = 0; i < 10; i += 1) {
    insCt.run("demo@origin", "C00250", `bad_${pad5(i)}`, "bad station");
  }
  // Invalid connect_threads row sharing (channel, thread_ts) with a valid local thread_sessions row
  // must NOT shadow the local route (index 1: C00000 / 00001.001).
  insCt.run("demo@origin", "C00000", "00001.001", "invalid station!");
  rawDb.exec("COMMIT");
  rawDb.close();

  const slack = { appToken: "xapp-demo", botToken: "xoxb-demo" };
  const raw = { connects: [{ id: "demo@origin", workspace: WORKSPACE, kind: "slack", slack, bind: { runtime: "claude" }, enabled: true } as Record<string, any>] };
  const toldPeers: string[] = [];
  const wc = new WorkspaceConnects({
    data,
    hub: () => ({ chatOf: () => undefined, config: () => hubConfig(raw, data) }) as any,
    store,
    config: { raw: () => raw, updateSoon: async (write) => write(raw) },
    bus: { ask: async (peer: string) => { toldPeers.push(peer); return {}; }, on: () => {} },
    here: () => HERE,
    home: () => WORKSPACE,
    names: () => null,
    stations: () => [],
    connectorHub: () => f.client,
    reconcileConnect: async () => {},
  });
  t.after(() => wc.remote.written());

  // Legacy prepare (without paged: true) still rejects >10,000 routes.
  await assert.rejects(wc.hubMigration(WORKSPACE, "demo@origin", "prepare", {}), /too many routes/);

  // Paged prepare succeeds, returns paged: true and empty threads, and notifies distinct peers.
  const prepared = await wc.hubMigration(WORKSPACE, "demo@origin", "prepare", { paged: true });
  assert.equal(prepared.paged, true);
  assert.deepEqual(prepared.threads, []);
  assert.equal(prepared.hasFeishuThreads, false);
  assert.ok(toldPeers.includes("peer_a") && toldPeers.includes("peer_b"));

  // Token guard on routes stage (missing, wrong, or resume: true all rejected).
  await assert.rejects(wc.hubMigration(WORKSPACE, "demo@origin", "routes", {}), /Prepare this connector move again/);
  await assert.rejects(wc.hubMigration(WORKSPACE, "demo@origin", "routes", { token: "wrong" }), /Prepare this connector move again/);
  await assert.rejects(wc.hubMigration(WORKSPACE, "demo@origin", "routes", { resume: true }), /Prepare this connector move again/);

  // Paginate all routes.
  const seen = new Map<string, string>();
  let afterChannel = "";
  let afterThreadTs = "";
  let pages = 0;
  let prevKey = "";
  while (true) {
    pages += 1;
    assert.ok(pages <= 30, "bounded page count");
    const page = await wc.hubMigration(WORKSPACE, "demo@origin", "routes", {
      token: prepared.token,
      afterChannel,
      afterThreadTs,
      limit: 500,
    });
    for (const item of page.threads) {
      const k = `${item.channel}\0${item.threadTs}`;
      assert.ok(prevKey === "" || k > prevKey, "strictly monotonic key order");
      prevKey = k;
      assert.equal(seen.has(k), false, "no duplicates");
      seen.set(k, item.station);
    }
    if (page.next === null) break;
    afterChannel = page.next.channel;
    afterThreadTs = page.next.threadTs;
  }
  assert.equal(seen.size, 10050);
  assert.equal(seen.get(`C${pad5(Math.floor(5025 / 50))}\u0000${pad5(5025)}.001`), "peer_b");
  assert.equal(seen.get("C00000\u000000000.001"), HERE);
  assert.equal(seen.get("C00000\u000000001.001"), HERE);
});

test("Node hubMigration paged feishu-threads splits >300 KiB snapshot within byte and entry budgets", async (t) => {
  const f = fakeHub();
  t.after(() => f.client.stop());
  await f.opened;

  const data = await mkdtemp(join(tmpdir(), "hub-move-feishu-node-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = Store.open(join(data, "stillfail.db"));
  t.after(() => store.close());

  const feishuThreads = new FeishuThreads(join(data, "feishu-threads.json"));
  const pad = "x".repeat(220);
  const chats: Record<string, string> = {};
  const topics: Record<string, string> = {};
  const seen: Record<string, number> = {};
  for (let i = 0; i < 600; i += 1) {
    const k = `oc_${pad5(i)}`;
    chats[k] = `om_${pad5(i)}_${pad}`;
    topics[`omt_${pad5(i)}`] = `omr_${pad5(i)}_${pad}`;
    seen[k] = 1796490000000 + i;
  }
  await feishuThreads.importSnapshot("f-demo", { chats, topics, seen });
  assert.ok(Buffer.byteLength(JSON.stringify({ chats, topics, seen })) > 300_000);

  const feishu = { appId: "cli_demo", appSecret: "sec_demo" };
  const raw = { connects: [{ id: "f-demo", workspace: WORKSPACE, kind: "feishu", feishu, bind: { runtime: "claude" }, enabled: true } as Record<string, any>] };
  const wc = new WorkspaceConnects({
    data,
    hub: () => ({ chatOf: () => undefined, config: () => hubConfig(raw, data) }) as any,
    store,
    feishuThreads: {
      snapshot: (id) => feishuThreads.snapshot(id),
      import: (id, snap) => feishuThreads.importSnapshot(id, snap),
      drop: (id) => feishuThreads.drop(id),
    },
    config: { raw: () => raw, updateSoon: async (write) => write(raw) },
    bus: { ask: async () => ({}), on: () => {} },
    here: () => HERE,
    home: () => WORKSPACE,
    names: () => null,
    stations: () => [],
    connectorHub: () => f.client,
    reconcileConnect: async () => {},
  });
  t.after(() => wc.remote.written());

  const prepared = await wc.hubMigration(WORKSPACE, "f-demo", "prepare", { paged: true });
  assert.equal(prepared.paged, true);
  assert.equal(prepared.hasFeishuThreads, true);

  await assert.rejects(wc.hubMigration(WORKSPACE, "f-demo", "feishu-threads", {}), /Prepare this connector move again/);

  const merged = { chats: {} as Record<string, string>, topics: {} as Record<string, string>, seen: {} as Record<string, number> };
  let lane = "";
  let after = "";
  let pages = 0;
  const maxBytes = 65_536;
  const maxEntries = 200;
  while (true) {
    pages += 1;
    assert.ok(pages <= 20);
    const res = await wc.hubMigration(WORKSPACE, "f-demo", "feishu-threads", {
      token: prepared.token,
      lane,
      after,
      maxBytes,
      maxEntries,
    });
    assert.ok(res.feishuThreads !== null);
    const serialized = JSON.stringify(res.feishuThreads);
    assert.ok(Buffer.byteLength(serialized) <= maxBytes, `page ${pages} bytes=${Buffer.byteLength(serialized)}`);
    const cCount = Object.keys(res.feishuThreads.chats).length;
    const tCount = Object.keys(res.feishuThreads.topics).length;
    const sCount = Object.keys(res.feishuThreads.seen).length;
    assert.ok(cCount + tCount + sCount >= 1 && cCount + tCount + sCount <= maxEntries);
    Object.assign(merged.chats, res.feishuThreads.chats);
    Object.assign(merged.topics, res.feishuThreads.topics);
    Object.assign(merged.seen, res.feishuThreads.seen);
    if (res.next === null) break;
    lane = res.next.lane;
    after = res.next.after;
  }
  assert.ok(pages >= 5);
  assert.deepEqual(merged, { chats, topics, seen });

  // Direct helper check: null snapshot yields null/null.
  assert.deepEqual(pageFeishuThreadsSnapshot(null), { feishuThreads: null, next: null });

  // UTF-8 byte ordering: U+E1F3 (EF 87 B3) sorts before U+101F3 (F0 90 87 B3),
  // opposite of UTF-16 code unit order (0xE1F3 > 0xD800).
  const nonBmpSnap = {
    chats: { "\u{101F3}": "msg_high", "\u{E1F3}": "msg_bmp" },
    topics: {},
    seen: {},
  };
  const p1 = pageFeishuThreadsSnapshot(nonBmpSnap, { maxEntries: 1 });
  assert.deepEqual(p1.feishuThreads, { chats: { "\u{E1F3}": "msg_bmp" }, topics: {}, seen: {} });
  assert.deepEqual(p1.next, { lane: "chats", after: "\u{E1F3}" });
  const p2 = pageFeishuThreadsSnapshot(nonBmpSnap, { lane: p1.next!.lane, after: p1.next!.after, maxEntries: 1 });
  assert.deepEqual(p2.feishuThreads, { chats: { "\u{101F3}": "msg_high" }, topics: {}, seen: {} });
  assert.equal(p2.next, null);
});

test("Node hubMigration single-session unshadows local route and preserves empty channel/threadTs", async (t) => {
  const f = fakeHub();
  t.after(() => f.client.stop());
  await f.opened;

  const data = await mkdtemp(join(tmpdir(), "hub-move-single-node-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const dbPath = join(data, "stillfail.db");
  const store = Store.open(dbPath);
  t.after(() => store.close());

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("BEGIN");
  rawDb.prepare("INSERT INTO threads (id, surface, channel, thread_ts, created_at) VALUES (1, 'slack', 'C4', '4.4', 1), (2, 'slack', '', '', 1)").run();
  rawDb.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (1, 'sess_1', 'single-shadow', 1), (2, 'sess_2', 'single-empty', 1)").run();
  rawDb.prepare("INSERT INTO connect_threads (connect, channel, thread_ts, station) VALUES ('single-shadow', 'C4', '4.4', 'invalid station!'), ('single-shadow', 'C5', '5.5', 'peer_3'), ('single-empty', '', '', 'invalid station!')").run();
  rawDb.exec("COMMIT");
  rawDb.close();

  const slack = { appToken: "xapp-demo", botToken: "xoxb-demo" };
  const raw = {
    connects: [
      { id: "single-shadow", workspace: WORKSPACE, kind: "slack", mode: "single-session", slack, bind: { runtime: "claude" }, enabled: true } as Record<string, any>,
      { id: "single-empty", workspace: WORKSPACE, kind: "slack", mode: "single-session", slack, bind: { runtime: "claude" }, enabled: true } as Record<string, any>,
    ],
  };
  const wc = new WorkspaceConnects({
    data,
    hub: () => ({ chatOf: () => undefined, config: () => hubConfig(raw, data) }) as any,
    store,
    config: { raw: () => raw, updateSoon: async (write) => write(raw) },
    bus: { ask: async () => ({}), on: () => {} },
    here: () => HERE,
    home: () => WORKSPACE,
    names: () => null,
    stations: () => [],
    connectorHub: () => f.client,
    reconcileConnect: async () => {},
  });
  t.after(() => wc.remote.written());

  const prepShadow = await wc.hubMigration(WORKSPACE, "single-shadow", "prepare", { paged: true });
  const rShadow = await wc.hubMigration(WORKSPACE, "single-shadow", "routes", { token: prepShadow.token });
  assert.deepEqual(rShadow.threads, [{ channel: "C4", threadTs: "4.4", station: HERE }]);
  assert.equal(rShadow.next, null);

  const prepEmpty = await wc.hubMigration(WORKSPACE, "single-empty", "prepare", { paged: true });
  const rEmpty = await wc.hubMigration(WORKSPACE, "single-empty", "routes", { token: prepEmpty.token });
  assert.deepEqual(rEmpty.threads, [{ channel: "", threadTs: "", station: HERE }]);
  assert.equal(rEmpty.next, null);
});

test("Node hubMigration prepare(paged: true) preflights and rolls back cleanly on feishuThreads failure", async (t) => {
  const f = fakeHub();
  t.after(() => f.client.stop());
  await f.opened;

  const data = await mkdtemp(join(tmpdir(), "hub-move-prepare-rollback-node-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = Store.open(join(data, "stillfail.db"));
  t.after(() => store.close());

  const feishu = { appId: "cli_demo", appSecret: "sec_demo" };

  // (a) Preflight feishuThreads.snapshot throws -> connector stays enabled, no hubTransfer, no reconcile, no peer broadcast.
  const rawA = { connects: [{ id: "f-preflight", workspace: WORKSPACE, kind: "feishu", feishu, bind: { runtime: "claude" }, enabled: true } as Record<string, any>] };
  const toldA: string[] = [];
  let reconcileA = 0;
  const wcA = new WorkspaceConnects({
    data,
    hub: () => ({ chatOf: () => undefined, config: () => hubConfig(rawA, data) }) as any,
    store,
    feishuThreads: {
      snapshot: () => { throw new Error("corrupt feishu-threads.json"); },
      import: async () => {},
      drop: async () => {},
    },
    config: { raw: () => rawA, updateSoon: async (write) => write(rawA) },
    bus: { ask: async (peer: string) => { toldA.push(peer); return {}; }, on: () => {} },
    here: () => HERE,
    home: () => WORKSPACE,
    names: () => null,
    stations: () => [{ id: "peer-1" }],
    connectorHub: () => f.client,
    reconcileConnect: async () => { reconcileA += 1; },
  });
  t.after(() => wcA.remote.written());

  await assert.rejects(
    wcA.hubMigration(WORKSPACE, "f-preflight", "prepare", { paged: true }),
    /corrupt feishu-threads\.json/,
  );
  assert.equal(rawA.connects[0]!.enabled, true);
  assert.equal(rawA.connects[0]!.hubTransfer, undefined);
  assert.equal(reconcileA, 0);
  assert.deepEqual(toldA, []);

  // (b) Preflight succeeds, post-pause feishuThreads.snapshot throws ->
  // config rolled back (enabled: true, hubTransfer removed), forgetHub called, reconcileConnect called to resume, no peer broadcast.
  const rawB = { connects: [{ id: "f-rollback", workspace: WORKSPACE, kind: "feishu", feishu, bind: { runtime: "claude" }, enabled: true } as Record<string, any>] };
  const toldB: string[] = [];
  const reconcilesB: Array<[string, string]> = [];
  let snapshotCalls = 0;
  const wcB = new WorkspaceConnects({
    data,
    hub: () => ({ chatOf: () => undefined, config: () => hubConfig(rawB, data) }) as any,
    store,
    feishuThreads: {
      snapshot: () => {
        snapshotCalls += 1;
        if (snapshotCalls === 1) return { chats: {}, topics: {}, seen: {} };
        throw new Error("post-pause snapshot failed");
      },
      import: async () => {},
      drop: async () => {},
    },
    config: { raw: () => rawB, updateSoon: async (write) => write(rawB) },
    bus: { ask: async (peer: string) => { toldB.push(peer); return {}; }, on: () => {} },
    here: () => HERE,
    home: () => WORKSPACE,
    names: () => null,
    stations: () => [{ id: "peer-1" }],
    connectorHub: () => f.client,
    reconcileConnect: async (kind, id) => { reconcilesB.push([kind, id]); },
  });
  t.after(() => wcB.remote.written());

  await assert.rejects(
    wcB.hubMigration(WORKSPACE, "f-rollback", "prepare", { paged: true }),
    /post-pause snapshot failed/,
  );
  assert.equal(snapshotCalls, 2);
  assert.equal(rawB.connects[0]!.enabled, true);
  assert.equal(rawB.connects[0]!.hubTransfer, undefined);
  assert.equal(wcB.remote.hubAlias(WORKSPACE, "f-rollback"), null);
  assert.deepEqual(reconcilesB, [["feishu", "f-rollback"], ["feishu", "f-rollback"]]);
  assert.deepEqual(toldB, []);
});
