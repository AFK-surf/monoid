// Chats shared with other workspaces (src/xshare/index.ts): two workspaces' stations, each told only
// its own workspace's roster, and the station transport as a direct call that checks what peer.ts checks (a station of
// another workspace is asked only when this one shares chats with it or from it).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Refused } from "../src/jobs/remote.ts";
import { ChatShares } from "../src/xshare/index.ts";
import { Cloud } from "../src/cloud/state.ts";
import { liveShare, toChatShare, XSHARE_IDLE_MS } from "../src/store/rows.ts";

const X = "x".repeat(64);
const X2 = "2".repeat(64);
const P = "p".repeat(64);
const Q = "q".repeat(64);
const R = "r".repeat(64);
const S = "s".repeat(64);
const W1 = "01W1";
const W2 = "01W2";

/// What the control plane says of one workspace: its stations.
class Roster {
  listeners = new Set<() => void>();
  workspace: string;
  name: string;
  stations: { id: string; name: string }[];
  constructor(workspace: string, name: string, stations: { id: string; name: string }[]) {
    this.workspace = workspace;
    this.name = name;
    this.stations = stations;
  }
  cloudFor(station: string) {
    const roster = this;
    // On Cloud's own methods (memberships, home…), its state this roster.
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station, workspace: roster.workspace, workspace_name: roster.name, peers: roster.stations, revocations: [] } as any;
      },
      listen(f: () => void) {
        roster.listeners.add(f);
        return () => roster.listeners.delete(f);
      },
    })) as any;
  }
  tell() {
    for (const f of this.listeners) f();
  }
}

/// The store's chat_shares, as the module uses it.
class Shares {
  rows = new Map<string, any>();
  chatShare(k: string) {
    return this.rows.get(k) ?? null;
  }
  chatShares() {
    return new Map(this.rows);
  }
  setChatShare(k: string, to: any[], write: boolean, by: string) {
    if (to.length === 0) this.rows.delete(k);
    else this.rows.set(k, { to, write, by, at: 1 });
  }
  // Shares lapse in the real store (xshare-hub.test.ts): here none does.
  chatShareLapsed() {
    return false;
  }
  lapsedShareWorkspaces() {
    return new Set<string>();
  }
  usedChatShare() {}
  lapseChatShares() {
    return null;
  }
  subscribe() {
    return () => {};
  }
  getThread() {
    return null;
  }
}

type Station = { id: string; roster: Roster; xshare: ChatShares; inbox: any[] };
const all = new Map<string, Station>();
const down = new Set<string>();

function station(id: string, roster: Roster): Station {
  const inbox: any[] = [];
  const store = new Shares();
  const me: Station = { id, roster, inbox, xshare: null as any };
  me.xshare = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-")),
    store: store as any,
    cloud: roster.cloudFor(id),
    ask: async (to, request) => {
      const other = all.get(to);
      if (!other || down.has(to)) throw new Error("peer unavailable");
      const workspace = typeof request?.workspace === "string" ? request.workspace : roster.workspace;
      // peer.ts: this workspace's stations, or another's this station shares chats with.
      if (workspace === roster.workspace) {
        if (!roster.stations.some((s) => s.id === to) || other.roster !== roster) throw new Error("peer is not another station in this workspace");
        return other.xshare.inside(id, request);
      }
      if (!me.xshare.reaches(to, workspace)) throw new Error("that station is of another workspace that shares no chat with this one");
      if (other.roster.workspace !== workspace) throw new Error("station is outside this workspace");
      try {
        return await other.xshare.outside(id, request);
      } catch (e) {
        throw new Refused((e as Error).message);
      }
    },
    link: (chat) => `https://app.still.fail/o/${roster.workspace}/${id}/${chat}`,
    title: (chat) => `title of ${chat}`,
    touches: (request) => [request?.args?.chat ?? request?.chat ?? request?.to].filter((c) => typeof c === "string"),
    inbox: async (peer, request) => (inbox.push({ peer, request }), { ok: true }),
  });
  all.set(id, me);
  return me;
}

const settle = async (...stations: Station[]) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all(stations.map((s) => s.xshare.reconcile()));
  }
};

/// Asks `to` as `from` would over the transport (as another workspace's station).
const outside = (from: Station, to: Station, request: any) => to.xshare.outside(from.id, request);

test("a chat shared with another workspace reaches its stations once a member said to take it, and is read-only unless written to", async () => {
  all.clear();
  down.clear();
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }, { id: X2, name: "mini" }]);
  const w2 = new Roster(W2, "Home", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const x = station(X, w1);
  station(X2, w1);
  const p = station(P, w2);
  const q = station(Q, w2);

  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], false, "a@x");
  await settle(x, p, q);
  // Nobody in W2 said to take chats from X yet: refused.
  assert.deepEqual(p.xshare.borrowed(), []);
  await p.xshare.trust(W1, "Team", X, "studio");
  await settle(p);
  assert.deepEqual(p.xshare.borrowed().map((b) => [b.chat, b.workspaceName, b.write, b.link]), [["c1", "Team", false, `https://app.still.fail/o/${W1}/${X}/c1`]]);
  // Q hears X when X tells it again, and takes P's word that W2 takes chats from it.
  await settle(x, q);
  assert.deepEqual(q.xshare.borrowed().map((b) => b.chat), ["c1"]);

  // Reading the shared chat is let through; another chat, writing, a task, a station of no workspace it is shared with: not.
  await outside(p, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } });
  assert.equal(x.inbox.length, 1);
  await assert.rejects(outside(p, x, { method: "session.read", tool: "chat_read", args: { chat: "c2" } }), /not shared with your workspace/);
  await assert.rejects(outside(p, x, { method: "session.message", to: "c1", text: "hi" }), /read only/);
  await assert.rejects(outside(p, x, { method: "task.prepare" }), /not open to other workspaces/);
  await assert.rejects(outside(p, x, { method: "session.create" }), /not open to other workspaces/);
  await assert.rejects(outside(p, x, { method: "session.archive", chat: "c1" }), /not open to other workspaces/);
  const s = station(S, new Roster("01W3", "Else", [{ id: S, name: "stranger" }]));
  await assert.rejects(outside(s, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } }), /shares no chat with your workspace/);
  // A station nobody vouched for cannot list chats at P.
  await assert.rejects(outside(s, p, { method: "xshare.changed", chat: "evil", from: "01W3", link: `https://app.still.fail/o/01W3/${S}/evil`, version: 1 }), /no member/);
  assert.deepEqual(p.xshare.borrowed().map((b) => b.chat), ["c1"]);

  // Written to once allowed.
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], true, "a@x");
  await settle(x, p, q);
  await outside(p, x, { method: "session.message", to: "c1", text: "hi" });
  assert.equal(x.inbox.length, 2);
  assert.equal(p.xshare.borrowed()[0]!.write, true);

  // No longer shared: each station hears it, and is refused.
  await x.xshare.share("c1", [], false, "a@x");
  await settle(x, p, q);
  assert.deepEqual(p.xshare.borrowed(), []);
  assert.deepEqual(q.xshare.borrowed(), []);
  await assert.rejects(outside(p, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } }));
});

test("the stations of the workspace a chat is shared with are kept current by them, not by the control plane", async () => {
  all.clear();
  down.clear();
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Home", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const x = station(X, w1);
  const p = station(P, w2);
  const q = station(Q, w2);
  await p.xshare.trust(W1, "Team", X, "studio");
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], false, "a@x");
  await settle(x, p, q);
  assert.equal(q.xshare.borrowed().length, 1);

  // R joins W2, Q leaves it: W2's stations tell X, which tells R and refuses Q.
  w2.stations = [{ id: P, name: "laptop" }, { id: R, name: "new" }];
  const r = station(R, w2);
  w2.tell();
  await settle(p, r, x);
  await settle(x, r);
  assert.deepEqual(r.xshare.borrowed().map((b) => b.chat), ["c1"]);
  await assert.rejects(outside(q, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } }), /shares no chat/);
  await outside(r, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } });

  // Away when it was shared: told once it is back.
  down.add(R);
  await x.xshare.share("c2", [{ workspace: W2, name: "Home", stations: w2.stations }], false, "a@x");
  await settle(x, p);
  assert.deepEqual(r.xshare.borrowed().map((b) => b.chat), ["c1"]);
  down.delete(R);
  await settle(x, r);
  assert.deepEqual(r.xshare.borrowed().map((b) => b.chat).sort(), ["c1", "c2"]);
});

test("a session that wrote to another workspace may be answered by it, no other", async () => {
  all.clear();
  down.clear();
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Home", [{ id: P, name: "laptop" }]);
  const x = station(X, w1);
  const p = station(P, w2);
  await p.xshare.trust(W1, "Team", X, "studio");
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], true, "a@x");
  await settle(x, p);
  // P's session s1 writes to c1: addressed to W1, and X may answer s1 from now on.
  const sent = await p.xshare.send(X, { method: "session.message", session: "s1", to: "c1" }, async (r) => r);
  assert.deepEqual(sent, { method: "session.message", session: "s1", to: "c1", workspace: W1 });
  // One not taken lets it answer no other.
  await assert.rejects(p.xshare.send(X, { method: "session.message", session: "s2", to: "c1" }, async () => Promise.reject(new Error("refused"))), /refused/);
  assert.equal(x.xshare.address(P, { method: "session.message", session: "c1", to: "s1" }).workspace, W2);
  await outside(x, p, { method: "session.message", session: "c1", to: "s1", text: "answer" });
  assert.equal(p.inbox.length, 1);
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s2", text: "unasked" }), /shares no chat/);
  // A station of this workspace is asked as before: nothing added.
  assert.deepEqual(p.xshare.address(P, { method: "session.read" }), { method: "session.read" });
  // One asking for a workspace of its own it says (`as`) reaches what is shared with that one.
  await outside(p, x, { method: "session.read", args: { chat: "c1" }, as: W2 });
  await assert.rejects(outside(p, x, { method: "session.read", args: { chat: "c1" }, as: "01W9" }), /shares no chat/);
});

test("the pages share a chat (its starter or a manager) and say which station to take chats from; its view says with whom", async () => {
  const { Admin } = await import("../src/api/admin.ts");
  const { Store } = await import("../src/store/store.ts");
  const { openStore } = await import("./reference/store.ts");
  const { thread: threadView } = await import("./reference/sessions.ts");
  const dir = mkdtempSync(join(tmpdir(), "xshare-routes-"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
  const chat = store.openThreadOf("ember", "CHAT", "1.1", null, "a@x", "s1");
  const roster = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const xshare = new ChatShares({
    data: dir, store, cloud: roster.cloudFor(X),
    ask: async () => {
      throw new Error("peer unavailable");
    },
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`, title: (c) => c, touches: () => [], inbox: async () => ({}),
  });
  const admin = new Admin({ names: new Map(), read: async () => "{}" } as any, { store, agents: { xshare } as any });
  const ask = async (email: string, role: string, method: string, path: string, body: unknown) => {
    const viewer = { sub: email, email, name: email, role, workspace: W1, device: "d" };
    const a = await admin.handle({ method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer, lang: "en" } as any);
    return [a.status, JSON.parse(String(a.body))] as const;
  };
  const to = [{ workspace: W2, name: "Home", stations: [{ id: P, name: "laptop" }] }];
  assert.equal((await ask("b@x", "member", "PUT", "/sessions/s1/xshare", { to, write: false }))[0], 403);
  assert.equal((await ask("a@x", "member", "PUT", "/sessions/nope/xshare", { to, write: false }))[0], 404);
  assert.equal((await ask("a@x", "member", "PUT", "/sessions/s1/xshare", { to: [{ workspace: W1, name: "self", stations: [{ id: P, name: "x" }] }], write: false }))[0], 400);
  const [status, body] = await ask("a@x", "member", "PUT", "/sessions/s1/xshare", { to, write: true });
  assert.equal(status, 200);
  assert.deepEqual([body.xshare.to, body.xshare.write, body.xshare.by], [[{ workspace: W2, name: "Home" }], true, "a@x"]);
  const reader = openStore(dir);
  const view = threadView(reader, { sub: "a", email: "a@x", name: "A", role: "member", workspace: W1, device: "d" }, String(chat.id), "en");
  assert.deepEqual([view.xshare.to, view.xshare.write], [[{ workspace: W2, name: "Home" }], true]);
  // The chats' rows say it too, by the workspaces' ids.
  const { chats } = await import("./reference/views.ts");
  const viewer = { sub: "a", email: "a@x", name: "A", role: "member", workspace: W1, device: "d" };
  assert.deepEqual(chats(reader, viewer, false).find((r: any) => r.id === "s1")?.xshare, { to: [W2], write: true });
  // A manager may stop it.
  assert.deepEqual(await ask("c@x", "admin", "PUT", "/sessions/s1/xshare", { to: [], write: false }), [200, { xshare: null }]);
  assert.equal(threadView(reader, { sub: "a", email: "a@x", name: "A", role: "member", workspace: W1, device: "d" }, String(chat.id), "en").xshare, null);
  assert.equal(chats(reader, viewer, false).find((r: any) => r.id === "s1")?.xshare, undefined);
  // Any member says this workspace takes chats from a station of another.
  assert.deepEqual(await ask("b@x", "member", "PUT", "/xshare/hosts", { workspace: W2, name: "Home", station: P, stationName: "laptop" }), [200, { ok: true }]);
  assert.equal((await ask("b@x", "member", "PUT", "/xshare/hosts", { workspace: W1, name: "self", station: P }))[0], 400);
  assert.equal(xshare.workspaceOf(P), W2);
  await xshare.close();
  store.close();
});

test("a share kept from before its uses were noted counts from when it was last changed", () => {
  const row = { shared: JSON.stringify([{ workspace: W2, name: "Two" }]), write: 0, by: "a@example.com", at: 1000 };
  assert.equal(liveShare(toChatShare(row), 1000 + XSHARE_IDLE_MS - 1)?.to.length, 1);
  assert.equal(liveShare(toChatShare(row), 1000 + XSHARE_IDLE_MS), null);
  const used = { ...row, shared: JSON.stringify([{ workspace: W2, name: "Two", used: 5000 }]) };
  assert.equal(liveShare(toChatShare(used), 1000 + XSHARE_IDLE_MS)?.to[0]?.used, 5000);
});

test("a multi-workspace host station shares chats from multiple source workspaces to the same target workspace", async () => {
  const W3 = "01W3";
  const W9 = "01W9";
  type MultiStation = { id: string; workspaces: Map<string, Roster>; chatWs: Map<string, string>; xshare: ChatShares; dir: string };
  const net = new Map<string, MultiStation>();
  const makeCloud = (id: string, rosters: Roster[]) => {
    const [home, ...joined] = rosters;
    const listeners = new Set<() => void>();
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return {
          station: id,
          workspace: home!.workspace,
          workspace_name: home!.name,
          peers: home!.stations,
          revocations: [],
          joined: joined.map((r) => ({ workspace: r.workspace, workspace_name: r.name, peers: r.stations, revocations: [] })),
        } as any;
      },
      listen(f: () => void) {
        listeners.add(f);
        return () => listeners.delete(f);
      },
    })) as any;
  };
  const makeStation = (id: string, rosters: Roster[], preState?: Record<string, unknown>): MultiStation => {
    const dir = mkdtempSync(join(tmpdir(), "xshare-mws-"));
    if (preState) {
      mkdirSync(join(dir, "xshare"), { recursive: true });
      writeFileSync(join(dir, "xshare", "state.json"), JSON.stringify(preState));
    }
    const store = new Shares();
    const chatWs = new Map<string, string>();
    const workspaces = new Map(rosters.map((r) => [r.workspace, r]));
    const me: MultiStation = { id, workspaces, chatWs, xshare: null as any, dir };
    me.xshare = new ChatShares({
      data: dir,
      store: store as any,
      cloud: makeCloud(id, rosters),
      chatWs: (chat) => chatWs.get(chat) ?? rosters[0]!.workspace,
      ask: async (to, request) => {
        if (to === id) throw new Error("peer is not another station in this workspace");
        const other = net.get(to);
        if (!other) throw new Error("peer unavailable");
        const ws = typeof request?.workspace === "string" ? request.workspace : rosters[0]!.workspace;
        const own = workspaces.get(ws);
        if (own) {
          if (!own.stations.some((s) => s.id === to) || !other.workspaces.has(ws)) throw new Error("peer is not another station in this workspace");
          return other.xshare.inside(id, request, ws);
        }
        if (!me.xshare.reaches(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
        if (!other.workspaces.has(ws)) throw new Error("station is outside this workspace");
        try {
          return await other.xshare.outside(id, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      },
      link: (chat) => `https://app.still.fail/o/${chatWs.get(chat) ?? rosters[0]!.workspace}/${id}/${chat}`,
      title: (chat) => `title of ${chat}`,
      touches: (request) => [request?.args?.chat ?? request?.chat ?? request?.to].filter((c) => typeof c === "string"),
      inbox: async () => ({ ok: true }),
    });
    net.set(id, me);
    return me;
  };
  const sync = async (...xs: MultiStation[]) => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setImmediate(r));
      await Promise.all(xs.map((s) => s.xshare.reconcile()));
    }
  };

  // X belongs to W1, W3, AND W2 (same station also in the target workspace); P and Q belong to W2.
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const w3 = new Roster(W3, "Beta", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Target", [{ id: X, name: "studio" }, { id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const x = makeStation(X, [w1, w3, w2]);
  // Q starts with a legacy `<as>/<station>` host entry trusting X for W1 (pre-upgrade disk state).
  const p = makeStation(P, [w2]);
  const q = makeStation(Q, [w2], {
    hosts: { [`${W2}/${X}`]: { workspace: W1, name: "Alpha", stationName: "studio", as: W2 } },
  });

  x.chatWs.set("c1", W1);
  x.chatWs.set("c3", W3);

  // 1. Share W1 chat c1 with W2; P trusts (X, W1). Both P and Q receive c1.
  await x.xshare.share("c1", [{ workspace: W2, name: "Target", stations: w2.stations }], false, "a@x");
  await p.xshare.trust(W1, "Alpha", X, "studio", W2);
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]), [["c1", W1]]);
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]), [["c1", W1]]);

  // 2. Share W3 chat c3 from the SAME host station X with W2; client only tells X (the first reachable station of W2)
  //    via PUT /xshare/hosts. P and Q ask peers via xshare.trusts(from=W3) and accept c3 without clobbering c1.
  await x.xshare.share("c3", [{ workspace: W2, name: "Target", stations: w2.stations }], true, "b@x");
  await x.xshare.trust(W3, "Beta", X, "studio", W2);
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);
  assert.deepEqual(x.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);

  // 3. Re-trusting (X, W1) on P triggers xshare.list for W1 only and does not wipe W3's borrowed chat c3.
  await p.xshare.trust(W1, "Alpha", X, "studio", W2);
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);

  // 4. An untrusted third workspace W9 from X is still rejected with the workspace-mismatch error.
  await assert.rejects(
    q.xshare.outside(X, { method: "xshare.changed", chat: "c9", from: W9, link: `https://app.still.fail/o/${W9}/${X}/c9`, version: 1 }, W2),
    /your station is not of the workspace it was said to be/,
  );

  // 5. Unsharing c1 removes only c1 while keeping c3.
  await x.xshare.share("c1", [], false, "a@x");
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => b.chat), ["c3"]);
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => b.chat), ["c3"]);

  // 6. An outsider station (not in W1/W3) addresses each request to the matching workspace on multi-workspace host X.
  const w4 = new Roster("01W4", "Outsider", [{ id: R, name: "remote" }]);
  const r = makeStation(R, [w4]);
  await r.xshare.trust(W1, "Alpha", X, "studio", "01W4");
  await r.xshare.trust(W3, "Beta", X, "studio", "01W4");
  await x.xshare.share("c1", [{ workspace: "01W4", name: "Outsider", stations: w4.stations }], true, "a@x");
  await x.xshare.share("c3", [{ workspace: "01W4", name: "Outsider", stations: w4.stations }], true, "b@x");
  await sync(x, r);
  assert.deepEqual(r.xshare.borrowed("01W4").map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);
  assert.equal(r.xshare.address(X, { method: "session.read", args: { chat: `https://app.still.fail/o/${W1}/${X}/c1` } }).workspace, W1);
  assert.equal(r.xshare.address(X, { method: "session.read", args: { chat: `https://app.still.fail/o/${W3}/${X}/c3` } }).workspace, W3);
  assert.equal(r.xshare.address(X, { method: "session.message", session: "s1", to: "c1" }).workspace, W1);
  assert.equal(r.xshare.address(X, { method: "session.message", session: "s1", to: "c3" }).workspace, W3);
  assert.notEqual(r.xshare.address(X, { method: "session.read", args: { chat: `https://app.still.fail/o/${W9}/${X}/evil` } }).workspace, W9);

  // 7. Sharing one chat with two workspaces that share a station delivers and revokes per target workspace.
  const w5 = new Roster("01W5", "SharedA", [{ id: S, name: "dual" }]);
  const w6 = new Roster("01W6", "SharedB", [{ id: S, name: "dual" }]);
  const s = makeStation(S, [w5, w6]);
  await s.xshare.trust(W1, "Alpha", X, "studio", "01W5");
  await s.xshare.trust(W1, "Alpha", X, "studio", "01W6");
  await x.xshare.share("c1", [
    { workspace: "01W5", name: "SharedA", stations: w5.stations },
    { workspace: "01W6", name: "SharedB", stations: w6.stations },
  ], false, "a@x");
  await sync(x, s);
  assert.deepEqual(s.xshare.borrowed("01W5").map((b) => b.chat), ["c1"]);
  assert.deepEqual(s.xshare.borrowed("01W6").map((b) => b.chat), ["c1"]);
  await x.xshare.share("c1", [{ workspace: "01W6", name: "SharedB", stations: w6.stations }], false, "a@x");
  await sync(x, s);
  assert.deepEqual(s.xshare.borrowed("01W5"), []);
  assert.deepEqual(s.xshare.borrowed("01W6").map((b) => b.chat), ["c1"]);

  await Promise.all([x, p, q, r, s].map((st) => st.xshare.close()));
});

test("real xshare.changed delivery and real cross-workspace read on multi-workspace host", async () => {
  const W3 = "01W3";
  const W4 = "01W4";
  const W9 = "01W9";
  type MultiStation = {
    id: string;
    workspaces: Map<string, Roster>;
    chatWs: Map<string, string>;
    xshare: ChatShares;
    ask: (to: string, request: any) => Promise<any>;
    inbox: { peer: string; request: any }[];
  };
  const net = new Map<string, MultiStation>();
  const makeCloud = (id: string, rosters: Roster[]) => {
    const [home, ...joined] = rosters;
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return {
          station: id,
          workspace: home!.workspace,
          workspace_name: home!.name,
          peers: home!.stations,
          revocations: [],
          joined: joined.map((r) => ({ workspace: r.workspace, workspace_name: r.name, peers: r.stations, revocations: [] })),
        } as any;
      },
      listen: () => () => {},
    })) as any;
  };
  const makeStation = (id: string, rosters: Roster[]): MultiStation => {
    const dir = mkdtempSync(join(tmpdir(), "xshare-real-"));
    const store = new Shares();
    const chatWs = new Map<string, string>();
    const workspaces = new Map(rosters.map((r) => [r.workspace, r]));
    const inbox: { peer: string; request: any }[] = [];
    const me: MultiStation = { id, workspaces, chatWs, xshare: null as any, ask: null as any, inbox };
    me.ask = async (to, request) => {
      if (to === id) throw new Error("peer is not another station in this workspace");
      const other = net.get(to);
      if (!other) throw new Error("peer unavailable");
      const ws = typeof request?.workspace === "string" ? request.workspace : rosters[0]!.workspace;
      const own = workspaces.get(ws);
      if (own) {
        if (!own.stations.some((s) => s.id === to) || !other.workspaces.has(ws)) throw new Error("peer is not another station in this workspace");
        return other.xshare.inside(id, request, ws);
      }
      if (!me.xshare.reaches(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
      if (!other.workspaces.has(ws)) throw new Error("station is outside this workspace");
      try {
        return await other.xshare.outside(id, request, ws);
      } catch (e) {
        throw new Refused((e as Error).message);
      }
    };
    me.xshare = new ChatShares({
      data: dir,
      store: store as any,
      cloud: makeCloud(id, rosters),
      chatWs: (chat) => chatWs.get(chat) ?? rosters[0]!.workspace,
      ask: me.ask,
      link: (chat) => `https://app.still.fail/o/${chatWs.get(chat) ?? rosters[0]!.workspace}/${id}/${chat}`,
      title: (chat) => `title of ${chat}`,
      touches: (request) => {
        const raw = request?.args?.chat ?? request?.chat ?? request?.to;
        if (typeof raw !== "string") return [];
        const m = /\/o\/[^/]+\/[^/]+\/([^/?#\s]+)/.exec(raw);
        return [m ? m[1]! : raw];
      },
      inbox: async (peer, request) => {
        inbox.push({ peer, request });
        const raw = request?.args?.chat ?? request?.chat ?? "";
        const m = /\/o\/([^/]+)\/[^/]+\/([^/?#\s]+)/.exec(String(raw));
        return { ok: true, workspace: m?.[1] ?? "", chat: m?.[2] ?? raw, body: `content:${m?.[1]}:${m?.[2]}` };
      },
    });
    net.set(id, me);
    return me;
  };

  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const w3 = new Roster(W3, "Beta", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Target", [{ id: X, name: "studio" }, { id: Q, name: "desk" }]);
  const w4 = new Roster(W4, "Reader", [{ id: R, name: "remote" }]);
  const x = makeStation(X, [w1, w3, w2]);
  const q = makeStation(Q, [w2]);
  const r = makeStation(R, [w4]);
  x.chatWs.set("c1", W1);
  x.chatWs.set("c3", W3);
  x.chatWs.set("c_priv", W3);

  // 1. Real xshare.changed push delivery: Q never calls trust() or reconcile(); X trusts W3 in W2, shares c3,
  //    and X's own xshare.changed notification delivers to Q (which verifies via xshare.trusts on X).
  await x.xshare.trust(W3, "Beta", X, "studio", W2);
  await x.xshare.share("c3", [{ workspace: W2, name: "Target", stations: w2.stations }], false, "b@x");
  await x.xshare.reconcile();
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]), [["c3", W3]]);

  // 2. Real xshare.changed delivery to outsider R, followed by real cross-workspace session.read calls through send().
  await r.xshare.trust(W1, "Alpha", X, "studio", W4);
  await r.xshare.trust(W3, "Beta", X, "studio", W4);
  await x.xshare.share("c1", [{ workspace: W4, name: "Reader", stations: w4.stations }], false, "a@x");
  await x.xshare.share("c3", [
    { workspace: W2, name: "Target", stations: w2.stations },
    { workspace: W4, name: "Reader", stations: w4.stations },
  ], false, "b@x");
  await x.xshare.reconcile();
  assert.deepEqual(r.xshare.borrowed(W4).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);

  const link1 = `https://app.still.fail/o/${W1}/${X}/c1`;
  const link3 = `https://app.still.fail/o/${W3}/${X}/c3`;
  const linkPriv = `https://app.still.fail/o/${W3}/${X}/c_priv`;
  const linkBad = `https://app.still.fail/o/${W9}/${X}/evil`;

  const res1 = await r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: link1 } }, (req) => r.ask(X, req));
  assert.equal(res1.body, `content:${W1}:c1`);
  const res3 = await r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: link3 } }, (req) => r.ask(X, req));
  assert.equal(res3.body, `content:${W3}:c3`);
  assert.equal(x.inbox.length, 2);
  assert.equal(x.inbox[0]!.request.workspace, W1);
  assert.equal(x.inbox[1]!.request.workspace, W3);

  await assert.rejects(
    r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: linkPriv } }, (req) => r.ask(X, req)),
    /not shared with your workspace/,
  );
  await assert.rejects(
    r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: linkBad } }, (req) => r.ask(X, req)),
    /not shared with your workspace|shares no chat/,
  );

  await Promise.all([x, q, r].map((st) => st.xshare.close()));
});

test("borrowed writes and revocations are bound to source workspace, legacy revocation applies only when unambiguous", async () => {
  const W3 = "01W3";
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-p12-"));
  let listReplies: Record<string, any> = {
    [W1]: { from: W1, fromName: "Alpha", chats: [] },
    [W3]: { from: W3, fromName: "Beta", chats: [] },
  };
  const p = new ChatShares({
    data: dir,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    ask: async (_to, req) => {
      if (req.method === "xshare.list") return listReplies[req.workspace] ?? { from: req.workspace, fromName: req.workspace, chats: [] };
      if (req.method === "xshare.roster") return { ok: true };
      throw new Error("unexpected ask");
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  await p.trust(W1, "Alpha", X, "studio", W2);
  await p.trust(W3, "Beta", X, "studio", W2);
  await p.reconcile();

  // 1. Both W1 and W3 share a chat with the SAME chat id `same-chat`: neither overwrites the other.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", from: W3, fromName: "Beta", title: "W3 Chat", link: `https://app.still.fail/o/${W3}/${X}/same-chat`, write: true, version: 2 }, W2);
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", from: W1, fromName: "Alpha", title: "W1 Chat", link: `https://app.still.fail/o/${W1}/${X}/same-chat`, write: false, version: 1 }, W2);
  assert.deepEqual(
    p.borrowed(W2).map((b) => [b.workspace, b.chat, b.title]).sort(),
    [[W1, "same-chat", "W1 Chat"], [W3, "same-chat", "W3 Chat"]],
  );

  // 2. Re-listing W1 with `same-chat` does NOT overwrite W3's `same-chat`.
  listReplies[W1] = {
    from: W1,
    fromName: "Alpha",
    chats: [
      { chat: "same-chat", title: "W1 Listed", link: `https://app.still.fail/o/${W1}/${X}/same-chat`, write: false, version: 3 },
      // Spoofed query/fragment links must be rejected by path parsing too.
      { chat: "spoof-q", title: "Bad", link: `https://app.still.fail/o/01W9/${S}/spoof?next=/o/${W1}/${X}/spoof-q`, write: false, version: 1 },
      { chat: "spoof-f", title: "Bad", link: `https://app.still.fail/o/01W9/${S}/spoof#/o/${W1}/${X}/spoof-f`, write: false, version: 1 },
    ],
  };
  await p.trust(W1, "Alpha", X, "studio", W2);
  await p.reconcile();
  assert.deepEqual(
    p.borrowed(W2).map((b) => [b.workspace, b.chat, b.title]).sort(),
    [[W1, "same-chat", "W1 Listed"], [W3, "same-chat", "W3 Chat"]],
  );

  // 3. Ambiguous legacy revocation (no `from`) when BOTH W1 and W3 have `same-chat` removes NEITHER.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true }, W2);
  assert.deepEqual(
    p.borrowed(W2).map((b) => [b.workspace, b.chat]).sort(),
    [[W1, "same-chat"], [W3, "same-chat"]],
  );

  // 4. Explicit revocation for W1 removes ONLY W1's row, preserving W3's row.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true, from: W1 }, W2);
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "same-chat"]]);

  // 5. Conflicting explicit revocation (from: W1) when ONLY W3's row exists does NOT remove W3's row.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true, from: W1 }, W2);
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "same-chat"]]);

  // 6. Legacy revocation without `from` when ONLY W3's row exists (unambiguous) removes it.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true }, W2);
  assert.deepEqual(p.borrowed(W2), []);

  await p.close();
});

test("legacy hosted.told[station] upgrade delivers removal to W2 even after delivering to W4", async () => {
  const W4 = "01W4";
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-legacy-told-"));
  mkdirSync(join(dir, "xshare"), { recursive: true });
  writeFileSync(
    join(dir, "xshare", "state.json"),
    JSON.stringify({
      guests: {
        [W2]: { name: "Two", stations: { [S]: "dual" } },
        [W4]: { name: "Four", stations: { [S]: "dual" } },
      },
      hosted: {
        c1: { version: 1, hash: "old-hash", told: { [S]: 1 } },
      },
    }),
  );
  const store = new Shares();
  store.setChatShare("c1", [{ workspace: W4, name: "Four" }], false, "a@x");
  const sent: { to: string; workspace: string; gone: boolean; from?: string }[] = [];
  let failW2 = true;
  const x = new ChatShares({
    data: dir,
    store: store as any,
    cloud: w1.cloudFor(X),
    ask: async (to, req) => {
      if (req.workspace === W2 && failW2) throw new Error("peer unavailable");
      sent.push({ to, workspace: req.workspace, gone: req.gone === true, from: req.from });
      return { heard: true };
    },
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  // First reconcile delivers to W4 while W2 is unreachable; W2's removal must stay pending.
  await x.reconcile();
  assert.deepEqual(sent, [{ to: S, workspace: W4, gone: false, from: W1 }]);

  // Once W2 is reachable, the removal is delivered to W2 with `from: W1`.
  failW2 = false;
  await x.reconcile();
  assert.deepEqual(sent, [
    { to: S, workspace: W4, gone: false, from: W1 },
    { to: S, workspace: W2, gone: true, from: W1 },
  ]);

  await x.close();
});

test("stale xshare.list arriving after a revocation is discarded and re-requested in Node", async () => {
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-stale-list-"));
  let listCalls = 0;
  let releaseFirstList!: () => void;
  let firstListStarted!: () => void;
  const firstStarted = new Promise<void>((r) => (firstListStarted = r));
  const firstGate = new Promise<void>((r) => (releaseFirstList = r));
  const p = new ChatShares({
    data: dir,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    ask: async (_to, req) => {
      if (req.method === "xshare.list") {
        listCalls += 1;
        if (listCalls === 1) {
          firstListStarted();
          await firstGate;
          return {
            from: W1,
            fromName: "Alpha",
            chats: [{ chat: "c1", title: "Stale", link: `https://app.still.fail/o/${W1}/${X}/c1`, write: false, version: 1 }],
          };
        }
        return { from: W1, fromName: "Alpha", chats: [] };
      }
      if (req.method === "xshare.roster") return { ok: true };
      throw new Error("unexpected ask");
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  // Pre-populate borrowed c1 via trust + initial changed, then trigger a list and revoke while list is in flight.
  await p.trust(W1, "Alpha", X, "studio", W2);
  await firstStarted;
  // While list #1 is in flight, c1 is added and then revoked via xshare.changed.
  await p.outside(X, { method: "xshare.changed", chat: "c1", from: W1, link: `https://app.still.fail/o/${W1}/${X}/c1`, version: 1 }, W2);
  await p.outside(X, { method: "xshare.changed", chat: "c1", gone: true, from: W1 }, W2);
  assert.deepEqual(p.borrowed(W2), []);

  // Release stale list #1 (which still has c1): it must be discarded and list #2 requested, leaving c1 absent.
  releaseFirstList();
  await p.reconcile();
  assert.equal(listCalls, 2);
  assert.deepEqual(p.borrowed(W2), []);

  await p.close();
});
