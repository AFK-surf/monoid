import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { ChatShares } from "../src/xshare/index.ts";
import { testClock } from "./hub-fakes.ts";

const X = "x".repeat(64);
const P = "p".repeat(64);
const Q = "q".repeat(64);
const W1 = "01W1";
const W2 = "01W2";

class MockRoster {
  listeners = new Set<() => void>();
  listenCalls = 0;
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
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station, workspace: roster.workspace, workspace_name: roster.name, peers: roster.stations, revocations: [] } as any;
      },
      listen(f: () => void) {
        roster.listenCalls += 1;
        roster.listeners.add(f);
        return () => roster.listeners.delete(f);
      },
    })) as any;
  }
}

class MockShares {
  rows = new Map<string, any>();
  subscribeCalls = 0;
  subscribers = new Set<(c: any) => void>();
  lapseCalls = 0;
  nextLapse: number | null = null;
  chatShare(k: string) { return this.rows.get(k) ?? null; }
  chatShares() { return new Map(this.rows); }
  setChatShare(k: string, to: any[], write: boolean, by: string, thread: number | null = null) {
    if (to.length === 0) this.rows.delete(k);
    else this.rows.set(k, { to, write, by, at: 1, thread });
  }
  shareCandidates(k: string) { return [{ id: k.length, home: k }]; }
  chatShareLapsed() { return false; }
  lapsedShareWorkspaces() { return new Set<string>(); }
  usedChatShare() {}
  lapseChatShares() {
    this.lapseCalls += 1;
    return this.nextLapse;
  }
  subscribe(fn: (c: any) => void) {
    this.subscribeCalls += 1;
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }
  getThread() { return null; }
}

function makeHarness(overrides: {
  dir?: string;
  ask?: (station: string, req: any) => Promise<any>;
  previousGone?: Promise<void>;
  previousExited?: Promise<void>;
  prepareIndex?: () => void;
  clock?: ReturnType<typeof testClock>["clock"];
} = {}) {
  const dir = overrides.dir ?? mkdtempSync(join(tmpdir(), "xshare-lifecycle-"));
  const roster = new MockRoster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const shares = new MockShares();
  const x = new ChatShares({
    data: dir,
    store: shares as any,
    cloud: roster.cloudFor(X),
    ask: overrides.ask ?? (async () => ({ ok: true })),
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
    previousGone: overrides.previousGone,
    previousExited: overrides.previousExited,
    prepareIndex: overrides.prepareIndex,
    clock: overrides.clock,
  });
  return { dir, roster, shares, x };
}

test("start() catches rejected previousGone and previousExited without unhandled rejections and stays silent after close()", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const warnings: Line[] = [];
  hearLines((line) => {
    if (line.at === "xshare" && line.level === "WARN") warnings.push(line);
  });

  const h1 = makeHarness({
    previousGone: Promise.reject(new Error("gone failed")),
    previousExited: Promise.reject(new Error("exited failed")),
  });
  const pGone = Promise.withResolvers<void>();
  const pExited = Promise.withResolvers<void>();
  const h2 = makeHarness({
    previousGone: pGone.promise,
    previousExited: pExited.promise,
  });
  try {
    h1.x.start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0, "start() must attach rejection handlers to previousGone and previousExited");

    warnings.length = 0;
    h2.x.start();
    await h2.x.close();
    pGone.reject(new Error("closed gone"));
    pExited.reject(new Error("closed exited"));
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(unhandled.length, 0, "post-close rejections on previousGone/previousExited must not trigger unhandledRejection");
    assert.equal(warnings.length, 0, "post-close rejections on previousGone/previousExited must stay silent");
  } finally {
    hearLines(null);
    process.off("unhandledRejection", onUnhandled);
    await h1.x.close();
    await h2.x.close();
    rmSync(h1.dir, { recursive: true, force: true });
    rmSync(h2.dir, { recursive: true, force: true });
  }
});

test("start() is idempotent and does not attach listeners after close()", async () => {
  const h1 = makeHarness();
  const h2 = makeHarness();
  try {
    h1.x.start();
    h1.x.start();
    assert.equal(h1.roster.listenCalls, 1, "duplicate start() must not register duplicate cloud listeners");
    assert.equal(h1.shares.subscribeCalls, 1, "duplicate start() must not register duplicate store subscribers");

    await h2.x.close();
    h2.x.start();
    assert.equal(h2.roster.listenCalls, 0, "start() after close() must not attach cloud listeners");
    assert.equal(h2.shares.subscribeCalls, 0, "start() after close() must not attach store subscribers");
  } finally {
    await h1.x.close();
    await h2.x.close();
    rmSync(h1.dir, { recursive: true, force: true });
    rmSync(h2.dir, { recursive: true, force: true });
  }
});

test("reconcile() after close() is a no-op and does not prepare, dial peers, or write state.json", async () => {
  let askCalls = 0;
  let prepareCalls = 0;
  const h = makeHarness({
    ask: async () => {
      askCalls += 1;
      return { ok: true };
    },
    prepareIndex: () => {
      prepareCalls += 1;
    },
  });
  try {
    await h.x.share("chatA", [{ workspace: W2, name: "Beta", stations: [{ id: P, name: "peer" }] }], false, "a@x.com");
    await h.x.close();

    const statePath = join(h.dir, "xshare", "state.json");
    rmSync(statePath, { force: true });
    askCalls = 0;
    prepareCalls = 0;

    await h.x.reconcile();
    assert.equal(prepareCalls, 0, "reconcile() after close() must not call prepareIndex()");
    assert.equal(askCalls, 0, "reconcile() after close() must not dial peers");
    assert.equal(existsSync(statePath), false, "reconcile() after close() must not write state.json");
  } finally {
    await h.x.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("close() during in-flight reconcile() prevents further peer dials, post-close state.json writes, and queued again passes", async () => {
  const dialed: string[] = [];
  const firstAsk = Promise.withResolvers<any>();
  const firstStarted = Promise.withResolvers<void>();
  const h = makeHarness({
    ask: async (station) => {
      dialed.push(station);
      if (dialed.length === 1) {
        firstStarted.resolve();
        return firstAsk.promise;
      }
      return { ok: true };
    },
  });
  try {
    await h.x.share(
      "chatA",
      [{ workspace: W2, name: "Beta", stations: [{ id: P, name: "p1" }, { id: Q, name: "p2" }] }],
      false,
      "a@x.com",
    );
    await firstStarted.promise;
    // Queue an additional reconcile pass (`again = true`) before closing.
    const inflight = h.x.reconcile();
    await h.x.close();

    const statePath = join(h.dir, "xshare", "state.json");
    writeFileSync(statePath, "sentinel-after-close", "utf8");

    firstAsk.resolve({ ok: true });
    await inflight;
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepEqual(dialed, [P], "reconcile() must stop dialing remaining peers after close()");
    assert.equal(
      readFileSync(statePath, "utf8"),
      "sentinel-after-close",
      "in-flight reconcile() settling after close() must not overwrite state.json",
    );
  } finally {
    firstAsk.resolve({ ok: true });
    await h.x.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("in-flight xshare.list settling after close() does not mutate state or overwrite state.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xshare-lifecycle-"));
  const xdir = join(dir, "xshare");
  mkdirSync(xdir, { recursive: true });
  const statePath = join(xdir, "state.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      guests: {},
      hosted: {},
      borrowed: {},
      hosts: { [`${W1}/${P}/${W2}`]: { workspace: W2, name: "Beta", stationName: "peer", as: W1 } },
      replies: {},
      answered: {},
      roster: {},
    }),
    "utf8",
  );

  const listReply = Promise.withResolvers<any>();
  const listStarted = Promise.withResolvers<void>();
  const h = makeHarness({
    dir,
    ask: async (_station, req) => {
      if (req.method === "xshare.list") {
        listStarted.resolve();
        return listReply.promise;
      }
      return { ok: true };
    },
  });
  try {
    const inflight = h.x.reconcile();
    await listStarted.promise;
    await h.x.close();

    writeFileSync(statePath, "sentinel-host-close", "utf8");
    listReply.resolve({
      fromName: "Beta",
      chats: [{ chat: "c1", link: `https://app.still.fail/o/${W2}/${P}/c1`, title: "Shared", write: false, version: 1 }],
    });
    await inflight;
    assert.deepEqual(h.x.borrowed(W1), [], "xshare.list settling after close() must not mutate borrowed state via took()");
    await h.x.close();
    assert.equal(
      readFileSync(statePath, "utf8"),
      "sentinel-host-close",
      "xshare.list settling after close() must not call took() or overwrite state.json",
    );
  } finally {
    listReply.resolve({ chats: [] });
    await h.x.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent close() shares one shutdown promise and cancels pending retry timers cleanly", async () => {
  const time = testClock();
  let askCalls = 0;
  const h = makeHarness({
    clock: time.clock,
    ask: async () => {
      askCalls += 1;
      throw new Error("peer offline");
    },
  });
  try {
    await h.x.share("chatA", [{ workspace: W2, name: "Beta", stations: [{ id: P, name: "peer" }] }], false, "a@x.com");
    await h.x.reconcile();
    assert.ok(askCalls >= 1);

    const p1 = h.x.close();
    const p2 = h.x.close();
    assert.strictEqual(p1, p2, "concurrent close() calls must return the same shutdown promise");
    await Promise.all([p1, p2]);

    const afterCloseCalls = askCalls;
    await time.adjust(120_000);
    assert.equal(askCalls, afterCloseCalls, "cancelled retry timer must not trigger reconcile() after close()");
  } finally {
    await h.x.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("close() drains queued serialized share() work before resolving", async () => {
  const h = makeHarness();
  try {
    let share2Done = false;
    const share1 = h.x.share("chatA", [{ workspace: W2, name: "Beta", stations: [{ id: P, name: "peer" }] }], true, "a@x.com");
    const share2 = h.x
      .share("chatA", [{ workspace: W2, name: "Beta", stations: [{ id: P, name: "peer" }, { id: Q, name: "peer2" }] }], false, "a@x.com")
      .then((res) => {
        share2Done = true;
        return res;
      });
    await h.x.close();
    assert.equal(share2Done, true, "close() must drain queued serialized share() calls before resolving");
    await Promise.all([share1, share2]);
  } finally {
    await h.x.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});
