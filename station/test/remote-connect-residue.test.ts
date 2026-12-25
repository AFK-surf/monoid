// Verifies double-`@` residue pruning, promotion, single-`@` preservation for Hub adoption,
// directory replay on refresh, session repointing, keepHub vs abort revert, and empty Hub connectId refusal.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sealed } from "../src/connects/directory.ts";
import { HubConnectSurface, hubConnectIdFor } from "../src/connects/hub.ts";
import { type Described, RemoteConnects } from "../src/connects/remote.ts";
import { WorkspaceConnects } from "../src/connects/workspace.ts";
import { HUB_CONNECTORS, HUB_PEER, type FromHub, type ToHub, decodeToHub } from "../src/mesh/hub-protocol.ts";
import { HubClient, type HubSocketEvents } from "../src/mesh/hub-client.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";

function desc(workspace: string, kind: "slack" | "feishu" = "slack"): Described {
  return {
    kind,
    workspace,
    mode: "multi-session",
    requireMention: true,
    bind: { runtime: "claude" },
    botUserId: "U1",
    botName: "Bot",
    identity: null,
    platform: kind,
    team: "T1",
    cards: true,
    loginCards: true,
    mention: ["<@", ">"],
    link: null,
    has: ["api", "begin"],
    beginPost: true,
  } as unknown as Described;
}

function makeHubClient(workspace: string) {
  let inbound!: HubSocketEvents;
  const say = (frame: FromHub) => queueMicrotask(() => inbound.message(JSON.stringify(frame)));
  const here = "a".repeat(64);
  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws",
    station: here,
    cursorPath: null,
    workspaces: () => [workspace],
    dial: (_url, events) => {
      inbound = events;
      queueMicrotask(() => {
        events.open();
        say({ type: "challenge", nonce: "residue-test" });
      });
      return {
        send: (data) => {
          if (typeof data !== "string") return;
          const frame: ToHub | null = decodeToHub(data);
          if (frame?.type === "hello") {
            say({ type: "welcome", protocol: 1, hubId: "fixture", station: here, epoch: frame.epoch, caps: [HUB_CONNECTORS] });
          }
        },
        close: () => {},
      };
    },
  });
  const opened = new Promise<void>((resolve) => client.onConnected(resolve));
  client.start();
  return { client, opened };
}

test("RemoteConnects.pruneRemoved preserves single-@ entries while pruning double-@ residue and moved respects keepHub", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-residue-"));
  try {
    const rc = new RemoteConnects(dir, () => "st-here", async () => ({ result: null }), () => null);
    await rc.ready();
    rc.learn("keep-no-hook@st-orig@st-old", "st-x", desc("ws_a"));
    await rc.written();
    rc.pruneRemoved("keep-no-hook@st-orig", "ws_a");
    await rc.written();
    const keptWithoutHook = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
    assert.equal(keptWithoutHook["keep-no-hook@st-orig@st-old"]?.station, "st-x", "double-@ ghost must stay when repoint hook is absent");
    rc.setGhostHooks({ repoint: () => true });

    rc.learn("dead@st-orig", "st-b", desc("ws_a"));
    rc.learn("claude@st-orig", HUB_PEER, desc("ws_a"), "claude-wire");
    rc.learn("claude@st-orig@st-b", "st-x", desc("ws_a"));
    rc.learn("other@st-orig", "st-b", desc("ws_b"));
    rc.learn("foo", "st-b", desc("ws_a"));
    rc.learn("foo@st-c", "st-c", desc("ws_a"));
    rc.learn("mv@st-orig", "st-old", desc("ws_a"));
    rc.learn("mv@st-orig@st-old", "st-x", desc("ws_a"));
    rc.learn("orphan@st-orig@st-old", "st-x", desc("ws_a"));
    rc.learn("wait@st-orig@st-old", "st-x", desc("ws_a"));
    rc.learn("revert@st-orig", HUB_PEER, desc("ws_a"), "revert-wire");
    await rc.written();

    rc.pruneRemoved("dead@st-orig", "ws_a");
    rc.pruneRemoved("claude@st-orig", "ws_a");
    rc.moved("claude@st-orig", "st-stale", undefined, "ws_a", { keepHub: true });
    rc.pruneRemoved("other@st-orig", "ws_a");
    rc.pruneRemoved("foo", "ws_a");
    rc.moved("mv@st-orig", "st-new", undefined, "ws_a", { keepHub: true });
    rc.moved("orphan@st-orig", "st-new", undefined, "ws_a", { keepHub: true });
    rc.moved("wait@st-orig", HUB_PEER, undefined, "ws_a", { keepHub: true });
    rc.moved("revert@st-orig", "st-orig", undefined, "ws_a");
    await rc.written();

    const saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string; connectId?: string }>;
    assert.equal(saved["dead@st-orig"]?.station, "st-b", "single-@ entry must be kept for late Hub adoption");
    assert.equal(saved["claude@st-orig"]?.station, HUB_PEER, "Hub alias must be preserved when keepHub is true");
    assert.equal(saved["claude@st-orig"]?.connectId, "claude-wire", "Hub connectId must be preserved");
    assert.equal(saved["claude@st-orig@st-b"], undefined, "relayed double-@ residue must be pruned");
    assert.equal(saved["other@st-orig"]?.station, "st-b", "cross-workspace entry must be preserved");
    assert.equal(saved["foo"]?.station, "st-b", "local-origin single entry must be kept");
    assert.equal(saved["foo@st-c"]?.station, "st-c", "unrelated single-@ peer entry must be preserved");
    assert.equal(saved["mv@st-orig"]?.station, "st-new", "moved entry updated to new holder");
    assert.equal(saved["mv@st-orig@st-old"], undefined, "relayed double-@ residue pruned on peer move");
    assert.equal(saved["orphan@st-orig"]?.station, "st-new", "orphan double-@ promoted to new holder on active move");
    assert.equal(saved["orphan@st-orig@st-old"], undefined, "orphan double-@ residue pruned after promotion");
    assert.equal(saved["wait@st-orig@st-old"]?.station, "st-x", "sole ghost kept when Hub move lacks connectId");
    assert.equal(saved["revert@st-orig"]?.station, "st-orig", "explicit move without keepHub may revert a Hub alias");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkspaceConnects.refreshDirectory replays pre-existing removed claims, repoints sessions, and keeps unresolvable ghosts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-residue-"));
  const store = Store.open(join(dir, "stillfail.db"));
  try {
    store.db.exec(`
      INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws)
      VALUES
        ('s-ember', 'ember@st-orig@st-old', 'thread', 'claude', 'p1', '/tmp', 'tok-ember', 1, 1, 'ws_dir_only'),
        ('s-gone', 'gone@st-orig@st-old', 'thread', 'claude', 'p1', '/tmp', 'tok-gone', 1, 1, 'ws_dir_only');
      INSERT INTO threads(id, surface, channel, thread_ts, created_at)
      VALUES (1, 'slack:T1', 'C1', '1.1', 1), (2, 'slack:T1', 'C1', '2.2', 1);
      INSERT INTO thread_sessions(thread, session, connect, joined_at)
      VALUES (1, 's-ember', 'ember@st-orig@st-old', 1), (2, 's-gone', 'gone@st-orig@st-old', 1);
    `);

    const emberRemoved = sealed({
      known: { id: "ember", origin: "st-orig" },
      workspace: "ws_dir_only",
      kind: "slack",
      fingerprint: "fp-ember",
      name: "Ember",
      botImage: null,
      team: "T1",
      mode: "multi-session",
      allowlist: [],
      holder: "st-old",
      epoch: 2,
      removed: true,
    });
    const goneRemoved = sealed({
      known: { id: "gone", origin: "st-orig" },
      workspace: "ws_dir_only",
      kind: "slack",
      fingerprint: "fp-gone",
      name: "Gone",
      botImage: null,
      team: "T1",
      mode: "multi-session",
      allowlist: [],
      holder: "st-old",
      epoch: 2,
      removed: true,
    });
    writeFileSync(join(dir, "connects-directory.json"), JSON.stringify({ v: 1, claims: [emberRemoved, goneRemoved] }) + "\n");
    writeFileSync(
      join(dir, "remote-connects.json"),
      JSON.stringify({
        "ember@st-orig": { station: HUB_PEER, described: desc("ws_dir_only"), connectId: "ember-wire" },
        "ember@st-orig@st-old": { station: "st-x", described: desc("ws_dir_only") },
        "gone@st-orig@st-old": { station: "st-x", described: desc("ws_dir_only") },
      }) + "\n",
    );
    const wc = new WorkspaceConnects({
      data: dir,
      here: () => "st-here",
      home: () => "ws_home",
      config: { raw: () => ({ connects: [] }), updateSoon: async () => {}, listen: () => () => {} },
      store,
      bus: { on: () => {}, ask: async () => ({}) },
      stations: () => [],
      names: () => null,
    } as never);
    await wc.remote.ready();
    await wc.refreshDirectory();
    await wc.remote.written();

    const saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
    assert.equal(saved["ember@st-orig"]?.station, HUB_PEER, "canonical Hub alias must be preserved");
    assert.equal(saved["ember@st-orig@st-old"], undefined, "pre-existing removed claim must prune resolvable double-@ residue");
    assert.equal(saved["gone@st-orig@st-old"]?.station, "st-x", "unresolvable ghost referenced by a live session must stay");

    const sEmber = store.db.prepare("SELECT connect FROM sessions WHERE key = 's-ember'").get() as { connect: string };
    const tsEmber = store.db.prepare("SELECT connect FROM thread_sessions WHERE thread = 1 AND session = 's-ember'").get() as { connect: string };
    const sGone = store.db.prepare("SELECT connect FROM sessions WHERE key = 's-gone'").get() as { connect: string };
    assert.equal(sEmber.connect, "ember@st-orig", "sessions.connect must be repointed before deleting ghost");
    assert.equal(tsEmber.connect, "ember@st-orig", "thread_sessions.connect must be repointed before deleting ghost");
    assert.equal(sGone.connect, "gone@st-orig@st-old", "unresolvable session must stay intact");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offline peer receiving removed claim before first Hub event still adopts legacy single-@ alias", async (t) => {
  const ws = "ws-fictional";
  const { client, opened } = makeHubClient(ws);
  t.after(() => client.stop());
  await opened;
  const peerData = mkdtempSync(join(tmpdir(), "hub-adopt-removed-"));
  t.after(() => rmSync(peerData, { recursive: true, force: true }));

  const handlers = new Map<string, (peer: string, req: any, w?: string) => Promise<any>>();
  const received: string[] = [];
  const peerWc = new WorkspaceConnects({
    data: peerData,
    hub: () => ({
      quietIn: () => false,
      movedTo: () => null,
      receive: async (connect: string) => { received.push(connect); },
      config: () => hubConfig({ connects: [] }, peerData),
    }) as any,
    store: { connectLocalThreads: () => [], connectThreads: () => [], hasConnectThread: () => false, dropConnectThreads: () => {} } as any,
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {} },
    bus: { ask: async () => ({}), on: (method: string, handler: any) => { handlers.set(method, handler); } },
    here: () => "peer-gt1",
    home: () => ws,
    names: () => null,
    stations: () => [{ id: "origin-1", name: "origin" }, { id: "peer-gt1", name: "peer" }],
    connectorHub: () => client,
    reconcileConnect: async () => {},
  } as any);
  t.after(() => peerWc.remote.written());

  const movedLocal = "ember@origin-1";
  const movedHubId = hubConnectIdFor(movedLocal);
  const d = { ...desc(ws), team: "T1", botUserId: "U_BOT1" };
  peerWc.remote.learn(movedLocal, "origin-1", d);
  await peerWc.remote.written();

  const claim = sealed({
    known: { id: "ember", origin: "origin-1" },
    workspace: ws,
    kind: "slack",
    fingerprint: "fp-ember",
    name: "ember",
    botImage: null,
    team: "T1",
    mode: "multi-session",
    allowlist: [],
    holder: "origin-1",
    epoch: 2,
    removed: true,
  });
  await handlers.get("connect.claim")!("origin-1", { claims: [claim] }, ws);
  await peerWc.remote.written();
  assert.ok(peerWc.remote.connects().some((c) => c.id === movedLocal), "removed claim must not delete single-@ before Hub event");

  await handlers.get("connect.event")!(
    HUB_PEER,
    { connect: `${movedHubId}@hub`, described: d, event: { type: "message", message: { channel: "C1", threadTs: "10.1", ts: "10.1", user: "U1", text: "hi", addressed: true } } },
    ws,
  );
  assert.equal(received[0], movedLocal, "first Hub event must adopt legacy single-@ id");
  assert.equal(peerWc.remote.hubAlias(ws, movedHubId), movedLocal);
});

test("HubConnectSurface refuses an empty connectId across api, uploadFiles, begin, and moveRoute", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-empty-id-"));
  try {
    const f = join(dir, "a.txt");
    writeFileSync(f, "hi");
    let called = 0;
    const surface = new HubConnectSurface(
      "bad@hub.ws_a",
      { id: "   ", origin: "hub" },
      desc("ws_a"),
      () => {
        called += 1;
        throw new Error("should not call link()");
      },
      null,
    );
    await assert.rejects(() => surface.api("auth.test", {}), /Hub connector id is missing/);
    await assert.rejects(() => surface.post({ channel: "C1", threadTs: "1.1" }, "hi", [{ path: f, name: "a.txt", size: 0 }]), /Hub connector id is missing/);
    await assert.rejects(() => surface.begin("C1", "hi"), /Hub connector id is missing/);
    await assert.rejects(() => surface.moveRoute("C1", "1.1", "st-next"), /Hub connector id is missing/);
    assert.equal(called, 0, "link() must never be called when connectId is empty");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hub -> station move reverts stale Hub alias only on newly won claim, not replay", async (t) => {
  const ws = "ws-fictional";
  const peerData = mkdtempSync(join(tmpdir(), "hub-back-"));
  t.after(() => rmSync(peerData, { recursive: true, force: true }));
  const handlers = new Map<string, (peer: string, req: any, w?: string) => Promise<any>>();
  const peerWc = new WorkspaceConnects({
    data: peerData,
    hub: () => ({ quietIn: () => false, movedTo: () => null, receive: async () => {}, config: () => hubConfig({ connects: [] }, peerData) }) as any,
    store: { connectLocalThreads: () => [], connectThreads: () => [], hasConnectThread: () => false, dropConnectThreads: () => {} } as any,
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {} },
    bus: { ask: async () => ({}), on: (method: string, handler: any) => { handlers.set(method, handler); } },
    here: () => "peer-gt1",
    home: () => ws,
    names: () => null,
    stations: () => [{ id: "origin-1", name: "origin" }, { id: "peer-gt1", name: "peer" }],
    reconcileConnect: async () => {},
  } as any);
  t.after(() => peerWc.remote.written());
  const local = "ember@origin-1";
  const d = desc(ws);
  await peerWc.remote.ready();
  peerWc.remote.learn(local, "origin-1", d);
  peerWc.remote.moved(local, HUB_PEER, hubConnectIdFor(local), ws);
  await peerWc.remote.written();

  // Pre-existing claim already on disk at epoch=3: replay keeps Hub alias intact.
  const claim = sealed({ known: { id: "ember", origin: "origin-1" }, workspace: ws, kind: "slack", fingerprint: "fp-ember", name: "ember", botImage: null, team: "T1", mode: "multi-session", allowlist: [], holder: "origin-1", epoch: 3, removed: false });
  writeFileSync(join(peerData, "connects-directory.json"), JSON.stringify({ v: 1, claims: [claim] }) + "\n");
  const replayWc = new WorkspaceConnects({
    data: peerData,
    hub: () => ({ quietIn: () => false, movedTo: () => null, receive: async () => {}, config: () => hubConfig({ connects: [] }, peerData) }) as any,
    store: { connectLocalThreads: () => [], connectThreads: () => [], hasConnectThread: () => false, dropConnectThreads: () => {} } as any,
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {} },
    bus: { ask: async () => ({}), on: () => {} },
    here: () => "peer-gt1",
    home: () => ws,
    names: () => null,
    stations: () => [{ id: "origin-1", name: "origin" }, { id: "peer-gt1", name: "peer" }],
    reconcileConnect: async () => {},
  } as any);
  await replayWc.remote.ready();
  await replayWc.refreshDirectory();
  await replayWc.remote.written();
  let saved = JSON.parse(readFileSync(join(peerData, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
  assert.equal(saved[local]?.station, HUB_PEER, "replay must preserve Hub alias");

  // Newly won claim over bus (`connect.claim`): reverts stale Hub alias back to origin-1.
  await handlers.get("connect.claim")!("origin-1", { claims: [claim] }, ws);
  await peerWc.remote.written();
  saved = JSON.parse(readFileSync(join(peerData, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
  assert.equal(saved[local]?.station, "origin-1", "newly won claim must revert stale Hub alias to new holder");
});

test("bus connect.moved repoints sessions with change event, checks compatibility, resolves hashed Hub alias, uses index, and survives write failure", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moved-residue-"));
  const store = Store.open(join(dir, "stillfail.db"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // EXPLAIN QUERY PLAN must avoid full table scan on thread_sessions.
  const plan = store.db.prepare(
    "EXPLAIN QUERY PLAN UPDATE thread_sessions SET connect = ?1 WHERE session IN (SELECT key FROM sessions WHERE connect = ?2 AND (ws = ?3 OR (?4 = 1 AND (ws IS NULL OR ws = '')))) AND connect = ?2",
  ).all("a@orig", "a@orig@p", "ws_a", 1) as { detail: string }[];
  const planText = plan.map((r) => r.detail).join(" | ");
  assert.ok(planText.includes("sessions_by_connect"), `expected sessions_by_connect index, got: ${planText}`);
  assert.ok(!planText.includes("SCAN thread_sessions"), `must not full-scan thread_sessions, got: ${planText}`);

  const changed: string[] = [];
  store.subscribe((ch) => {
    if (ch.type === "session") changed.push(ch.key);
  });
  store.db.exec(`
    INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws)
    VALUES
      ('s-mv', 'mv@st-orig@st-old', 'thread', 'claude', 'p1', '/tmp', 'tok-mv', 1, 1, 'ws_a'),
      ('s-xws', 'xws@st-orig@st-old', 'thread', 'claude', 'p1', '/tmp', 'tok-xws', 1, 1, 'ws_a'),
      ('s-bot', 'bot@st-orig@st-old', 'thread', 'claude', 'p1', '/tmp', 'tok-bot', 1, 1, 'ws_a'),
      ('s-hash', 'hs@st-orig@st-old', 'thread', 'claude', 'p1', '/tmp', 'tok-hash', 1, 1, 'ws_a'),
      ('s-crash', 'cr@st-orig@st-old', 'thread', 'claude', 'p1', '/tmp', 'tok-crash', 1, 1, 'ws_a');
    INSERT INTO threads(id, surface, channel, thread_ts, created_at)
    VALUES (1,'slack:T1','C1','1.1',1),(2,'slack:T1','C1','2.2',1),(3,'slack:T1','C1','3.3',1),(4,'slack:T1','C1','4.4',1),(5,'slack:T1','C1','5.5',1);
    INSERT INTO thread_sessions(thread, session, connect, joined_at)
    VALUES (1,'s-mv','mv@st-orig@st-old',1),(2,'s-xws','xws@st-orig@st-old',1),(3,'s-bot','bot@st-orig@st-old',1),(4,'s-hash','hs@st-orig@st-old',1),(5,'s-crash','cr@st-orig@st-old',1);
  `);

  const handlers = new Map<string, (peer: string, req: any, w?: string) => Promise<any>>();
  const wc = new WorkspaceConnects({
    data: dir,
    here: () => "st-here",
    home: () => "ws_a",
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {}, listen: () => () => {} },
    store,
    bus: { on: (method: string, h: any) => { handlers.set(method, h); }, ask: async () => ({}) },
    stations: () => [{ id: "st-new", name: "new" }],
    names: () => null,
  } as never);
  await wc.remote.ready();
  const hsWire = hubConnectIdFor("hs@st-orig");
  wc.remote.learn("mv@st-orig@st-old", "st-old", desc("ws_a"));
  wc.remote.learn("xws@st-orig", "st-b", desc("ws_b"));
  wc.remote.learn("xws@st-orig@st-old", "st-old", desc("ws_a"));
  wc.remote.learn("bot@st-orig", "st-b", { ...desc("ws_a"), botUserId: "U2" });
  wc.remote.learn("bot@st-orig@st-old", "st-old", { ...desc("ws_a"), botUserId: "U1" });
  wc.remote.learn("hs-abcd1234@hub.ws_a", HUB_PEER, desc("ws_a"), hsWire);
  wc.remote.learn("hs@st-orig@st-old", "st-old", desc("ws_a"));
  wc.remote.learn("cr@st-orig@st-old", "st-old", desc("ws_a"));
  await wc.remote.written();

  // Bus MOVED promotes mv@st-orig, repoints s-mv + thread_sessions, notifies store subscribers, and deletes ghost.
  await handlers.get("connect.moved")!("st-new", { connect: { id: "mv", origin: "st-orig" }, station: "st-new" }, "ws_a");
  await wc.remote.written();
  let saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
  assert.equal(saved["mv@st-orig"]?.station, "st-new");
  assert.equal(saved["mv@st-orig@st-old"], undefined);
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-mv'").get() as { connect: string }).connect, "mv@st-orig");
  assert.equal((store.db.prepare("SELECT connect FROM thread_sessions WHERE thread = 1 AND session = 's-mv'").get() as { connect: string }).connect, "mv@st-orig");
  assert.ok(changed.includes("s-mv"), "repointConnect must emit session change event");

  // Incompatible targets (cross-workspace and same-ws T1/U1 -> T1/U2) keep original references and ghosts intact.
  wc.remote.pruneRemoved("xws@st-orig", "ws_a");
  wc.remote.pruneRemoved("bot@st-orig", "ws_a");
  // Hashed Hub alias (<id>-<hash>@hub.<ws>) is resolved and repointed cleanly.
  wc.remote.pruneRemoved("hs@st-orig", "ws_a");
  await wc.remote.written();
  saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
  assert.equal(saved["xws@st-orig@st-old"]?.station, "st-old");
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-xws'").get() as { connect: string }).connect, "xws@st-orig@st-old");
  assert.equal(saved["bot@st-orig@st-old"]?.station, "st-old");
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-bot'").get() as { connect: string }).connect, "bot@st-orig@st-old");
  assert.equal(saved["hs@st-orig@st-old"], undefined);
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-hash'").get() as { connect: string }).connect, "hs-abcd1234@hub.ws_a");

  // Step 1 write failure (EISDIR on remote-connects.json): rollback promotion, leave SQLite and ghost intact.
  const rf = join(dir, "remote-connects.json");
  const snapshot = readFileSync(rf, "utf8");
  rmSync(rf);
  mkdirSync(rf);
  await handlers.get("connect.moved")!("st-new", { connect: { id: "cr", origin: "st-orig" }, station: "st-new" }, "ws_a");
  await wc.remote.written();
  assert.equal(wc.remote.connects().some((c) => c.id === "cr@st-orig"), false, "failed Step 1 must roll back promoted route");
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-crash'").get() as { connect: string }).connect, "cr@st-orig@st-old");
  assert.equal(wc.remote.connects().some((c) => c.id === "cr@st-orig@st-old"), true);

  // Recovery after disk writable again: retry converges cleanly.
  rmSync(rf, { recursive: true, force: true });
  writeFileSync(rf, snapshot);
  await handlers.get("connect.moved")!("st-new", { connect: { id: "cr", origin: "st-orig" }, station: "st-new" }, "ws_a");
  await wc.remote.written();
  saved = JSON.parse(readFileSync(rf, "utf8")) as Record<string, { station: string }>;
  assert.equal(saved["cr@st-orig"]?.station, "st-new");
  assert.equal(saved["cr@st-orig@st-old"], undefined);
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-crash'").get() as { connect: string }).connect, "cr@st-orig");
});

test("v6: loaded missing Hub connectId refuses calls, interleaved moves converge, claim filters and ambiguous ghosts fail closed, and Hub alias reuses hashed key", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "residue-v6-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = Store.open(join(dir, "store.db"), null);
  t.after(() => store.close());
  store.db.exec(`
    INSERT INTO sessions(key,connect,scope,runtime,profile,model,workspace,token,running,created_at,last_active_at,ws)
    VALUES
      ('s-seq','seq@st-orig@st-old','s','claude','cc','m','/tmp','t-seq',0,1,1,'ws_a'),
      ('s-fk','fk@st-orig@st-old','s','claude','cc','m','/tmp','t-fk',0,1,1,'ws_a'),
      ('s-tm','tm@st-orig@st-old','s','claude','cc','m','/tmp','t-tm',0,1,1,'ws_a'),
      ('s-amb','amb@st-orig@st-old1','s','claude','cc','m','/tmp','t-amb',0,1,1,'ws_a'),
      ('s-hb','hb@st-orig@st-old','s','claude','cc','m','/tmp','t-hb',0,1,1,'ws_a');
  `);
  const hbWire = hubConnectIdFor("hb@st-orig");
  writeFileSync(
    join(dir, "remote-connects.json"),
    JSON.stringify({
      "nocid@st-orig": { station: HUB_PEER, described: desc("ws_a") },
      "seq@st-orig@st-old": { station: "st-old", described: desc("ws_a") },
      "fk@st-orig@st-old": { station: "st-old", described: { ...desc("ws_a"), kind: "feishu", platform: "feishu" } },
      "tm@st-orig@st-old": { station: "st-old", described: { ...desc("ws_a"), team: "T2" } },
      "amb@st-orig@st-old1": { station: "st-old1", described: { ...desc("ws_a"), team: "T1", botUserId: "U1" } },
      "amb@st-orig@st-old2": { station: "st-old2", described: { ...desc("ws_a"), team: "T1", botUserId: "U2" } },
      "hb@st-orig": { station: "st-old", described: desc("ws_a") },
      "hb@st-orig@st-old": { station: "st-old", described: desc("ws_a") },
      "hb-9999@hub.ws_a": { station: HUB_PEER, connectId: hbWire, described: desc("ws_a") },
    }) + "\n",
  );
  let hubCalls = 0;
  const wc = new WorkspaceConnects({
    data: dir,
    here: () => "st-here",
    home: () => "ws_a",
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {}, listen: () => () => {} },
    store,
    bus: { on: () => {}, ask: async () => ({}) },
    stations: () => [],
    names: () => null,
    connectorHub: () => {
      hubCalls += 1;
      throw new Error("connectorHub must not be called when connectId is missing");
    },
  } as never);
  await wc.remote.ready();

  // Loaded Hub record without connectId keeps origin/main and Pion remote_hub_wire_id bare-ID fallback for parity.
  const noCidSurface = wc.remote.surface("nocid@st-orig");
  assert.ok(noCidSurface instanceof HubConnectSurface);
  assert.equal(noCidSurface.known.id, "nocid");
  assert.equal(hubCalls, 0);

  // P1-1: interleaved moves from ghost-only state converge to the later target (st-q).
  wc.remote.moved("seq@st-orig", "st-p", undefined, "ws_a", { kind: "slack" });
  wc.remote.moved("seq@st-orig", "st-q", undefined, "ws_a", { kind: "slack" });

  // P1-2: kind mismatch, team mismatch, and disagreeing ghosts refuse promotion and keep residue intact.
  wc.remote.moved("fk@st-orig", "st-q", undefined, "ws_a", { kind: "slack" });
  wc.remote.moved("tm@st-orig", "st-q", undefined, "ws_a", { kind: "slack", team: "T1" });
  wc.remote.moved("amb@st-orig", "st-q", undefined, "ws_a", { kind: "slack", team: "T1" });

  // P2: explicit move to Hub when single-@ peer, double-@ ghost, and hashed Hub alias coexist migrates ghost to alias.
  wc.remote.moved("hb@st-orig", HUB_PEER, hbWire, "ws_a", { kind: "slack" });

  await wc.remote.written();
  const saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
  assert.equal(saved["seq@st-orig"]?.station, "st-q");
  assert.equal(saved["seq@st-orig@st-old"], undefined);
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-seq'").get() as { connect: string }).connect, "seq@st-orig");

  assert.equal(saved["fk@st-orig"], undefined);
  assert.equal(saved["fk@st-orig@st-old"]?.station, "st-old");
  assert.equal(saved["tm@st-orig"], undefined);
  assert.equal(saved["tm@st-orig@st-old"]?.station, "st-old");
  assert.equal(saved["amb@st-orig"], undefined);
  assert.equal(saved["amb@st-orig@st-old1"]?.station, "st-old1");
  assert.equal(saved["amb@st-orig@st-old2"]?.station, "st-old2");

  assert.equal(saved["hb@st-orig"]?.station, "st-old", "single-@ peer record kept intact");
  assert.equal(saved["hb@st-orig@st-old"], undefined, "double-@ ghost deleted after repointing to Hub alias");
  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-hb'").get() as { connect: string }).connect, "hb-9999@hub.ws_a");
});

test("v7: repointConnect updates same-ws guest thread_sessions rows and keeps ghost if another ws still references it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guest-thread-residue-"));
  const store = Store.open(join(dir, "store.db"), null);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.db.exec(`
    INSERT INTO sessions(key,connect,scope,runtime,profile,model,workspace,token,running,created_at,last_active_at,ws)
    VALUES
      ('s-own','ember@orig-a@st-b','thread','claude','p1','m','/tmp','tok-1',0,1,1,'ws_a'),
      ('s-guest','other@orig-a','thread','claude','p1','m','/tmp','tok-2',0,1,1,'ws_a'),
      ('s-other-ws','other@orig-b','thread','claude','p1','m','/tmp','tok-3',0,1,1,'ws_b');
    INSERT INTO threads(id,surface,channel,thread_ts,created_at) VALUES (1,'slack:T1','C1','1.1',1),(2,'slack:T1','C2','2.1',1);
    INSERT INTO thread_sessions(thread,session,connect,joined_at)
    VALUES
      (1,'s-own','ember@orig-a@st-b',1),
      (1,'s-guest','ember@orig-a@st-b',2),
      (2,'s-other-ws','xws@orig-a@st-b',3);
  `);
  const handlers = new Map<string, (peer: string, req: unknown, w?: string) => Promise<unknown>>();
  const wc = new WorkspaceConnects({
    data: dir,
    here: () => "st-here",
    home: () => "ws_a",
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {}, listen: () => () => {} },
    store,
    bus: { on: (m: string, h: (peer: string, req: unknown, w?: string) => Promise<unknown>) => { handlers.set(m, h); }, ask: async () => ({}) },
    stations: () => [{ id: "st-new", name: "new" }],
    names: () => null,
  } as never);
  await wc.remote.ready();
  wc.remote.learn("ember@orig-a@st-b", "st-b", desc("ws_a"));
  wc.remote.learn("xws@orig-a@st-b", "st-b", desc("ws_a"));
  wc.remote.learn("other@orig-a", "orig-a", desc("ws_a"));
  await wc.remote.written();
  await handlers.get("connect.moved")!("st-new", { connect: { id: "ember", origin: "orig-a" }, station: "st-new" }, "ws_a");
  await handlers.get("connect.moved")!("st-new", { connect: { id: "xws", origin: "orig-a" }, station: "st-new" }, "ws_a");
  await wc.remote.written();

  const saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, { station: string }>;
  const t1 = (store.db.prepare("SELECT session, connect FROM thread_sessions WHERE thread = 1 ORDER BY session").all() as { session: string; connect: string }[])
    .map((r) => ({ session: r.session, connect: r.connect }));
  assert.deepEqual(t1, [
    { session: "s-guest", connect: "ember@orig-a" },
    { session: "s-own", connect: "ember@orig-a" },
  ]);
  assert.equal(saved["ember@orig-a"]?.station, "st-new");
  assert.equal(saved["ember@orig-a@st-b"], undefined, "fully cleared guest+owned ghost pruned");

  const t2 = (store.db.prepare("SELECT session, connect FROM thread_sessions WHERE thread = 2").all() as { session: string; connect: string }[])
    .map((r) => ({ session: r.session, connect: r.connect }));
  assert.deepEqual(t2, [{ session: "s-other-ws", connect: "xws@orig-a@st-b" }]);
  assert.equal(saved["xws@orig-a@st-b"]?.station, "st-b", "cross-ws guest reference keeps ghost alive");
});

test("v8: concurrent learn during persist skips stale ghost repoint/delete and never rolls back newer route", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ghost-conc-"));
  const store = Store.open(join(dir, "store.db"), null);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.db.exec(`
    INSERT INTO sessions(key,connect,scope,runtime,profile,model,workspace,token,running,created_at,last_active_at,ws)
    VALUES
      ('s-ghost','conc@orig-a@st-b','thread','claude','p1','m','/tmp','tok-1',0,1,1,'ws_a'),
      ('s-rb','rb@orig-a','thread','claude','p1','m','/tmp','tok-2',0,1,1,'ws_a');
  `);
  const wc = new WorkspaceConnects({
    data: dir,
    here: () => "st-here",
    home: () => "ws_a",
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {}, listen: () => () => {} },
    store,
    bus: { on: () => {}, ask: async () => ({}) },
    stations: () => [],
    names: () => null,
  } as never);
  await wc.remote.ready();

  // Case 1: ghost updated via learn() while persist is suspended must not be repointed or deleted.
  const t1Desc = { ...desc("ws_a"), team: "T1" };
  const t2Desc = { ...desc("ws_a"), team: "T2" };
  wc.remote.learn("conc@orig-a@st-b", "st-b", t1Desc);
  await wc.remote.written();

  const file = (wc.remote as unknown as { file: { write: (s: string) => Promise<void> } }).file;
  const origWrite = file.write.bind(file);
  let releaseWrite!: () => void;
  let enteredWrite!: () => void;
  const entered = new Promise<void>((res) => { enteredWrite = res; });
  let holdFirst = true;
  file.write = async (s: string) => {
    if (!holdFirst) return origWrite(s);
    holdFirst = false;
    enteredWrite();
    await new Promise<void>((res) => { releaseWrite = res; });
    await origWrite(s);
  };
  wc.remote.moved("conc@orig-a", "st-p", undefined, "ws_a", { kind: "slack" });
  await entered;
  wc.remote.learn("conc@orig-a@st-b", "st-b", t2Desc);
  file.write = origWrite;
  releaseWrite();
  await wc.remote.written();

  assert.equal((store.db.prepare("SELECT connect FROM sessions WHERE key = 's-ghost'").get() as { connect: string }).connect, "conc@orig-a@st-b");
  assert.equal(wc.remote.surface("conc@orig-a@st-b")?.described.team, "T2", "newer T2 ghost must survive stale migration");

  // Case 2: failing persist must not overwrite a concurrent learn() update with the old value.
  wc.remote.learn("rb@orig-a", "st-old", t1Desc);
  wc.remote.learn("rb@orig-a@st-old", "st-old", t1Desc);
  await wc.remote.written();
  let enteredFail!: () => void;
  let rejectFail!: (e: Error) => void;
  const failEntered = new Promise<void>((res) => { enteredFail = res; });
  let failFirst = true;
  file.write = async (s: string) => {
    if (!failFirst) return origWrite(s);
    failFirst = false;
    enteredFail();
    await new Promise<void>((_, rej) => { rejectFail = rej; });
  };
  wc.remote.moved("rb@orig-a", "st-p", undefined, "ws_a", { kind: "slack" });
  await failEntered;
  wc.remote.learn("rb@orig-a", "st-newer", t2Desc);
  file.write = origWrite;
  rejectFail(new Error("simulated disk failure"));
  await wc.remote.written();

  assert.equal(wc.remote.surface("rb@orig-a")?.described.team, "T2", "rollback must not clobber concurrent learn()");
  assert.equal(wc.remote.surface("rb@orig-a")?.station, "st-newer");
});

test("forgetHub waits for initial remote-connects.json load before removing a Hub alias", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "forget-hub-load-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "remote-connects.json"),
    JSON.stringify({
      "support@hub.ws_a": { station: HUB_PEER, described: desc("ws_a"), connectId: "support" },
    }) + "\n",
  );

  const rc = new RemoteConnects(dir, () => "st-here", async () => ({ result: null }), () => null);
  const forgotten = rc.forgetHub("support@hub.ws_a");
  assert.equal(rc.writing(), true, "writing() must report true while forgetHub is pending");
  await forgotten;
  await rc.ready();
  await rc.written();

  assert.equal(rc.hubConnectId("support@hub.ws_a", "ws_a"), null, "load() must not resurrect a Hub alias forgotten before ready()");
  assert.equal(rc.surface("support@hub.ws_a"), undefined);
  const saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, unknown>;
  assert.equal(saved["support@hub.ws_a"], undefined, "forgotten Hub alias must be removed from disk");
});

test("forgetHub write-error rollback preserves concurrent learn updates and clears stale surfaces", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "forget-hub-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rc = new RemoteConnects(dir, () => "st-here", async () => ({ result: null }), () => null);
  await rc.ready();

  const t1Desc = { ...desc("ws_a"), team: "T1" };
  const t2Desc = { ...desc("ws_a"), team: "T2" };
  await rc.learnHub("swap@hub.ws_a", "ws_a", t1Desc, "swap-cid");
  await rc.learnHub("keep@hub.ws_a", "ws_a", t1Desc, "keep-cid");

  // Case 1: concurrent learn() during a failing forgetHub write must not be overwritten by rollback.
  const file = (rc as unknown as { file: { write: (s: string) => Promise<void> } }).file;
  const origWrite = file.write.bind(file);
  let enteredFail!: () => void;
  let rejectFail!: (e: Error) => void;
  const failEntered = new Promise<void>((res) => { enteredFail = res; });
  let failFirst = true;
  file.write = async (s: string) => {
    if (!failFirst) return origWrite(s);
    failFirst = false;
    enteredFail();
    await new Promise<void>((_, rej) => { rejectFail = rej; });
  };
  const forgetting = rc.forgetHub("swap@hub.ws_a");
  await failEntered;
  rc.learn("swap@hub.ws_a", "st-peer", t2Desc);
  assert.equal(rc.surface("swap@hub.ws_a")?.station, "st-peer");
  file.write = origWrite;
  rejectFail(new Error("simulated forgetHub disk failure"));
  await assert.rejects(forgetting, /simulated forgetHub disk failure/);
  await rc.written();

  assert.equal(rc.hubConnectId("swap@hub.ws_a", "ws_a"), null, "rollback must not restore stale Hub alias over concurrent learn()");
  assert.equal(rc.surface("swap@hub.ws_a")?.station, "st-peer");
  assert.equal(rc.surface("swap@hub.ws_a")?.described.team, "T2");

  // Case 2: without a concurrent update, a failing forgetHub write rolls back cleanly.
  file.write = async () => {
    file.write = origWrite;
    throw new Error("disk full");
  };
  await assert.rejects(rc.forgetHub("keep@hub.ws_a"), /disk full/);
  assert.equal(rc.hubConnectId("keep@hub.ws_a", "ws_a"), "keep-cid");
  assert.equal(rc.surface("keep@hub.ws_a")?.station, HUB_PEER);

  // Case 3: failing learnHub write clears any surface cached while write was in flight.
  let enteredLearnFail!: () => void;
  let rejectLearnFail!: (e: Error) => void;
  const learnFailEntered = new Promise<void>((res) => { enteredLearnFail = res; });
  file.write = async () => {
    file.write = origWrite;
    enteredLearnFail();
    await new Promise<void>((_, rej) => { rejectLearnFail = rej; });
  };
  const learning = rc.learnHub("transient@hub.ws_a", "ws_a", t1Desc, "transient-cid");
  await learnFailEntered;
  assert.equal(rc.surface("transient@hub.ws_a")?.station, HUB_PEER);
  rejectLearnFail(new Error("learnHub disk failure"));
  await assert.rejects(learning, /learnHub disk failure/);
  assert.equal(rc.surface("transient@hub.ws_a"), undefined, "learnHub rollback must evict cached surface");
});

test("writing() and written() track and flush queued #hubWrites", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-writes-flush-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rc = new RemoteConnects(dir, () => "st-here", async () => ({ result: null }), () => null);
  await rc.ready();

  // Immediately after enqueueing a Hub write (before microtasks enter file.write), writing() must be true.
  const file = (rc as unknown as { file: { write: (s: string) => Promise<void> } }).file;
  const origWrite = file.write.bind(file);
  let entered1!: () => void;
  let release1!: () => void;
  let entered2!: () => void;
  let release2!: () => void;
  const write1Entered = new Promise<void>((res) => { entered1 = res; });
  const write2Entered = new Promise<void>((res) => { entered2 = res; });
  let callCount = 0;
  file.write = async (s: string) => {
    callCount += 1;
    if (callCount === 1) {
      entered1();
      await new Promise<void>((res) => { release1 = res; });
      return origWrite(s);
    }
    if (callCount === 2) {
      entered2();
      await new Promise<void>((res) => { release2 = res; });
      return origWrite(s);
    }
    return origWrite(s);
  };

  const p1 = rc.learnHub("flush@hub.ws_a", "ws_a", desc("ws_a"), "flush-cid");
  assert.equal(rc.writing(), true, "writing() must be true synchronously after learnHub() enqueues work");
  await write1Entered;

  // Queue a second Hub write (forgetHub) behind the in-flight learnHub write.
  const p2 = rc.forgetHub("flush@hub.ws_a");
  let writtenResolved = false;
  const flushed = rc.written().then(() => { writtenResolved = true; });

  // Finish the first write; written() must still wait for the queued forgetHub write.
  release1();
  await p1;
  await write2Entered;
  assert.equal(writtenResolved, false, "written() must not resolve before queued forgetHub completes");
  assert.equal(rc.writing(), true, "writing() must remain true while queued forgetHub is in flight");

  release2();
  await p2;
  await flushed;
  assert.equal(writtenResolved, true);
  assert.equal(rc.writing(), false, "writing() must clear once all Hub writes settle");
  const saved = JSON.parse(readFileSync(join(dir, "remote-connects.json"), "utf8")) as Record<string, unknown>;
  assert.equal(saved["flush@hub.ws_a"], undefined, "persisted file must reflect the flushed forgetHub");
});
