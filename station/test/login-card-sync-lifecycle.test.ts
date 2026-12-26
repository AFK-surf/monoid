// Lifecycle and Pion-parity tests for LoginCardSync and wireLoginCards:
// askOf() checks #closed across awaits, continues across per-card Refused errors (Pion logins_cards.pion parity),
// #try() catches synchronous ask() throws so retries are never wedged, heard() catches askOf() errors without
// unhandledRejection, and wireLoginCards() settles stale cards when peersCurrent becomes true with an empty roster.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Clock, Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import { LoginCardSync, TOLD_AGAIN_MS, wireLoginCards } from "../src/logins/card-sync.ts";
import type { Login } from "../src/logins/index.ts";
import { Refused } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { type Json, Store, newMessage } from "../src/store/store.ts";

const HERE = "a".repeat(64);
const THERE = "b".repeat(64);
const GONE = "c".repeat(64);

function makeWorld(opts: { workspaceOf?: (session: string) => string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "login-card-sync-life-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope)) as Clock.Clock & { adjust: (d: string) => Effect.Effect<void> };
  const fibers = new Fibers("test", clock);
  const told: [string, string][] = [];
  const cards = new SystemCards(store, (session, text) => told.push([session, text]));
  store.insertSession({
    key: "s1",
    connect: "ember",
    runtime: "claude",
    profile: "cc",
    workspace: "/w",
    token: "s1",
    createdAt: 1,
    lastActiveAt: 1,
    ws: "w",
  } as Parameters<Store["insertSession"]>[0]);
  const thread = store.openThread("ember", "CHAT", "t", "t", null).id;
  store.joinThread(thread, "s1", "ember");
  let ts = 0;
  const post = (card: Json) => {
    store.insertMessage({ ...newMessage(thread, String(++ts), "agent", "s1", "log in here"), card, at: store.now() } as ReturnType<typeof newMessage>);
    return Number(store.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(thread)!.n);
  };
  const waiting = () => (store.db.prepare("SELECT n FROM pending_system_cards ORDER BY n").all() as { n: number }[]).map((r) => r.n);
  const logins = new Map<string, Login>();
  const asked: [string, Json][] = [];
  let askImpl: (station: string, request: Json) => Promise<Json> = async () => ({});
  const sync = new LoginCardSync({
    cards,
    fibers,
    here: () => HERE,
    stations: () => new Set([HERE, THERE]),
    login: (id) => logins.get(id) ?? null,
    workspaceOf: opts.workspaceOf ?? (() => "w"),
    ask: (station, request) => {
      asked.push([station, request]);
      return askImpl(station, request);
    },
  });
  return {
    store,
    cards,
    fibers,
    sync,
    told,
    post,
    waiting,
    logins,
    asked,
    setAsk: (f: typeof askImpl) => {
      askImpl = f;
    },
    move: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)),
    close: () => {
      sync.close();
      fibers.close();
      try {
        store.close();
      } catch {}
      Effect.runSync(Scope.close(scope, Effect.void as never) as never);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("askOf does not close cards after sync.close() runs mid-request or when already closed", async () => {
  const w = makeWorld();
  try {
    const cardN = w.post({ type: "login", login: "l-closing", station: THERE });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Json>();
    w.setAsk(() => {
      entered.resolve();
      return release.promise;
    });

    const pending = w.sync.askOf(THERE);
    await entered.promise;
    w.sync.close();
    release.resolve({ state: "ended" });

    assert.equal(await pending, 0, "askOf must not close cards after sync.close() ran during ask()");
    assert.deepEqual(w.waiting(), [cardN], "card must remain untouched after shutdown");
    assert.equal(w.told.length, 0);

    w.asked.length = 0;
    assert.equal(await w.sync.askOf(THERE), 0, "askOf on an already-closed sync must be a no-op");
    assert.equal(w.asked.length, 0);
  } finally {
    w.close();
  }
});

test("askOf continues checking remaining waiting cards when one card returns Refused (Pion parity)", async () => {
  const w = makeWorld();
  try {
    const refusedCard = w.post({ type: "login", login: "l-refused", station: THERE });
    const endedCard = w.post({ type: "login", login: "l-ended", station: THERE });
    w.setAsk(async (_station, req) => {
      if (req.login === "l-refused") throw new Refused("workspace mismatch");
      return { state: "ended" };
    });

    assert.equal(await w.sync.askOf(THERE), 1, "Refused on card 1 must not skip checking card 2");
    assert.deepEqual(w.waiting(), [refusedCard]);
    assert.ok(!w.waiting().includes(endedCard));
    assert.deepEqual(
      w.asked.map(([, req]) => req.login),
      ["l-refused", "l-ended"],
    );
  } finally {
    w.close();
  }
});

test("tell and heard catch synchronous throws from ask() and keep backoff retry alive (while stopping on sync Refused)", async () => {
  const w = makeWorld();
  try {
    let attempts = 0;
    w.setAsk(() => {
      attempts++;
      if (attempts === 1) throw new Error("sync bus offline");
      return Promise.resolve({});
    });

    assert.doesNotThrow(() => {
      w.sync.tell(THERE, { method: "login.told", session: "s1", login: "l-sync", ended: true, text: "ended" });
    }, "synchronous ask() throw must not escape tell()");
    await w.move(0);
    assert.equal(attempts, 1);

    await w.move(TOLD_AGAIN_MS);
    assert.equal(attempts, 2, "failed synchronous ask() must still schedule backoff retry");

    // Synchronous Refused must not throw and must not retry.
    let refusedAttempts = 0;
    w.setAsk(() => {
      refusedAttempts++;
      throw new Refused("unknown login");
    });
    assert.doesNotThrow(() => {
      w.sync.tell(THERE, { method: "login.told", session: "s1", login: "l-sync-refused", ended: true, text: "ended" });
    });
    await w.move(10 * TOLD_AGAIN_MS);
    assert.equal(refusedAttempts, 1, "synchronous Refused must stop retries cleanly");
  } finally {
    w.close();
  }
});

test("heard() catches unexpected errors from askOf() instead of emitting unhandledRejection", async () => {
  const w = makeWorld();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    w.post({ type: "login", login: "l-err", station: THERE });
    w.setAsk(async () => ({ state: "ended" }));
    // Simulate a late heard() hitting cards.waiting()/cards.close() when the store is already closed.
    w.store.close();
    w.sync.heard(THERE);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, [], "heard() must catch and log unexpected askOf() rejections");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    w.close();
  }
});

test("wireLoginCards settles stale remote cards when peersCurrent first becomes true with an empty roster", () => {
  const w = makeWorld();
  try {
    const listeners: (() => void)[] = [];
    let peersCurrent = false;
    let peers: ({ id?: unknown } | null | undefined)[] = [];
    const cloud = {
      get peersCurrent() {
        return peersCurrent;
      },
      memberships: () => [{ workspace: "w", peers }],
      rigs: () => [],
      listen: (f: () => void) => {
        listeners.push(f);
        return () => {};
      },
    };
    const bus = { ask: async () => ({ state: "live" }), heard: () => {} };
    const wired = wireLoginCards({
      cards: w.cards,
      fibers: w.fibers,
      here: () => HERE,
      login: (id) => w.logins.get(id) ?? null,
      workspaceOf: () => "w",
      cloud,
      bus,
    });
    try {
      const stale = w.post({ type: "login", login: "l-gone", station: GONE });
      w.cards.start();
      assert.deepEqual(w.waiting(), [stale], "card waits while peersCurrent is false");

      // Cloud state arrives with peersCurrent=true and no live peers (only an empty-id entry).
      peersCurrent = true;
      peers = [{ id: "" }];
      for (const f of listeners) f();

      assert.deepEqual(w.waiting(), [], "first peersCurrent=true update with empty roster must still settle stale cards");
      assert.equal(wired.live("l-any", ""), false, "empty station id must not be treated as a known peer");
    } finally {
      wired.close();
    }
  } finally {
    w.close();
  }
});
