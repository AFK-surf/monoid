// Lifecycle, timeout, disposal, and stream-cleanup tests for inference helpers:
// `selection-intent.ts`, `regenerate-title.ts`, and `title-completion.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSession, OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { regenerateTitle, TitleError } from "../src/sessions/regenerate-title.ts";
import {
  askCandidate,
  AttemptFailure,
  CHOSEN_TIMEOUT_MS,
  disposeHelperAgent,
  inferSelectionIntent,
  IntentError,
  pickCandidates,
  type HelperHeld,
} from "../src/sessions/selection-intent.ts";
import { completeTitle } from "../src/sessions/title-completion.ts";
import { newMessage } from "../src/store/store.ts";
import { FakeDriver, FakeSession, Rig, settle } from "./hub-fakes.ts";

function handTimers() {
  const set: { ms: number; f: () => void; off: boolean }[] = [];
  return {
    set,
    after: (ms: number, f: () => void) => {
      const entry = { ms, f, off: false };
      set.push(entry);
      return () => {
        entry.off = true;
      };
    },
    fire(ms: number) {
      for (const entry of set) {
        if (entry.ms === ms && !entry.off) {
          entry.off = true;
          entry.f();
        }
      }
    },
  };
}

class CountingSession extends FakeSession {
  disposeCalls = 0;
  abortCalls = 0;
  hangPrompt = false;

  override async prompt(text: string): Promise<void> {
    if (this.hangPrompt) {
      this.prompts.push(text);
      return new Promise<void>(() => {});
    }
    return super.prompt(text);
  }

  override async abort(): Promise<void> {
    this.abortCalls++;
    return super.abort();
  }

  override async dispose(): Promise<void> {
    this.disposeCalls++;
    return super.dispose();
  }
}

class CountingDriver extends FakeDriver {
  declare sessions: CountingSession[];
  private seq = 0;
  onOpen?: (options: OpenOptions, session: CountingSession) => Promise<void> | void;

  override async open(options: OpenOptions, events: (event: RuntimeEvent) => void): Promise<CountingSession> {
    const session = new CountingSession(`counting-${++this.seq}`, options, events);
    this.sessions.push(session);
    if (this.onOpen) await this.onOpen(options, session);
    return session;
  }

  override last(): CountingSession {
    const s = this.sessions.at(-1);
    if (!s) throw new Error("no session opened");
    return s;
  }
}

test("inferSelectionIntent disposes a chosen helper whose prompt() hangs past CHOSEN_TIMEOUT_MS before failing over", async () => {
  const timers = handTimers();
  const r = new Rig();
  try {
    const claude = new CountingDriver("claude");
    claude.onOpen = (options, session) => {
      if (options.model === "claude-opus-5-5") session.hangPrompt = true;
    };
    r.hub.drivers.set("claude", claude);
    r.edit((raw) => {
      raw.profiles = [{ id: "c1", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-haiku-5-5", "claude-opus-5-5"] }];
    });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: "c1", createdBy: "a@x" });
    const pending = inferSelectionIntent(
      r.hub,
      thread.id,
      [r.session(key)],
      { selection: "port", runtime: "claude", model: "claude-opus-5-5" },
      timers.after,
    );
    await settle();
    const chosen = claude.last();
    assert.equal(chosen.options.model, "claude-opus-5-5");

    timers.fire(CHOSEN_TIMEOUT_MS);
    await settle();

    assert.equal(chosen.disposeCalls, 1, "stalled chosen helper must be disposed on CHOSEN_TIMEOUT_MS");
    const auto = claude.last();
    assert.notEqual(auto, chosen);
    assert.equal(auto.options.model, "claude-haiku-5-5");
    auto.says("A network endpoint.");
    auto.complete();

    const result = await pending;
    assert.equal(result.tier, "small");
    assert.equal(chosen.disposeCalls, 1, "stalled chosen helper must stay disposed exactly once");
    assert.equal(auto.disposeCalls, 1, "fallback helper must be disposed exactly once");
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent disposes an active helper exactly once on request timeout (no double dispose)", async () => {
  const timers = handTimers();
  const r = new Rig();
  try {
    const claude = new CountingDriver("claude");
    r.hub.drivers.set("claude", claude);
    r.edit((raw) => {
      raw.profiles = [{ id: "c1", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-haiku-5-5"] }];
    });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: "c1", createdBy: "a@x" });
    const pending = inferSelectionIntent(
      r.hub,
      thread.id,
      [r.session(key)],
      { selection: "port" },
      timers.after,
    );
    pending.catch(() => {});
    await settle();
    const helper = claude.last();

    timers.fire(35_000);
    await assert.rejects(pending, (e: unknown) => e instanceof IntentError && e.problem === "timeout");
    await settle();
    assert.equal(helper.disposeCalls, 1, "request timeout must dispose the active helper exactly once");
  } finally {
    await r.close();
  }
});

test("askCandidate forwards signal to driver.open, skips open when aborted, and maps open abort without skipping profile", async () => {
  const r = new Rig();
  try {
    const claude = new CountingDriver("claude");
    let seenSignal: AbortSignal | undefined;
    claude.onOpen = (options) => {
      seenSignal = options.signal;
      return new Promise<void>((_, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };
    r.hub.drivers.set("claude", claude);
    r.edit((raw) => {
      raw.profiles = [{ id: "c1", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-haiku-5-5"] }];
    });
    const [key] = await newSession(r.hub, { runtime: "claude", profile: "c1", createdBy: "a@x" });
    const [candidate] = pickCandidates(r.hub, [r.session(key)], null);
    assert.ok(candidate);

    const ac = new AbortController();
    const held: HelperHeld = { agent: null, closed: () => false };
    const asking = askCandidate(r.hub, candidate, "intent", "inst", "in", ac.signal, 128, held);
    asking.catch(() => {});
    await settle();

    assert.equal(seenSignal, ac.signal, "askCandidate must pass signal to driver.open");
    ac.abort();
    await assert.rejects(
      asking,
      (e: unknown) => e instanceof AttemptFailure && e.reason === "timeout" && e.skipProfile === false,
    );

    // Pre-aborted signal must not invoke driver.open at all.
    const opensBefore = claude.sessions.length;
    await assert.rejects(
      askCandidate(r.hub, candidate, "intent", "inst", "in", ac.signal, 128, held),
      (e: unknown) => e instanceof AttemptFailure && e.reason === "timeout" && e.skipProfile === false,
    );
    assert.equal(claude.sessions.length, opensBefore, "aborted signal must not call driver.open");
  } finally {
    await r.close();
  }
});

test("regenerateTitle disposes helper exactly once on timeout and skips open when already timed out", async () => {
  const timers = handTimers();
  const r = new Rig();
  try {
    const claude = new CountingDriver("claude");
    let releaseOpen: () => void = () => {};
    claude.onOpen = (_options, session) => {
      if (claude.sessions.length === 1) {
        session.hangPrompt = true;
        return;
      }
      return new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
    };
    r.hub.drivers.set("claude", claude);
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "a@x" });
    r.store.insertMessage(newMessage(thread.id, "1.1", "person", "a@x", "帮我修构建脚本"));

    // Case 1: timeout while prompt() hangs disposes helper exactly once.
    const first = regenerateTitle(r.hub, thread.id, [r.session(key)], timers.after);
    first.catch(() => {});
    await settle();
    const helper1 = claude.last();
    assert.ok(timers.set.some((t) => t.ms === 50_000 && !t.off), "regenerateTitle must arm its deadline via after");

    timers.fire(50_000);
    await assert.rejects(first, (e: unknown) => e instanceof TitleError && e.problem === "timeout");
    await settle();
    assert.equal(helper1.disposeCalls, 1, "timed-out regenerateTitle must dispose helper exactly once");

    // Case 2: driver.open resolves after timeout -> disposed once, never prompted.
    const second = regenerateTitle(r.hub, thread.id, [r.session(key)], timers.after);
    second.catch(() => {});
    await settle();
    const helper2 = claude.last();
    timers.fire(50_000);
    await assert.rejects(second, (e: unknown) => e instanceof TitleError && e.problem === "timeout");
    releaseOpen();
    await settle();
    assert.equal(helper2.disposeCalls, 1, "late-opened helper after timeout must be disposed once");
    assert.equal(helper2.prompts.length, 0, "late-opened helper after timeout must not be prompted");
  } finally {
    await r.close();
  }
});

test("completeTitle cancels the unread response body on non-2xx HTTP status", async (t) => {
  let cancelled = 0;
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      }),
      { status: 500 },
    )) as typeof fetch;

  const ac = new AbortController();
  await assert.rejects(
    completeTitle(
      { endpoint: "http://127.0.0.1:1/chat/completions", key: "k", model: "deepseek-v4-flash", headers: {} },
      "inst",
      "input",
      ac.signal,
    ),
    /title completion failed/,
  );
  assert.equal(cancelled, 1, "non-2xx response body must be cancelled to release the connection");
});

test("disposeHelperAgent cancels its 2s abort grace timer immediately once abort() settles", async () => {
  const timers = handTimers();
  let aborted = 0;
  let disposed = 0;
  const fakeBusy = {
    busy: () => true,
    abort: async () => {
      aborted++;
    },
    dispose: async () => {
      disposed++;
    },
  } as unknown as AgentSession;

  disposeHelperAgent(fakeBusy, timers.after);
  await settle();
  assert.equal(aborted, 1);
  assert.equal(disposed, 1);
  assert.equal(timers.set.length, 1);
  assert.equal(timers.set[0]!.ms, 2000);
  assert.equal(timers.set[0]!.off, true, "abort grace timer must be cancelled once abort() settles");
});
