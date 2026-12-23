// Verifies double-`@` residue pruning, promotion, single-`@` preservation for Hub adoption,
// directory replay on refresh, session repointing, keepHub vs abort revert, and empty Hub connectId refusal.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
