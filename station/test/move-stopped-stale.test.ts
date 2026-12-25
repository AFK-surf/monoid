// Regression tests for FB-160:
// 1. Historical runtime_sessions logins (non-shareable Cursor/Kimi) must not make a chat currently on Claude/Codex
//    depend on them, so moving that historical login never stops the active Claude/Codex chat.
// 2. Reconfiguring a move-stopped chat to an available login immediately clears stopped.log + holdChat and delivers
//    queued messages once (no duplicate execution).
// 3. Startup settleStopped self-heals stale stopped.log entries whose chat no longer depends on waitsFor, while
//    keeping chats still running on the moved-away login stopped.
// 4. waitsFor.label and stop notices include the runtime title when the account name does not already include it.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { PeerBus, bytesOf, withBytes } from "../src/mesh/bus.ts";
import type { ConfigFile } from "../src/ops/config.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { sizesSoon } from "../src/replica/carry.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { configure, newSession, say } from "../src/sessions/lifecycle.ts";
import { Moves } from "../src/move/station.ts";
import { Sharing } from "../src/share/index.ts";
import { Rig, settle, testClock } from "./hub-fakes.ts";

type Json = any;
const WS = "ws";
const A = "a".repeat(64);
const B = "b".repeat(64);

const CURSOR_LIN = {
  id: "cursor-lin",
  name: "lin@example.com",
  runtime: "cursor",
  access: { kind: "subscription" },
  home: "homes/cursor-lin",
  env: {},
};
const CLAUDE_KAI = {
  id: "claude-kai",
  name: "kai@example.com",
  runtime: "claude",
  access: { kind: "subscription" },
  home: "homes/claude-kai",
  env: {},
};
const CLAUDE_DISABLED = {
  id: "claude-disabled",
  name: "disabled@example.com",
  runtime: "claude",
  enabled: false,
  access: { kind: "subscription" },
  home: "homes/claude-disabled",
  env: {},
};
const CLAUDE_OTHER_WS = {
  id: "claude-other-ws",
  name: "otherws@example.com",
  runtime: "claude",
  withheld: [WS],
  access: { kind: "subscription" },
  home: "homes/claude-other-ws",
  env: {},
};

function across(v: Json): Json {
  const bytes = bytesOf(v);
  const copy = JSON.parse(JSON.stringify(v));
  return bytes === null ? copy : withBytes(copy, bytes);
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of open.splice(0).reverse()) await c().catch(() => {});
});

type Station = { id: string; rig: Rig; bus: PeerBus; moves: Moves; sharing: Sharing; fibers: Fibers; make(): Moves };

function world(profiles: Json[]) {
  const t = testClock();
  const stations = new Map<string, Station>();
  const roster = [
    { id: A, name: "station-a" },
    { id: B, name: "station-b" },
  ];
  const cloudFor = (station: string) => Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
    peersCurrent: true,
    lock: null,
    get state() {
      return { station, workspace: WS, workspace_name: WS, peers: roster, revocations: [], joined: [] } as Json;
    },
    listen: () => () => {},
  })) as Cloud;

  const make = (id: string): Station => {
    const rig = new Rig({ place: { workspace: WS, station: id }, workspaces: [WS], fileStore: true, clock: t.clock });
    const st = { id, rig } as unknown as Station;
    rig.raw.connects = [];
    rig.raw.profiles = id === A ? structuredClone(profiles) : [{ id: "bx", runtime: "codex", home: "homes/bx", env: { OPENAI_API_KEY: "k" } }];
    Object.defineProperty(rig, "config", { get: () => hubConfig(rig.raw, rig.dir), configurable: true });
    const listeners = new Set<(raw: Json) => void>();
    const config = {
      raw: () => rig.raw,
      updateSoon: async (f: (raw: Json) => void) => {
        f(rig.raw);
        for (const l of listeners) l(rig.raw);
        return rig.raw;
      },
      listen: (l: (raw: Json) => void) => (listeners.add(l), () => listeners.delete(l)),
    } as unknown as ConfigFile;
    st.sharing = new Sharing({
      data: rig.dir,
      config,
      cloud: cloudFor(id),
      ask: async (to, ws, request) => {
        const there = stations.get(to);
        if (there === undefined) throw new Error("station unreachable");
        return across(await there.sharing.handle(id, across(request), ws ?? WS));
      },
      agentHome: () => join(rig.dir, "agent"),
      env: {},
      claudeToken: async (p) => ({ token: `token-${p.id}`, expiresAt: 4_000_000_000_000 }),
      codexRenewRunning: async () => false,
      status: async () => ({ check: { state: "ok" }, quota: null }),
      changed: () => {},
      profileGone: (pid) => rig.hub.profileGone(pid),
      clock: t.clock,
    });
    st.sharing.start();
    st.bus = new PeerBus({ sleep: async () => {} });
    st.bus.attach(async (to, ws, request) => {
      const there = stations.get(to);
      if (there === undefined) throw new Error("station unreachable");
      return across(await there.bus.handle(ws ?? WS, id, across(request)));
    });
    st.fibers = new Fibers("move", t.clock);
    st.make = () => {
      const hub = rig.hub;
      const moves = new Moves({
        data: rig.dir,
        store: rig.store,
        fibers: st.fibers,
        here: () => id,
        home: () => WS,
        roster: () => roster,
        flush: null,
        ask: (s, r) => st.bus.ask(s, r),
        hub: {
          holdChat: (k, w, n) => hub.holdChat(k, w, n),
          releaseChat: (k) => hub.releaseChat(k),
          wakeChat: (k) => hub.wakeChat(k),
          busy: (k) => hub.busy(k),
          turnEnded: (k) => hub.turnEnded(k),
          drained: (c, ch, ts) => hub.drained(c, ch, ts),
          wsOf: (k) => hub.wsOf(k),
        },
        connects: null,
        jobs: { up: () => [], stop: async () => {}, start: () => {}, stopNamed: async () => ({}) },
        profiles: () => rig.raw.profiles,
        moveProfile: (pid, to) => st.sharing.moveProfile(pid, to),
        shareMoves: {
          move: (pid, to, made) => st.sharing.moveProfile(pid, to, undefined, made),
          unshare: (share, sts) => st.sharing.unshareMoved(share, sts),
          canLendTo: (pid, to) => st.sharing.canLendTo(pid, to),
          lend: (pid, to) => st.sharing.lendTo(pid, to),
          unlend: (share, to, made, widened) => st.sharing.unlend(share, to, made, widened),
        },
        sizes: async (keys, sizing) => sizesSoon(rig.dir, join(rig.dir, "stillfail.db"), keys, sizing),
        sessionsIn: (ws, after, limit) => rig.store.sessionPageOfWs(ws === WS ? null : ws, WS, after, limit),
        reposDir: join(rig.dir, "repos"),
        room: async () => ({ free: 1e15 }),
        hasGit: async () => true,
        lackMost: 50,
        hold: () => () => {},
      });
      hub.onSessionConfigured = (k) => moves.sessionConfigured(k);
      st.bus.on("handover.", moves.answers(() => true));
      st.bus.on("move.", moves.answers(() => true));
      return moves;
    };
    st.moves = st.make();
    listeners.add(() => st.moves.loginsChanged());
    stations.set(id, st);
    open.push(async () => {
      await st.moves.close();
      await st.sharing.close();
      await st.fibers.close();
      await rig.close();
    });
    return st;
  };
  make(A);
  make(B);
  const a = stations.get(A)!;
  const b = stations.get(B)!;
  const quiet = async () => {
    for (let i = 0; i < 4; i++) {
      await settle();
    }
  };
  return { a, b, quiet };
}

function signIn(st: Station, pid: string) {
  const dir = join(st.rig.dir, "homes", pid, ".cursor");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ token: `tok-${pid}` }));
}

test("FB-160: moving historical non-shareable Cursor login does not stop active Claude chat, stops active Cursor chat with disambiguated label, and configure immediately unstops & delivers queued messages once", async () => {
  const { a, b, quiet } = world([CURSOR_LIN, CLAUDE_KAI]);
  signIn(a, "cursor-lin");

  // Chat 1: currently on Claude, only historically ran on Cursor (runtime_sessions).
  const [claudeKey, claudeThread] = await newSession(a.rig.hub, { runtime: "claude", profile: "claude-kai", createdBy: "p@x" });
  a.rig.store.ranIn(claudeKey, "cursor-old-1", "cursor-lin");

  // Chat 2: currently still running on Cursor.
  const [cursorKey, cursorThread] = await newSession(a.rig.hub, { runtime: "cursor", profile: "cursor-lin", createdBy: "p@x" });
  await quiet();

  const account = `own:cursor-lin@${A}`;
  const plan = await a.moves.scheduler.plan(WS, B);
  const claudeItem = plan.items.find((x) => x.module === "chats" && x.id === claudeKey)!;
  const cursorItem = plan.items.find((x) => x.module === "chats" && x.id === cursorKey)!;
  const acctItem = plan.items.find((x) => x.module === "accounts" && x.id === account)!;

  assert.ok(!claudeItem.needs.some((n) => n.id === account), `Claude chat must not need past Cursor login: ${JSON.stringify(claudeItem.needs)}`);
  assert.ok(cursorItem.needs.some((n) => n.id === account), `Active Cursor chat must need Cursor login: ${JSON.stringify(cursorItem.needs)}`);
  assert.deepEqual(
    acctItem.wouldStop.map((n) => n.id),
    [cursorKey],
    "moving Cursor login wouldStop only active Cursor chat, never the Claude chat",
  );

  // Move the non-shareable Cursor login to B.
  const out = await a.moves.scheduler.move(WS, B, { module: "accounts", item: account });
  assert.equal(out.failed, null, JSON.stringify(out.failed));
  assert.deepEqual(
    out.stopped.map((s) => s.item.id),
    [cursorKey],
    "only active Cursor chat is stopped",
  );
  assert.equal(a.rig.hub.chatHeld(claudeKey), null, "Claude chat is NOT held");
  assert.ok(a.rig.hub.chatHeld(cursorKey) !== null, "Cursor chat IS held");

  // Verify waitsFor.label disambiguates runtime ("Cursor · lin@example.com").
  const stoppedEntry = a.moves.scheduler.stopped().find((s) => s.item.id === cursorKey)!;
  assert.equal((stoppedEntry.waitsFor as { label?: string }).label, "Cursor · lin@example.com", "waitsFor.label must include runtime title");

  const claudePrompts = () => a.rig.claude.sessions.flatMap((s) => s.prompts);

  // Active Claude chat continues working normally.
  say(a.rig.hub, claudeThread.id, "p@x", "hello claude after cursor move");
  await quiet();
  assert.equal(claudePrompts().length, 1, "Claude chat starts a turn normally");
  assert.match(claudePrompts()[0]!, /hello claude after cursor move/);

  // Stopped Cursor chat queues multiple user messages without starting a turn, and posts disambiguated stop notice once.
  const claudeRunsBefore = claudePrompts().length;
  say(a.rig.hub, cursorThread.id, "p@x", "queued msg 1");
  say(a.rig.hub, cursorThread.id, "p@x", "queued msg 2");
  await quiet();
  assert.equal(claudePrompts().length, claudeRunsBefore, "stopped chat does not run before configure");
  const entries = a.rig.store.db.prepare("SELECT author, text FROM entries WHERE thread = ? ORDER BY n").all(cursorThread.id) as { author: string; text: string }[];
  const notices = entries.filter((e) => e.author === "station" && e.text.includes("Cursor · lin@example.com"));
  assert.equal(notices.length, 1, `stop notice must name Cursor · lin@example.com once, got: ${JSON.stringify(entries.map((e) => e.text))}`);

  // User switches the stopped Cursor chat to Claude -> immediately unstopped, stopped.log cleared, queued messages delivered ONCE.
  await configure(a.rig.hub, cursorKey, { runtime: "claude", profile: "claude-kai" });
  await quiet();
  assert.equal(a.moves.scheduler.stopped().length, 0, "stopped.log cleared immediately after configure");
  assert.equal(a.rig.hub.chatHeld(cursorKey), null, "holdChat released immediately after configure");
  assert.equal(claudePrompts().length, claudeRunsBefore + 1, "queued messages trigger exactly one turn (no duplicate execution)");
  const prompt = claudePrompts()[claudePrompts().length - 1]!;
  assert.match(prompt, /queued msg 1/, "first queued message delivered");
  assert.match(prompt, /queued msg 2/, "second queued message delivered");
});

test("FB-160: startup settleStopped self-heals stale stopped.log entry whose chat switched to an available login while keeping genuinely stopped, disabled, or cross-workspace chats held", async () => {
  const { a, quiet } = world([CLAUDE_KAI, CLAUDE_DISABLED, CLAUDE_OTHER_WS]);

  // Chat A: currently on available claude-kai, only historical runtime_sessions on cursor-lin.
  const [staleKey] = await newSession(a.rig.hub, { runtime: "claude", profile: "claude-kai", createdBy: "p@x" });
  a.rig.store.ranIn(staleKey, "cursor-old-2", "cursor-lin");

  // Chat B: currently still on missing cursor-lin.
  const [stillKey] = await newSession(a.rig.hub, { runtime: "claude", profile: "claude-kai", createdBy: "p@x" });
  a.rig.store.db.prepare("UPDATE sessions SET runtime = 'cursor', profile = 'cursor-lin' WHERE key = ?").run(stillKey);

  // Chat C: switched to a disabled profile -> must NOT self-heal.
  const [disabledKey] = await newSession(a.rig.hub, { runtime: "claude", profile: "claude-kai", createdBy: "p@x" });
  a.rig.store.db.prepare("UPDATE sessions SET profile = 'claude-disabled' WHERE key = ?").run(disabledKey);

  // Chat D: switched to a profile restricted to another workspace -> must NOT self-heal.
  const [otherWsKey] = await newSession(a.rig.hub, { runtime: "claude", profile: "claude-kai", createdBy: "p@x" });
  a.rig.store.db.prepare("UPDATE sessions SET profile = 'claude-other-ws' WHERE key = ?").run(otherWsKey);

  // Pre-seed stopped.log with all four entries waiting for moved-away own:cursor-lin@A.
  const waits = { module: "accounts", id: `own:cursor-lin@${A}`, label: "Cursor · lin@example.com", at: B };
  await a.moves.scheduler.noteStopped({ module: "chats", id: staleKey }, waits, WS, true);
  await a.moves.scheduler.noteStopped({ module: "chats", id: stillKey }, waits, WS, true);
  await a.moves.scheduler.noteStopped({ module: "chats", id: disabledKey }, waits, WS, true);
  await a.moves.scheduler.noteStopped({ module: "chats", id: otherWsKey }, waits, WS, true);
  await a.moves.close();

  // Simulate station restart: new Moves instance runs start() -> settleStopped().
  a.moves = a.make();
  await a.moves.start();
  await quiet();

  assert.deepEqual(
    a.moves.scheduler.stopped().map((s) => s.item.id).sort(),
    [stillKey, disabledKey, otherWsKey].sort(),
    "only stale chat on enabled in-workspace login self-heals; missing, disabled, and cross-ws chats stay stopped",
  );
  assert.equal(a.rig.hub.chatHeld(staleKey), null, "stale chat is no longer held after startup self-heal");
  assert.ok(a.rig.hub.chatHeld(stillKey) !== null, "genuinely stopped chat remains held after startup");
  assert.ok(a.rig.hub.chatHeld(disabledKey) !== null, "chat on disabled profile remains held");
  assert.ok(a.rig.hub.chatHeld(otherWsKey) !== null, "chat on cross-workspace profile remains held");
});
