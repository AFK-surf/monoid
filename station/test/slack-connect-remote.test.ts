import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HUB_PEER, RemoteSurface, type Described, type Remote } from "../src/connects/remote.ts";
import { Store } from "../src/store/store.ts";
import {
  type SlackBot,
  pickSlackBot,
  slackApi,
  slackBotsOnce,
  slackConnectOf,
  slackConnectsSame,
  workspaceSlackBots,
} from "../src/sessions/conversations.ts";
import type { Connect } from "../src/sessions/config.ts";
import type { Hub } from "../src/sessions/hub.ts";

function desc(
  kind: "slack" | "feishu",
  workspace: string,
  botName: string,
  botUserId: string,
  runtime: string,
  team = "T_PEER",
): Described {
  return {
    kind,
    workspace,
    mode: "multi-session",
    requireMention: true,
    bind: { runtime: runtime as Connect["bind"]["runtime"] },
    botUserId,
    botName,
    identity: null,
    platform: kind,
    team,
    cards: false,
    loginCards: false,
    mention: ["<@", ">"],
    link: null,
    has: ["api"],
  };
}

function makeBot(id: string, station: string, wire: string, name: string, user: string, runtime: string, team = "T_PEER"): SlackBot {
  const base = id.includes("@") ? id.slice(0, id.lastIndexOf("@")) : id;
  return {
    id,
    ids: [[id, base]],
    past: [],
    station,
    serves: wire !== "" ? wire : station === HUB_PEER ? base : id,
    names: name === "" ? [] : [name],
    runtime,
    team,
    botUser: user,
  };
}

function pickStr(bots: SlackBot[], bot: string, own: string, runtime: string, ownHere = false): string {
  try {
    const b = pickSlackBot(bots, bot, own, runtime, ownHere);
    return `${b.id} at ${b.station}`;
  } catch (err) {
    return `refused: ${(err as Error).message}`;
  }
}

function fakeHub(opts: {
  ws?: string | null;
  home?: string | null;
  local?: Connect[];
  rawLocal?: { id: string; kind: string; workspace?: string; enabled?: boolean }[];
  remote?: [string, Remote][];
  originClaims?: Set<string>;
  session?: { key: string; connect: string; runtime: string; ws: string | null };
  threadSessions?: { session: string; connect: string }[];
  threadAt?: (surface: string, channel: string, threadTs: string) => { id: number } | null;
  threadOfMessage?: (surface: string, channel: string, ts: string) => { threadTs: string } | null;
  noRemoteHook?: boolean;
  chats?: Record<string, { botName?: () => string; api?: (method: string, params: Record<string, unknown>) => Promise<unknown> }>;
}): Hub {
  const ws = opts.ws === undefined ? "ws_a" : opts.ws;
  const home = opts.home === undefined ? "ws_a" : opts.home;
  const local = opts.local ?? [];
  const remote = opts.remote ?? [];
  const chats = opts.chats ?? {};
  const session = opts.session ?? { key: "s2", connect: "chat", runtime: "claude", ws };
  const threadSessions = opts.threadSessions ?? [];
  const chatOf = (id: string) => (chats[id] ? (chats[id] as any) : id in chats ? undefined : { botName: () => "", api: async () => ({ ok: true }) });
  return {
    workspaces: () => (home === null ? [] : [home]),
    wsOf: () => ws,
    config: () => ({
      dataDir: "/tmp",
      connects: [...local, ...remote.map(([id, r]) => ({ id, kind: r.described.kind, enabled: true, mode: "multi-session", requireMention: true, slack: { botName: r.described.botNameSaid }, bind: { runtime: r.described.bind.runtime }, workspace: r.described.workspace, remote: true as const }))],
      profiles: [],
      language: "en",
    }),
    chatOf,
    chat(id: string) {
      const c = chatOf(id);
      if (!c) throw new Error(`connect ${id} is not connected`);
      return c;
    },
    surface: () => "slack:T_PEER",
    store: {
      getSession: (k: string) => (k === session.key ? session : null),
      threadOfMessage: opts.threadOfMessage ?? (() => null),
      threadAt: opts.threadAt ?? (() => (threadSessions.length > 0 ? { id: 1 } : null)),
      threadSessions: () => threadSessions,
      slackThreadRoots: (channel: string, ts: string) => {
        if (!opts.threadOfMessage) return [];
        const roots = new Set<string>();
        for (const s of new Set(["slack:T_PEER", ...remote.map(([id]) => `slack:${id}`)])) {
          const hit = opts.threadOfMessage(s, channel, ts);
          if (hit) roots.add(hit.threadTs);
        }
        return [...roots].sort();
      },
      slackThreadOtherConnects: (channel: string, threadTs: string, excludeSession: string) => {
        const at = opts.threadAt ?? (() => (threadSessions.length > 0 ? { id: 1 } : null));
        const surfaces = new Set(["slack:T_PEER", ...remote.map(([id]) => `slack:${id}`)]);
        const out = new Set<string>();
        for (const s of surfaces) {
          if (at(s, channel, threadTs)) {
            for (const m of threadSessions) {
              if (m.session !== excludeSession) out.add(m.connect);
            }
          }
        }
        return [...out];
      },
      openThread: () => ({ id: 1 }),
      joinThread: () => false,
      insertMessage: () => [1],
    },
    actors: new Map(),
    shared: () => {},
    fetched: async () => null,
    remoteConnectRecords: opts.noRemoteHook ? null : () => remote,
    localConnectEntries: opts.rawLocal ? () => opts.rawLocal! : null,
    hasOriginClaim: opts.originClaims ? (w: string, id: string) => opts.originClaims!.has(`${w}:${id}`) : null,
  } as unknown as Hub;
}

function localConnect(id: string, botName: string, runtime: string, enabled = true, workspace = "ws_a"): Connect {
  return {
    id,
    kind: "slack",
    enabled,
    mode: "multi-session",
    requireMention: true,
    slack: { botName },
    bind: { runtime: runtime as Connect["bind"]["runtime"] },
    workspace,
  };
}

test("slackBotsOnce merges duplicates, prefers Hub over peer, and is order-independent", () => {
  const peerGem = makeBot("gem@st-b", "st-b", "", "Gem-Bot", "U2", "agy");
  const hubGem = makeBot("gem-77@hub.ws_a", HUB_PEER, "gem-77", "Gem-Bot", "U2", "agy");
  const oldGpt = makeBot("gpt@st-b", HUB_PEER, "gpt-88", "GPT-Bot", "", "");
  const hubGpt = makeBot("gpt-88@hub.ws_a", HUB_PEER, "gpt-88", "GPT-Bot", "U3", "codex");
  const cla = makeBot("cla@st-b", "st-b", "", "Claude-Bot", "U1", "claude");
  const extraGpt = makeBot("gpt-old@st-c", "st-c", "", "GPT-Bot", "U3", "codex");

  for (const recs of [
    [cla, peerGem, hubGem, oldGpt, hubGpt, extraGpt],
    [extraGpt, hubGpt, oldGpt, hubGem, peerGem, cla],
  ]) {
    const bots = slackBotsOnce(recs);
    assert.equal(bots.length, 3);
    assert.equal(pickStr(bots, "claude-bot", "", "agy"), "cla@st-b at st-b");
    assert.equal(pickStr(bots, "Gem-Bot", "", "claude"), "gem-77@hub.ws_a at hub");
    assert.equal(pickStr(bots, "GPT-Bot", "", "claude"), "gpt-88@hub.ws_a at hub");
    assert.equal(pickStr(bots, "gem@st-b", "cla", "claude"), "gem-77@hub.ws_a at hub");
    assert.equal(pickStr(bots, "GEM", "", "claude"), "gem-77@hub.ws_a at hub");
    assert.equal(pickStr(bots, "", "gem", "claude"), "gem-77@hub.ws_a at hub");
    assert.equal(pickStr(bots, "", "", "agy"), "gem-77@hub.ws_a at hub");
    assert.equal(pickStr(bots, "", "", "codex"), "gpt-88@hub.ws_a at hub");
    const amb = pickStr(bots, "", "", "grok");
    assert.ok(amb.includes("give bot= one of:") && amb.includes("cla@st-b (Claude-Bot)") && !amb.includes("gem@st-b"), amb);
    assert.ok(pickStr(bots, "Nobody", "", "claude").includes('no Slack bot "Nobody"'));
  }
});

test("empty-user told-on joins its Hub/origin route without bridging conflicting users", () => {
  for (const order of [0, 1]) {
    const told = makeBot("cl@st-a@st-b", "st-b", "", "Told-Bot", "", "claude");
    const hub = makeBot("cl@st-a", HUB_PEER, "cl-99", "Told-Bot", "U4", "claude");
    const joined = slackBotsOnce(order === 0 ? [told, hub] : [hub, told]);
    assert.equal(pickStr(joined, "Told-Bot", "", "codex"), "cl@st-a at hub");
    assert.equal(pickStr(joined, "", "cl", "codex"), "cl@st-a at hub");

    const other = makeBot("cl@st-c", "st-c", "", "Told-Bot", "U5", "claude");
    const two = slackBotsOnce(order === 0 ? [told, hub, other] : [other, hub, told]);
    const twoName = pickStr(two, "Told-Bot", "", "codex");
    assert.ok(twoName.startsWith("refused: multiple Slack bots named Told-Bot (") && twoName.includes("cl@st-a (Told-Bot)") && twoName.includes("cl@st-c (Told-Bot)"), twoName);
    const twoOwn = pickStr(two, "", "cl", "claude");
    assert.ok(twoOwn.startsWith("refused: this chat's Slack connect cl may be any of several (") && twoOwn.includes("cl@st-a (Told-Bot)") && twoOwn.includes("cl@st-c (Told-Bot)"), twoOwn);

    const three = slackBotsOnce(
      order === 0
        ? [makeBot("cl@st-a@st-b", "st-b", "", "Bot-b", "U4", "claude"), makeBot("cl@st-a", "st-a", "", "Bot-a", "", "claude"), makeBot("cl@st-a@st-c", "st-c", "", "Bot-c", "U5", "claude")]
        : [makeBot("cl@st-a@st-c", "st-c", "", "Bot-c", "U5", "claude"), makeBot("cl@st-a@st-b", "st-b", "", "Bot-b", "U4", "claude"), makeBot("cl@st-a", "st-a", "", "Bot-a", "", "claude")],
    );
    for (const id of ["cl@st-a@st-b", "cl@st-a", "cl@st-a@st-c"]) {
      assert.ok(pickStr(three, id, "", "").startsWith(`${id} at `), `order=${order} id=${id}`);
    }

    const between = slackBotsOnce(
      order === 0
        ? [makeBot("cl-99@hub.ws_a", HUB_PEER, "cl-99", "Bot-U4", "U4", "claude"), makeBot("cl@st-a@st-b", HUB_PEER, "cl-99", "Bot-old", "", "claude"), makeBot("cl@st-a", "st-a", "", "Bot-U5", "U5", "claude")]
        : [makeBot("cl@st-a", "st-a", "", "Bot-U5", "U5", "claude"), makeBot("cl@st-a@st-b", HUB_PEER, "cl-99", "Bot-old", "", "claude"), makeBot("cl-99@hub.ws_a", HUB_PEER, "cl-99", "Bot-U4", "U4", "claude")],
    );
    assert.equal(pickStr(between, "Bot-U4", "", ""), "cl-99@hub.ws_a at hub");
    assert.equal(pickStr(between, "cl@st-a@st-b", "", ""), "cl-99@hub.ws_a at hub");
    assert.equal(pickStr(between, "Bot-U5", "", ""), "cl@st-a at st-a");
  }
});

test("same-route Hub conflict keeps one route in past, exposes only current Hub record, and checks team/botUser independently", () => {
  for (const order of [0, 1]) {
    const recs =
      order === 0
        ? [makeBot("old@st-a", HUB_PEER, "new", "Bot-old", "U1", "claude"), makeBot("new@hub.ws_a", HUB_PEER, "new", "Bot-new", "U2", "claude"), makeBot("was@st-c", "st-c", "", "Bot-was", "U1", "claude")]
        : [makeBot("was@st-c", "st-c", "", "Bot-was", "U1", "claude"), makeBot("new@hub.ws_a", HUB_PEER, "new", "Bot-new", "U2", "claude"), makeBot("old@st-a", HUB_PEER, "new", "Bot-old", "U1", "claude")];
    const routes = slackBotsOnce(recs);
    assert.equal(routes.length, 2);
    assert.equal(slackConnectsSame(routes, "old@st-a", "new@hub.ws_a"), true);
    assert.equal(slackConnectsSame(routes, "old@st-a", "was@st-c"), false);
    assert.equal(pickStr(routes, "Bot-new", "", ""), "new@hub.ws_a at hub");
    assert.ok(pickStr(routes, "Bot-old", "", "").startsWith("refused: no Slack bot "));
    assert.ok(pickStr(routes, "old@st-a", "", "").includes("conflicts with a newer route"));
    assert.equal(pickStr(routes, "was@st-c", "", ""), "was@st-c at st-c");

    // Different team with empty botUser MUST still conflict; same team with empty botUser merges.
    for (const [wire, team, user, callable] of [
      ["", "T_PEER", "U1", false],
      ["ops", "T_OLD", "", false],
      ["ops", "T_PEER", "", true],
    ] as const) {
      const pair =
        order === 0
          ? [makeBot("ops@st-a", HUB_PEER, wire, "Alpha", user, "claude", team), makeBot("ops@hub.ws_a", HUB_PEER, "ops", "Beta", "U2", "claude")]
          : [makeBot("ops@hub.ws_a", HUB_PEER, "ops", "Beta", "U2", "claude"), makeBot("ops@st-a", HUB_PEER, wire, "Alpha", user, "claude", team)];
      const kept = slackBotsOnce(pair);
      assert.equal(pickStr(kept, "Beta", "", ""), "ops@hub.ws_a at hub");
      assert.equal(pickStr(kept, "Alpha", "", "") === "ops@hub.ws_a at hub", callable, `order=${order} team=${team} user=${user}`);
      assert.equal(slackConnectsSame(kept, "ops@st-a", "ops@hub.ws_a"), true);
    }

    // Two conflicting records with no current Hub record: neither callable, still one route.
    const unsure = slackBotsOnce(
      order === 0
        ? [makeBot("a0@st-a", HUB_PEER, "new", "Bot-0", "U0", "claude"), makeBot("a1@st-a", HUB_PEER, "new", "Bot-1", "U1", "claude")]
        : [makeBot("a1@st-a", HUB_PEER, "new", "Bot-1", "U1", "claude"), makeBot("a0@st-a", HUB_PEER, "new", "Bot-0", "U0", "claude")],
    );
    assert.ok(pickStr(unsure, "Bot-0", "", "").includes("bot is one of: none"));
    assert.equal(slackConnectsSame(unsure, "a0@st-a", "a1@st-a"), true);
  }
});

test("exact case-sensitive id beats case-insensitive collision", () => {
  const bots = slackBotsOnce([
    makeBot("ops@st-a", "st-c", "", "Ops-A", "U6", "claude"),
    makeBot("OPS@st-b", "st-c", "", "Ops-B", "U7", "claude"),
    makeBot("ops@st-b", "st-c", "", "Ops-C", "U8", "claude"),
  ]);
  assert.equal(pickStr(bots, "ops@st-b", "", "claude"), "ops@st-b at st-c");
  assert.equal(pickStr(bots, "OPS@st-b", "", "claude"), "OPS@st-b at st-c");
  assert.ok(pickStr(bots, "Ops@st-b", "", "claude").startsWith("refused: multiple Slack bots named Ops@st-b ("));
});

test("workspaceSlackBots enforces single-local non-impersonation, ownHere blocking, cross-workspace, Feishu, and on_here", () => {
  const remote: [string, Remote][] = [
    ["cla@st-b", { station: "st-b", described: desc("slack", "ws_a", "Claude-Bot", "U1", "claude") }],
    ["far@st-c", { station: "st-c", described: desc("slack", "ws_b", "Far-Bot", "U9", "claude") }],
    ["fs@st-b", { station: "st-b", described: desc("feishu", "ws_a", "FS-Bot", "UF", "claude") }],
    ["mov", { station: HUB_PEER, connectId: "mov-5", described: desc("slack", "ws_a", "", "", "") }],
    ["mov-5@hub.ws_a", { station: HUB_PEER, connectId: "mov-5", described: desc("slack", "ws_a", "Other-Bot", "U7", "") }],
  ];
  const local = [localConnect("here", "Here-Bot", "codex"), localConnect("mov", "Moved-Bot", "grok")];

  // Single local bot never stands in for a chat's remote own bot or explicit bot; serves internal and Feishu chats.
  const oneLocal = [localConnect("here", "Here-Bot", "codex")];
  assert.equal(slackConnectOf(fakeHub({ local: oneLocal, remote, session: { key: "s", connect: "cla", runtime: "claude", ws: "ws_a" } }), "s", null), "cla@st-b");
  assert.equal(slackConnectOf(fakeHub({ local: oneLocal, remote, session: { key: "s", connect: "here", runtime: "codex", ws: "ws_a" } }), "s", "Claude-Bot"), "cla@st-b");
  assert.equal(slackConnectOf(fakeHub({ local: oneLocal, remote, session: { key: "s", connect: "chat", runtime: "claude", ws: "ws_a" } }), "s", null), "here");
  assert.equal(slackConnectOf(fakeHub({ local: oneLocal, remote, session: { key: "s", connect: "fs@st-b", runtime: "claude", ws: "ws_a" } }), "s", null), "here");
  assert.throws(() => slackConnectOf(fakeHub({ local: oneLocal, remote, session: { key: "s", connect: "chat", runtime: "claude", ws: "ws_a" } }), "s", "Far-Bot"), /no Slack bot "Far-Bot"/);

  // Disabled local connect or origin claim blocks fallback to peer of the same short id; explicit full id still works.
  const disabledRaw = [
    { id: "here", kind: "slack", workspace: "ws_a", enabled: true },
    { id: "cla", kind: "slack", workspace: "ws_a", enabled: false },
  ];
  assert.throws(() => slackConnectOf(fakeHub({ local: oneLocal, rawLocal: disabledRaw, remote, session: { key: "s", connect: "cla", runtime: "claude", ws: "ws_a" } }), "s", null), /not enabled in this workspace/);
  assert.equal(slackConnectOf(fakeHub({ local: oneLocal, rawLocal: disabledRaw, remote, session: { key: "s", connect: "cla", runtime: "claude", ws: "ws_a" } }), "s", "cla@st-b"), "cla@st-b");
  assert.throws(
    () => slackConnectOf(fakeHub({ local: oneLocal, remote, originClaims: new Set(["ws_a:cla"]), session: { key: "s", connect: "cla", runtime: "claude", ws: "ws_a" } }), "s", null),
    /not enabled in this workspace/,
  );

  // Another workspace's local connect of the same id does not block.
  const otherWsRaw = [
    { id: "here", kind: "slack", workspace: "ws_a", enabled: true },
    { id: "cla", kind: "feishu", workspace: "ws_b", enabled: true },
  ];
  assert.equal(slackConnectOf(fakeHub({ local: oneLocal, rawLocal: otherWsRaw, remote, session: { key: "s", connect: "cla", runtime: "claude", ws: "ws_a" } }), "s", null), "cla@st-b");

  // Local connect sharing id with a Hub record is called locally, while Hub's other bot remains reachable and shares thread ownership.
  const bothHub = fakeHub({ local, remote, session: { key: "s", connect: "mov", runtime: "grok", ws: "ws_a" } });
  assert.equal(slackConnectOf(bothHub, "s", "mov"), "mov");
  assert.equal(slackConnectOf(bothHub, "s", "Moved-Bot"), "mov");
  assert.equal(slackConnectOf(bothHub, "s", "Other-Bot"), "mov-5@hub.ws_a");
  assert.equal(slackConnectsSame(workspaceSlackBots(bothHub, "ws_a"), "mov", "mov-5@hub.ws_a"), true);
  assert.equal(slackConnectsSame(workspaceSlackBots(bothHub, "ws_a"), "cla@st-b", "mov"), false);
});

test("slackApi blocks writes in another session's thread held under any alias of the same route", async () => {
  const remote: [string, Remote][] = [
    ["old@st-a", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "Old", "U1", "claude") }],
    ["new@hub.ws_a", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "New", "U2", "claude") }],
    ["cla@st-b", { station: "st-b", described: desc("slack", "ws_a", "Cla", "U3", "claude") }],
  ];
  const hubBlocked = fakeHub({
    remote,
    session: { key: "s2", connect: "chat", runtime: "claude", ws: "ws_a" },
    threadSessions: [{ session: "s1", connect: "old@st-a" }],
  });
  await assert.rejects(
    slackApi(hubBlocked, "s2", "chat.postMessage", { channel: "C7", thread_ts: "7.1", text: "hi" }, null, "new@hub.ws_a"),
    /another session's conversation/,
  );
  // Same session can write, and a different bot can write.
  const hubSameSession = fakeHub({
    remote,
    session: { key: "s1", connect: "chat", runtime: "claude", ws: "ws_a" },
    threadSessions: [{ session: "s1", connect: "old@st-a" }],
  });
  assert.equal(
    await slackApi(hubSameSession, "s1", "chat.postMessage", { channel: "C7", thread_ts: "7.1", text: "hi" }, null, "new@hub.ws_a"),
    JSON.stringify({ ok: true }),
  );
  assert.equal(
    await slackApi(hubBlocked, "s2", "chat.postMessage", { channel: "C7", thread_ts: "7.1", text: "hi" }, null, "cla@st-b"),
    JSON.stringify({ ok: true }),
  );
});

test("CMFT channel is internal unless an external connect shares that id, RemoteSurface fallback works, and legacy slack:<id> surface blocks writes", async () => {
  const remote: [string, Remote][] = [
    ["old@st-a", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "Old", "U1", "claude") }],
    ["new@hub.ws_a", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "New", "U2", "claude") }],
  ];
  const oneLocal = [localConnect("here", "Here-Bot", "codex")];
  // CMFT internal "channel" with no external connect of that id falls back to this station's sole Slack bot.
  assert.equal(slackConnectOf(fakeHub({ local: oneLocal, remote, session: { key: "s", connect: "channel", runtime: "claude", ws: "ws_a" } }), "s", null), "here");
  // External disabled Slack connect literally named "channel" is refused instead of switching bots.
  const extChannel = [
    { id: "here", kind: "slack", workspace: "ws_a", enabled: true },
    { id: "channel", kind: "slack", workspace: "ws_a", enabled: false },
  ];
  assert.throws(
    () => slackConnectOf(fakeHub({ local: oneLocal, rawLocal: extChannel, remote, session: { key: "s", connect: "channel", runtime: "claude", ws: "ws_a" } }), "s", null),
    /not enabled in this workspace/,
  );
  // Standalone Hub without remoteConnectRecords wired falls back to RemoteSurface entries in config().connects.
  const peerDesc = desc("slack", "ws_a", "Peer-Bot", "U9", "claude");
  const rs = new RemoteSurface("cl@st-b", { id: "cl", origin: "st-b" }, "st-b", peerDesc, async () => ({ result: { ok: true } }), null);
  const standalone = fakeHub({
    noRemoteHook: true,
    remote: [["cl@st-b", { station: "st-b", described: peerDesc }]],
    chats: { "cl@st-b": rs as unknown as { botName?: () => string; api?: (method: string, params: Record<string, unknown>) => Promise<unknown> } },
    session: { key: "s", connect: "cl@st-b", runtime: "claude", ws: "ws_a" },
  });
  assert.equal(slackConnectOf(standalone, "s", null), "cl@st-b");
  // Legacy thread stored under slack:old@st-a blocks writes via new@hub.ws_a (whose surface is slack:T_PEER).
  const legacyHub = fakeHub({
    remote,
    session: { key: "s2", connect: "chat", runtime: "claude", ws: "ws_a" },
    threadAt: (s) => (s === "slack:old@st-a" ? { id: 42 } : null),
    threadSessions: [{ session: "s1", connect: "old@st-a" }],
  });
  await assert.rejects(
    slackApi(legacyHub, "s2", "chat.postMessage", { channel: "C7", thread_ts: "7.1", text: "hi" }, null, "new@hub.ws_a"),
    /another session's conversation/,
  );
});

test("slackApi resolves threadOfMessage across legacy alias surfaces, refuses exact past IDs, and validates explicit via", async () => {
  const remote: [string, Remote][] = [
    ["old@st-a", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "Old", "U1", "claude") }],
    ["new@hub.ws_a", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "New", "U2", "claude") }],
  ];
  let called = 0;
  const countApi = { botName: () => "", api: async () => { called += 1; return { ok: true }; } };
  // P1-1: Reply ts 7.5 exists only under legacy surface slack:old@st-a (root 7.1); reactions.add via new@hub.ws_a or default must be refused.
  const aliasReplyHub = fakeHub({
    remote,
    chats: { "new@hub.ws_a": countApi, "old@st-a": countApi },
    session: { key: "s2", connect: "chat", runtime: "claude", ws: "ws_a" },
    threadOfMessage: (s, ch, ts) => (s === "slack:old@st-a" && ch === "C7" && ts === "7.5" ? { threadTs: "7.1" } : null),
    threadAt: (s, ch, ts) => (s === "slack:old@st-a" && ch === "C7" && ts === "7.1" ? { id: 42 } : null),
    threadSessions: [{ session: "s1", connect: "old@st-a" }],
  });
  await assert.rejects(
    slackApi(aliasReplyHub, "s2", "reactions.add", { channel: "C7", timestamp: "7.5", name: "eyes" }, null, "new@hub.ws_a"),
    /another session's conversation/,
  );
  await assert.rejects(
    slackApi(aliasReplyHub, "s2", "reactions.add", { channel: "C7", timestamp: "7.5", name: "eyes" }, null, null),
    /another session's conversation/,
  );
  await assert.rejects(
    slackApi(aliasReplyHub, "s2", "reactions.add", { channel: "C7", timestamp: "7.5", name: "eyes" }, "new@hub.ws_a", null),
    /another session's conversation/,
  );
  assert.equal(called, 0, "alias reply write checks must refuse before calling Slack API");

  // P1-2: Exact ID in `past` must refuse instead of falling back by short id to a different peer bot (old@b -> U3).
  const remoteWithPeer: [string, Remote][] = [
    ["old", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "Old", "U1", "claude") }],
    ["new@hub.ws_a", { station: HUB_PEER, connectId: "new", described: desc("slack", "ws_a", "New", "U2", "claude") }],
    ["old@st-b", { station: "st-b", described: desc("slack", "ws_a", "Other", "U3", "claude") }],
  ];
  let peerCalls = 0;
  const countPeerApi = {
    botName: () => "Other",
    api: async () => {
      peerCalls += 1;
      return { ok: true };
    },
  };
  const pastFallbackHub = fakeHub({
    remote: remoteWithPeer,
    chats: { "old@st-b": countPeerApi },
    session: { key: "s-past", connect: "old", runtime: "claude", ws: "ws_a" },
  });
  assert.throws(() => slackConnectOf(pastFallbackHub, "s-past", null), /conflicts with a newer route/);
  assert.throws(() => slackConnectOf(pastFallbackHub, "s-past", "old"), /conflicts with a newer route/);
  assert.throws(() => slackConnectOf(pastFallbackHub, "s-past", "Old"), /conflicts with a newer route/);
  assert.throws(() => slackConnectOf(pastFallbackHub, "s-past", "OLD"), /conflicts with a newer route/);
  await assert.rejects(slackApi(pastFallbackHub, "s-past", "chat.postMessage", { channel: "C1", text: "hi" }, null, null), /conflicts with a newer route/);
  await assert.rejects(slackApi(pastFallbackHub, "s-past", "chat.postMessage", { channel: "C1", text: "hi" }, null, "old"), /conflicts with a newer route/);
  await assert.rejects(slackApi(pastFallbackHub, "s-past", "chat.postMessage", { channel: "C1", text: "hi" }, null, "Old"), /conflicts with a newer route/);
  await assert.rejects(slackApi(pastFallbackHub, "s-past", "chat.postMessage", { channel: "C1", text: "hi" }, null, "OLD"), /conflicts with a newer route/);
  assert.equal(peerCalls, 0, "case variants of a past full id must not fall back to old@st-b");
  await slackApi(pastFallbackHub, "s-past", "chat.postMessage", { channel: "C1", text: "hi" }, null, "old@st-b");
  assert.equal(peerCalls, 1, "explicit active full id old@st-b must still work");

  // P1-3: Explicit `via` (from `to`) must reject past-only (with active replacement or both conflicted) and non-Slack connects with zero calls.
  const pastViaHub = fakeHub({
    remote,
    chats: { "old@st-a": countApi, "new@hub.ws_a": countApi },
    session: { key: "s-via", connect: "chat", runtime: "claude", ws: "ws_a" },
  });
  await assert.rejects(
    slackApi(pastViaHub, "s-via", "auth.test", {}, "old@st-a", null),
    /conflicts with a newer route/,
  );
  const bothConflicted: [string, Remote][] = [
    ["a@hub.ws_a", { station: HUB_PEER, connectId: "wire-x", described: desc("slack", "ws_a", "A", "U1", "claude") }],
    ["b@hub.ws_a", { station: HUB_PEER, connectId: "wire-x", described: desc("slack", "ws_a", "B", "U2", "claude") }],
  ];
  const bothHub = fakeHub({
    remote: bothConflicted,
    chats: { "a@hub.ws_a": countApi, "b@hub.ws_a": countApi },
    session: { key: "s-both", connect: "chat", runtime: "claude", ws: "ws_a" },
  });
  await assert.rejects(
    slackApi(bothHub, "s-both", "auth.test", {}, "a@hub.ws_a", null),
    /conflicts with a newer route/,
  );
  const nonSlackHub = fakeHub({
    remote: [["fs@st-b", { station: "st-b", described: desc("feishu", "ws_a", "Feishu", "ou_1", "claude") }]],
    chats: { "fs@st-b": countApi },
    session: { key: "s-fs", connect: "chat", runtime: "claude", ws: "ws_a" },
  });
  await assert.rejects(
    slackApi(nonSlackHub, "s-fs", "auth.test", {}, "fs@st-b", null),
    /not a Slack connect/,
  );
  assert.equal(called, 0, "past-only and non-Slack via must make zero API calls");
});

test("pickSlackBot preserves on_here case variants and keeps own active remote id", async () => {
  const onHere = slackBotsOnce([
    { id: "ops", ids: [["ops", "ops"]], past: [], station: "", serves: "ops", names: ["Ops"], runtime: "claude", team: "", botUser: "" },
    { id: "ops", ids: [], past: [["ops", "ops"]], station: HUB_PEER, serves: "ops-wire", names: [], runtime: "", team: "", botUser: "" },
  ]);
  for (const want of ["ops", "Ops", "OPS"]) {
    const picked = pickSlackBot(onHere, want, "", "claude");
    assert.equal(picked.id, "ops");
    assert.equal(picked.station, "");
  }
  const casePast = slackBotsOnce([
    { id: "old@st-a", ids: [["old@st-a", "old"]], past: [], station: HUB_PEER, serves: "w1", names: ["Old"], runtime: "claude", team: "T1", botUser: "U1" },
    { id: "new@hub.ws_a", ids: [["new@hub.ws_a", "new"]], past: [], station: HUB_PEER, serves: "w1", names: ["New"], runtime: "claude", team: "T1", botUser: "U2" },
    { id: "OLD@st-a", ids: [["OLD@st-a", "OLD"]], past: [], station: "st-a", serves: "OLD@st-a", names: ["Upper"], runtime: "claude", team: "T1", botUser: "U3" },
  ]);
  assert.throws(() => pickSlackBot(casePast, "old@st-a", "", "claude"), /conflicts with a newer route/);
  assert.throws(() => pickSlackBot(casePast, "Old@st-a", "", "claude"), /conflicts with a newer route/);
  assert.equal(pickSlackBot(casePast, "OLD@st-a", "", "claude").id, "OLD@st-a");

  const sameUserHub = fakeHub({
    remote: [
      ["ember@origin-1", { station: "origin-1", described: desc("slack", "ws_a", "Ember", "U1", "claude") }],
      ["ember-x@hub.ws_a", { station: HUB_PEER, connectId: "ember-x", described: desc("slack", "ws_a", "Ember", "U1", "claude") }],
    ],
    session: { key: "s-own", connect: "ember@origin-1", runtime: "claude", ws: "ws_a" },
  });
  assert.equal(slackConnectOf(sameUserHub, "s-own", null), "ember@origin-1");

  const dir = mkdtempSync(join(tmpdir(), "slack-roots-"));
  const store = Store.open(join(dir, "store.db"), null);
  try {
    store.db.exec(`
      INSERT INTO sessions(key,connect,scope,runtime,profile,model,workspace,token,running,created_at,last_active_at,ws)
      VALUES
        ('s-active','old@st-a','s','claude','cc','m','/tmp','t1',0,1,1,'ws_a'),
        ('s-left','old@st-a','s','claude','cc','m','/tmp','t2',0,1,1,'ws_a'),
        ('s-arch','old@st-a','s','claude','cc','m','/tmp','t3',0,1,1,'ws_a');
    `);
    const tLegacy = store.openThread("slack:old@st-a", "C9", "9.1", "legacy", null);
    const tTeam = store.openThread("slack:T_PEER", "C9", "9.2", "team", null);
    store.db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES (?,1,'message','9.5','person','u1','reply',1)").run(tLegacy.id);
    store.db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES (?,1,'message','9.5','person','u1','reply',1)").run(tTeam.id);
    store.joinThread(tLegacy.id, "s-active", "old@st-a");
    store.joinThread(tTeam.id, "s-left", "old@st-a");
    store.leaveThread(tTeam.id, "s-left");
    store.joinThread(tTeam.id, "s-arch", "old@st-a");
    store.db.exec("UPDATE sessions SET archived_at = 2 WHERE key = 's-arch';");
    assert.deepEqual(store.slackThreadRoots("C9", "9.5"), ["9.1", "9.2"]);
    assert.deepEqual(store.slackThreadOtherConnects("C9", "9.1", "s-caller"), ["old@st-a"]);
    assert.deepEqual(store.slackThreadOtherConnects("C9", "9.2", "s-caller"), []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
