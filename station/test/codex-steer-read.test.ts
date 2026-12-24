// Deterministic regression tests for FB-174 & FB-176:
// Codex steered messages (`turn/steer`) clear `unread` when `item/completed` (`userMessage`) confirms
// the model read them, preventing `chat_post` from being falsely held as `held-N`.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CodexSession } from "../src/agents/codex.ts";
import { Patience } from "../src/agents/patience.ts";
import { Fibers } from "../src/ops/fibers.ts";
import type { AgentDriver, AgentSession, OpenOptions, Profile, RuntimeEvent } from "../src/agents/runtime.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { Rig, message, reply, settle } from "./hub-fakes.ts";

type Json = any;

class MockCodexHost {
  profile: string;
  turns = new Set<string>();
  owners = new Map<string, object>();
  version: string | null = "0.162.1";
  draining = false;
  loginStale = false;
  runtimeStale = false;
  toolsFailedUrl: string | null = null;
  proc = { handed: () => false };
  steers: Array<{
    params: Json;
    resolve: (v: Json) => void;
    reject: (e: Error) => void;
  }> = [];
  autoAcceptSteer = true;
  nextTurnId = 1;

  constructor(profile: string) {
    this.profile = profile;
  }

  request(method: string, params: Json): Promise<Json> {
    if (method === "turn/start") {
      const id = `turn_${this.nextTurnId++}`;
      return Promise.resolve({ turn: { id } });
    }
    if (method === "turn/steer") {
      if (this.autoAcceptSteer) {
        return new Promise<Json>((resolve, reject) => {
          this.steers.push({ params, resolve, reject });
          resolve({});
        });
      }
      return new Promise<Json>((resolve, reject) => {
        this.steers.push({ params, resolve, reject });
      });
    }
    if (method === "thread/unsubscribe" || method === "turn/interrupt") {
      return Promise.resolve({});
    }
    return Promise.resolve({});
  }

  noteTurn() {}
  forget() {}
  whenHeard(fn: () => void) {
    fn();
  }
  disown() {}
  dropThread() {}
  route() {}
  freeze() {}
  detach() {}
  snapshot() {
    return {};
  }
}

function makeMockDriverStub() {
  return {
    options: {},
    outdated: async () => false,
    renewLent: async () => {},
    hostIdle: () => {},
    patience: new Patience(new Fibers("test::codex-steer-read")),
    unanswered: () => {},
    updateMatchesStation: async () => true,
  } as any;
}

function makeSession(events: (e: RuntimeEvent) => void, host = new MockCodexHost("cx")) {
  const profile: Profile = { id: "cx", runtime: "codex", home: "/tmp/cx-mock" };
  const state = { busy: false, closed: false, turnId: null as string | null };
  const session = new CodexSession(
    makeMockDriverStub(),
    "thr_1",
    host as any,
    profile,
    state as any,
    { open: [], phase: null },
    events,
  );
  const sink = session.sink();
  return { session, host, sink };
}

class MockCodexDriver implements AgentDriver {
  sessions: Array<{
    session: CodexSession;
    host: MockCodexHost;
    sink: ReturnType<CodexSession["sink"]>;
    prompts: string[];
    steers: string[];
  }> = [];

  runtime() {
    return "codex" as const;
  }

  async open(options: OpenOptions, events: (event: RuntimeEvent) => void): Promise<AgentSession> {
    const host = new MockCodexHost(options.profile.id);
    const { session, sink } = makeSession(events, host);
    const rec = { session, host, sink, prompts: [] as string[], steers: [] as string[] };
    const origPrompt = session.prompt.bind(session);
    session.prompt = async (text: string) => {
      rec.prompts.push(text);
      await origPrompt(text);
    };
    const origSteer = session.steer.bind(session);
    session.steer = async (text: string) => {
      rec.steers.push(text);
      return origSteer(text);
    };
    this.sessions.push(rec);
    return session;
  }

  async adopt(options: OpenOptions, _snapshot: unknown, events: (event: RuntimeEvent) => void): Promise<AgentSession> {
    return this.open(options, events);
  }

  async shutdown() {}
  detach() {}

  last() {
    const s = this.sessions[this.sessions.length - 1];
    assert.ok(s, "expected at least one Codex session");
    return s;
  }
}

describe("CodexSession steerRead matching", () => {
  test("normal, early, refused, initial prompt, older turn, and two identical steers", async () => {
    const seen: RuntimeEvent[] = [];
    const host = new MockCodexHost("cx");
    host.autoAcceptSteer = false;
    const { session, sink } = makeSession((e) => seen.push(e), host);

    await session.prompt("initial prompt");
    sink({ kind: "events", events: [{ type: "turnStarted", turnId: "turn_1" }], live: { open: [], phase: "requesting" }, routed: true });

    // 1. Initial prompt echo must NOT emit steerRead.
    sink({
      kind: "events",
      events: [{ type: "userMessage", turnId: "turn_1", text: "initial prompt" }],
      live: { open: [], phase: "requesting" },
      routed: true,
    });
    assert.equal(seen.filter((e) => e.type === "steerRead").length, 0);

    // 2. Early race: echo arrives BEFORE turn/steer RPC resolves.
    const earlyP = session.steer("steer early");
    sink({
      kind: "events",
      events: [{ type: "userMessage", turnId: "turn_1", text: "steer early" }],
      live: { open: [], phase: "responding" },
      routed: true,
    });
    // Must not emit before RPC confirms acceptance.
    assert.equal(seen.filter((e) => e.type === "steerRead").length, 0);
    host.steers[0]!.resolve({});
    assert.equal(await earlyP, true);
    const earlyEvents = seen.filter((e) => e.type === "steerRead");
    assert.equal(earlyEvents.length, 1);
    assert.equal((earlyEvents[0] as any).routed, undefined, "steerRead must not carry routed: true");

    // 3. Refused RPC must NEVER emit steerRead even if echo arrived before rejection.
    const refusedP = session.steer("steer refused");
    sink({
      kind: "events",
      events: [{ type: "userMessage", turnId: "turn_1", text: "steer refused" }],
      live: { open: [], phase: "responding" },
      routed: true,
    });
    host.steers[1]!.reject(new Error("turn/steer rejected"));
    assert.equal(await refusedP, false);
    assert.equal(seen.filter((e) => e.type === "steerRead").length, 1);

    // 4. Older / unrelated turnId echo must NOT match pending steer.
    const s1 = session.steer("same text");
    const s2 = session.steer("same text");
    host.steers[2]!.resolve({});
    host.steers[3]!.resolve({});
    assert.equal(await s1, true);
    assert.equal(await s2, true);
    sink({
      kind: "events",
      events: [{ type: "userMessage", turnId: "turn_old", text: "same text" }],
      live: { open: [], phase: "responding" },
      routed: true,
    });
    assert.equal(seen.filter((e) => e.type === "steerRead").length, 1);

    // 5. Two identical steers match FIFO one by one.
    sink({
      kind: "events",
      events: [{ type: "userMessage", turnId: "turn_1", text: "same text" }],
      live: { open: [], phase: "responding" },
      routed: true,
    });
    assert.equal(seen.filter((e) => e.type === "steerRead").length, 2);
    sink({
      kind: "events",
      events: [{ type: "userMessage", turnId: "turn_1", text: "same text" }],
      live: { open: [], phase: "responding" },
      routed: true,
    });
    assert.equal(seen.filter((e) => e.type === "steerRead").length, 3);
  });
});

describe("FB-174/176: Hub + CodexSession + chat_post unread clearing", () => {
  test("responding and already-requesting phases clear unread on userMessage echo so chat_post is not held", async () => {
    const r = new Rig();
    const codexDriver = new MockCodexDriver();
    await r.hub.shutdown();
    r.hub = r.newHub({
      chats: (id) => (id === "gpt" ? r.gptChat : id === "cl" ? r.chat : id === "team" ? r.teamChat : undefined),
      drivers: [r.claude, codexDriver],
    });
    try {
      const m = message({ text: "start task" });
      await r.accept(m, "gpt");
      await settle();

      const key = sessionKey("gpt", m.channel, m.threadTs);
      const to = `${m.channel}/${m.threadTs}`;
      const threadId = r.thread(m.channel, m.threadTs).id;
      const cx = codexDriver.last();
      const actor = r.hub.actors.get(key)!;

      // Turn starts and moves into responding (model reasoning).
      cx.sink({
        kind: "events",
        events: [
          { type: "live", event: { kind: "phase", phase: "requesting" } },
          { type: "turnStarted", turnId: "turn_1" },
          { type: "live", event: { kind: "phase", phase: "responding" } },
        ],
        live: { open: ["rs_1"], phase: "responding" },
        routed: false,
      });
      await settle();

      // Interjection #1 while in responding phase.
      await r.accept(reply(m, "9999.2", "interjection while responding"), "gpt");
      await settle();
      assert.equal(cx.steers.length, 1);
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 1);

      // Initial prompt echo MUST NOT clear the in-flight steer's unread.
      cx.sink({
        kind: "events",
        events: [{ type: "userMessage", turnId: "turn_1", text: cx.prompts[0]! }],
        live: { open: ["rs_1"], phase: "responding" },
        routed: false,
      });
      await settle();
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 1);

      // Before userMessage echo for steer #1, chat_post is held.
      const heldBefore = await r.call(key, "chat_post", { to, text: "premature reply" });
      assert.match(heldBefore, /Held as held-\d+/);

      // Now Codex echoes item/completed (userMessage) for steer #1 while still in responding phase.
      cx.sink({
        kind: "events",
        events: [{ type: "userMessage", turnId: "turn_1", text: cx.steers[0]! }],
        live: { open: ["rs_1"], phase: "responding" },
        routed: false,
      });
      await settle();
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 0);

      // chat_post now succeeds directly without being held!
      const posted1 = await r.call(key, "chat_post", { to, text: "answer after steer 1" });
      assert.match(posted1, /^Posted to /);

      // Move back to requesting phase (e.g. after a tool completed), then interject while ALREADY in requesting.
      cx.sink({
        kind: "events",
        events: [{ type: "live", event: { kind: "phase", phase: "requesting" } }],
        live: { open: [], phase: "requesting" },
        routed: false,
      });
      await settle();

      await r.accept(reply(m, "9999.3", "interjection while requesting"), "gpt");
      await settle();
      assert.equal(cx.steers.length, 2);
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 1);

      cx.sink({
        kind: "events",
        events: [{ type: "userMessage", turnId: "turn_1", text: cx.steers[1]! }],
        live: { open: [], phase: "requesting" },
        routed: false,
      });
      await settle();
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 0);

      const posted2 = await r.call(key, "chat_post", { to, text: "answer after steer 2" });
      assert.match(posted2, /^Posted to /);
    } finally {
      await r.close();
    }
  });

  test("two consecutive steers clear FIFO: second steer still holds chat_post after first is read", async () => {
    const r = new Rig();
    const codexDriver = new MockCodexDriver();
    await r.hub.shutdown();
    r.hub = r.newHub({
      chats: (id) => (id === "gpt" ? r.gptChat : id === "cl" ? r.chat : id === "team" ? r.teamChat : undefined),
      drivers: [r.claude, codexDriver],
    });
    try {
      const m = message({ text: "start task" });
      await r.accept(m, "gpt");
      await settle();

      const key = sessionKey("gpt", m.channel, m.threadTs);
      const to = `${m.channel}/${m.threadTs}`;
      const threadId = r.thread(m.channel, m.threadTs).id;
      const cx = codexDriver.last();
      const actor = r.hub.actors.get(key)!;

      cx.sink({
        kind: "events",
        events: [
          { type: "turnStarted", turnId: "turn_1" },
          { type: "live", event: { kind: "phase", phase: "responding" } },
        ],
        live: { open: ["rs_1"], phase: "responding" },
        routed: false,
      });
      await settle();

      // Send steer #1 and steer #2 before either is echoed.
      await r.accept(reply(m, "9999.2", "first interjection"), "gpt");
      await settle();
      await r.accept(reply(m, "9999.3", "second interjection"), "gpt");
      await settle();
      assert.equal(cx.steers.length, 2);
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 2);

      // Echo steer #1 only -> steer #2 must still be unread and hold chat_post.
      cx.sink({
        kind: "events",
        events: [{ type: "userMessage", turnId: "turn_1", text: cx.steers[0]! }],
        live: { open: ["rs_1"], phase: "responding" },
        routed: false,
      });
      await settle();
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 1);

      const heldAfterFirst = await r.call(key, "chat_post", { to, text: "reply after only first" });
      assert.match(heldAfterFirst, /Held as held-\d+/);

      // Echo steer #2 -> now unread is empty and chat_post succeeds.
      cx.sink({
        kind: "events",
        events: [{ type: "userMessage", turnId: "turn_1", text: cx.steers[1]! }],
        live: { open: ["rs_1"], phase: "responding" },
        routed: false,
      });
      await settle();
      assert.equal(actor.unreadIn(threadId, Number.MAX_SAFE_INTEGER).length, 0);

      const posted = await r.call(key, "chat_post", { to, text: "reply after both" });
      assert.match(posted, /^Posted to /);
    } finally {
      await r.close();
    }
  });
});
