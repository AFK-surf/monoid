import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Exit, Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { BilledCooldown, Notifier, ProfileLoginCooldown } from "../src/cloud/notify.ts";
import type { Cloud } from "../src/cloud/state.ts";
import type { Notice } from "../src/read/notices.ts";
import type { Readers } from "../src/read/pool.ts";
import type { Store } from "../src/store/store.ts";

const drain = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

function makeHarness(
  t: test.TestContext,
  opts: {
    read?: (op: string, args: unknown) => Promise<string>;
    sessionWs?: (key: string) => string | null | undefined;
    post?: (notices: Notice[], workspace?: string) => Promise<void>;
    billedCooldown?: BilledCooldown;
  } = {},
) {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let listener: ((change: any) => void) | null = null;
  let unsubscribes = 0;
  const store: any = {
    subscribe: (fn: (change: any) => void) => {
      listener = fn;
      return () => {
        unsubscribes++;
        listener = null;
      };
    },
    sessionWs: (key: string) => (opts.sessionWs ? opts.sessionWs(key) : "ws"),
    pendingCardHeader: () => null,
    lastTurn: () => null,
    openerOf: () => null,
    threadSessions: () => [],
  };
  const readers: any = {
    read: (op: string, args: unknown) => (opts.read ? opts.read(op, args) : Promise.resolve("[]")),
  };
  const cloud: any = {
    state: { origin: "https://cloud.example.test", station: "st", workspace: "ws", name: "Team", removed_at: null },
    provider: () => "stillfail",
    home: () => "ws",
    membership: (ws: string) => (ws === "ws" ? { name: "Team" } : null),
    removed: () => false,
  };
  const posts: { notices: Notice[]; workspace?: string }[] = [];
  const post = opts.post ?? (async (notices, workspace) => {
    posts.push({ notices, workspace });
  });
  const notifier = new Notifier(store as Store, readers as Readers, cloud as Cloud, post, {
    clock,
    billedCooldown: opts.billedCooldown,
  });
  t.after(() => notifier.close());
  return {
    notifier,
    clock,
    posts,
    emit: (change: any) => listener?.(change),
    getUnsubscribes: () => unsubscribes,
  };
}

function captureUnhandled(t: test.TestContext): unknown[] {
  const reasons: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    reasons.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  return reasons;
}

test("Notifier.ask catches malformed JSON and non-array reader payloads without unhandled rejections", async (t) => {
  const unhandled = captureUnhandled(t);
  const payloads = ["{not-valid-json", JSON.stringify({ unexpected: true }), "null"];
  let idx = 0;
  const { emit, clock, posts } = makeHarness(t, {
    read: async () => payloads[idx++] ?? "[]",
  });

  for (let i = 1; i <= payloads.length; i++) {
    emit({ type: "thread", id: i, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hi", at: 10 }] });
  }
  await drain();
  await Effect.runPromise(clock.adjust("2 seconds"));
  await drain();

  assert.equal(unhandled.length, 0, "malformed reader answers must not leak unhandled rejections");
  assert.equal(posts.length, 0);
});

test("Notifier.ask catches synchronous store errors during queue without unhandled rejections", async (t) => {
  const unhandled = captureUnhandled(t);
  const notice: Notice = {
    to: ["ada@example.com"],
    kind: "block",
    session: "s1",
    thread: 7,
    seq: 1,
    title: "Chat",
    by: "agent",
    text: "Need input",
    at: 10,
  };
  const { emit } = makeHarness(t, {
    read: async () => JSON.stringify([notice]),
    sessionWs: () => {
      throw new Error("database is not open");
    },
  });

  emit({ type: "thread", id: 7, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hi", at: 10 }] });
  await drain();

  assert.equal(unhandled.length, 0, "store failures inside ask fulfillment must be caught and logged");
});

test("Notifier.close ignores late readers.read completions without touching closed store or posting", async (t) => {
  const unhandled = captureUnhandled(t);
  const pending = Promise.withResolvers<string>();
  let sessionWsCalls = 0;
  let storeClosed = false;
  const { notifier, emit, clock, posts } = makeHarness(t, {
    read: () => pending.promise,
    sessionWs: () => {
      sessionWsCalls++;
      if (storeClosed) throw new Error("database is not open");
      return "ws";
    },
  });

  emit({ type: "thread", id: 9, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hello", at: 10 }] });
  notifier.close();
  storeClosed = true;

  const lateNotice: Notice = {
    to: ["ada@example.com"],
    kind: "block",
    session: "s-late",
    thread: 9,
    seq: 1,
    title: "Late",
    by: "agent",
    text: "Waiting",
    at: 10,
  };
  pending.resolve(JSON.stringify([lateNotice]));
  await drain();
  await Effect.runPromise(clock.adjust("2 seconds"));
  await drain();

  assert.equal(unhandled.length, 0, "late reader completion after close must not trigger unhandled rejection");
  assert.equal(sessionWsCalls, 0, "closed notifier must not query store on late reader completion");
  assert.equal(posts.length, 0, "closed notifier must not post notices");
});

test("Notifier.close prevents post-close calls from consuming shared cooldowns or pushedRecently", async (t) => {
  const billedCooldown = new BilledCooldown();
  const profileCooldown = new ProfileLoginCooldown();
  const { notifier, clock, posts } = makeHarness(t, { billedCooldown });
  const at = clock.currentTimeMillisUnsafe();

  notifier.pushedRecently.pushed("ws", "s1", ["ada@example.com"], at);
  notifier.close();

  const billedAccepted = notifier.notifyBilledFallback({
    workspace: "ws",
    runtime: "claude",
    runtimeTitle: "Claude",
    profile: "payg",
    at,
  });
  const profileCount = notifier.notifyProfileLogin(
    {
      workspaces: ["ws"],
      profileId: "p1",
      profile: "Max",
      runtimeTitle: "Claude",
      stationName: "st",
      at,
    },
    profileCooldown,
  );
  notifier.seen("s1", "ada@example.com");

  await Effect.runPromise(clock.adjust("2 seconds"));
  await drain();

  assert.equal(billedAccepted, false, "closed notifier must reject billed fallback notices");
  assert.equal(billedCooldown.take("ws", "claude", at), true, "closed notifier must not consume shared billed cooldown");
  assert.equal(profileCount, 0, "closed notifier must reject profile login notices");
  assert.equal(profileCooldown.take("ws", "p1", at), true, "closed notifier must not consume profile login cooldown");
  assert.equal(notifier.pushedRecently.take("ws", "s1", "ada@example.com", at), true, "closed notifier must not consume pushedRecently entries");
  assert.equal(posts.length, 0);
});

test("Notifier.close is idempotent and stops in-flight retryable deliveries from retrying after close", async (t) => {
  const firstPostStarted = Promise.withResolvers<void>();
  const finishFirstPost = Promise.withResolvers<void>();
  let attempts = 0;
  const { notifier, clock, getUnsubscribes } = makeHarness(t, {
    post: async () => {
      attempts++;
      if (attempts === 1) {
        firstPostStarted.resolve();
        await finishFirstPost.promise;
        throw new Error("still.fail cloud answered 503: unavailable");
      }
    },
  });

  const accepted = notifier.notifyBilledFallback({
    workspace: "ws",
    runtime: "claude",
    runtimeTitle: "Claude",
    profile: "payg",
    at: clock.currentTimeMillisUnsafe(),
  });
  assert.equal(accepted, true);

  await Effect.runPromise(clock.adjust("1 second"));
  await firstPostStarted.promise;

  notifier.close();
  notifier.close();
  assert.equal(getUnsubscribes(), 1, "close must unsubscribe from store exactly once");

  finishFirstPost.resolve();
  await drain();
  await Effect.runPromise(clock.adjust("10 seconds"));
  await drain();

  assert.equal(attempts, 1, "closed notifier must not retry failed deliveries after close");
});

test("Notifier delivers valid wrapped notices while open and drops buffered notices on close", async (t) => {
  const unhandled = captureUnhandled(t);
  const notice: Notice = {
    to: ["ada@example.com"],
    kind: "done",
    session: "s-open",
    thread: 3,
    seq: 1,
    title: "Chat",
    by: "agent",
    text: "Done",
    at: 10,
  };
  const { notifier, emit, clock, posts } = makeHarness(t, {
    read: async () => JSON.stringify({ notices: [notice] }),
  });

  emit({ type: "thread", id: 3, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hi", at: 10 }] });
  await drain();
  await Effect.runPromise(clock.adjust("1 second"));
  await drain();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.notices[0]!.session, "s-open");

  const queued = notifier.notifyBilledFallback({
    workspace: "ws",
    runtime: "claude",
    runtimeTitle: "Claude",
    profile: "payg",
    at: clock.currentTimeMillisUnsafe(),
  });
  assert.equal(queued, true);
  notifier.close();

  await Effect.runPromise(clock.adjust("2 seconds"));
  await drain();
  assert.equal(posts.length, 1, "buffered notices discarded by close must never post");
  assert.equal(unhandled.length, 0);
});
