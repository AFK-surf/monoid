// Lifecycle & shutdown parity tests for `ModelServers` and `supervise` (station/src/agents/model-servers.ts).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Duration, Effect } from "effect";
import { ModelServers, READY_MS, supervise, type Alive, type Recipe, type RunnerLink, type ServerProcess } from "../src/agents/model-servers.ts";
import { settle, testClock } from "./hub-fakes.ts";

class FakeServer implements ServerProcess {
  ended = false;
  detached = false;
  said = "";
  gone!: () => void;
  exited = new Promise<void>((resolve) => (this.gone = resolve));
  async end() {
    this.ended = true;
    this.gone();
  }
  detach() {
    this.detached = true;
  }
  errors() {
    return this.said;
  }
}

class DeferredLink implements RunnerLink {
  signals: string[] = [];
  done_ = false;
  detached = false;
  exit!: () => void;
  close!: () => void;
  resolveOpened!: (ok: boolean) => void;
  rejectOpened!: (err: Error) => void;
  exited = new Promise<void>((resolve) => (this.exit = resolve));
  closed = new Promise<void>((resolve) => (this.close = resolve));
  opened: Promise<boolean>;

  constructor(opens: boolean | "deferred" = true) {
    if (opens === "deferred") {
      this.opened = new Promise<boolean>((resolve, reject) => {
        this.resolveOpened = resolve;
        this.rejectOpened = reject;
      });
    } else {
      this.opened = Promise.resolve(opens);
      this.resolveOpened = () => {};
      this.rejectOpened = () => {};
      if (!opens) this.close();
    }
  }

  signal(s: "TERM" | "KILL") {
    this.signals.push(s);
  }
  done() {
    this.done_ = true;
  }
  detach() {
    this.detached = true;
  }
}

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ModelServers.close() while untilReady is polling health detaches immediately without waiting for READY_MS or ending", async (t) => {
  const dir = makeTempDir(t, "ms-life-ready-");
  const time = testClock();
  const started: FakeServer[] = [];
  let healthyCalls = 0;
  const recipe: Recipe = {
    id: "portato",
    name: "Portato",
    missing: async () => null,
    command: (port) => ({ program: "/nowhere/Portato", args: ["serve", "--port", String(port)], env: {} }),
  };
  const servers = new ModelServers({
    data: dir,
    clock: time.clock,
    recipes: [recipe],
    users: () => 1,
    start: async () => {
      const server = new FakeServer();
      started.push(server);
      return server;
    },
    healthy: async () => {
      healthyCalls++;
      return false;
    },
    portFree: async () => true,
    freePort: async () => 41_100,
  });
  servers.settled();

  const opening = servers.ensure("portato");
  opening.catch(() => undefined);
  await settle();
  assert.equal(started.length, 1);
  assert.ok(healthyCalls >= 1, "entered untilReady health loop");

  let closed = false;
  const closing = servers.close().then(() => (closed = true));
  t.after(async () => {
    if (!closed) {
      started[0]?.gone();
      await time.adjust(READY_MS);
      await closing;
    }
  });
  await settle();

  assert.equal(closed, true, "close() must return immediately without waiting for READY_MS");
  await assert.rejects(opening, /station is stopping/);
  assert.equal(started[0]!.detached, true, "in-flight starting process is detached on close");
  assert.equal(started[0]!.ended, false, "close() never ends a starting model server");
  assert.equal(servers.running("portato"), undefined);
});

test("ModelServers.close() while start() is pending returns immediately and detaches late-arriving process without ending", async (t) => {
  const dir = makeTempDir(t, "ms-life-start-");
  const time = testClock();
  const started: FakeServer[] = [];
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => (releaseStart = resolve));
  let changes = 0;
  const recipe: Recipe = {
    id: "portato",
    name: "Portato",
    missing: async () => null,
    command: (port) => ({ program: "/nowhere/Portato", args: ["serve", "--port", String(port)], env: {} }),
  };
  const servers = new ModelServers({
    data: dir,
    clock: time.clock,
    recipes: [recipe],
    users: () => 1,
    changed: () => changes++,
    start: async () => {
      const server = new FakeServer();
      started.push(server);
      await startGate;
      return server;
    },
    healthy: async () => true,
    portFree: async () => true,
    freePort: async () => 41_101,
  });
  servers.settled();

  const opening = servers.ensure("portato");
  opening.catch(() => undefined);
  await settle();
  assert.equal(started.length, 1);
  const changesBeforeClose = changes;

  let closed = false;
  const closing = servers.close().then(() => (closed = true));
  t.after(async () => {
    releaseStart();
    if (!closed) {
      await time.adjust(READY_MS);
      await closing;
    }
  });
  await settle();

  assert.equal(closed, true, "close() must not wait READY_MS for a pending start");
  await assert.rejects(opening, /station is stopping/);
  assert.equal(changes, changesBeforeClose, "close() does not fire failed state change");

  releaseStart();
  await settle();
  assert.equal(started[0]!.detached, true, "late start arriving after close() is detached");
  assert.equal(started[0]!.ended, false, "late start arriving after close() is never killed");
});

test("ModelServers.close() while takeUp() adopted server is waiting for health detaches primary and spares immediately", async (t) => {
  const dir = makeTempDir(t, "ms-life-takeup-");
  const time = testClock();
  const mine = new FakeServer();
  const spare = new FakeServer();
  const recipe: Recipe = {
    id: "portato",
    name: "Portato",
    missing: async () => null,
    command: (port) => ({ program: "/nowhere/Portato", args: ["serve", "--port", String(port)], env: {} }),
  };
  const servers = new ModelServers({
    data: dir,
    clock: time.clock,
    recipes: [recipe],
    users: () => 0,
    found: async () => [
      { process: mine, port: 41_200, startedAt: 2 },
      { process: spare, port: 41_201, startedAt: 1 },
    ],
    healthy: async () => false,
    portFree: async () => true,
    freePort: async () => 41_202,
  });
  await servers.takeUp();
  await settle();
  assert.equal(servers.view("portato")?.state, "starting");

  let closed = false;
  const closing = servers.close().then(() => (closed = true));
  t.after(async () => {
    if (!closed) {
      mine.gone();
      await time.adjust(READY_MS);
      await closing;
    }
  });
  await settle();

  assert.equal(closed, true, "close() returns immediately during adopted health wait");
  assert.equal(mine.detached, true, "adopted primary server is detached");
  assert.equal(mine.ended, false, "adopted primary server is not ended on close");
  assert.equal(spare.detached, true, "adopted spare server is detached");
  assert.equal(spare.ended, false, "adopted spare server is not ended on close");
});

test("ModelServers.offered() does not fire changed() or re-probe after close()", async (t) => {
  const dir = makeTempDir(t, "ms-life-offered-");
  const time = testClock();
  let missingCalls = 0;
  let resolveMissing!: (v: null) => void;
  let changes = 0;
  const recipe: Recipe = {
    id: "portato",
    name: "Portato",
    missing: () => {
      missingCalls++;
      return new Promise((resolve) => (resolveMissing = resolve));
    },
    command: (port) => ({ program: "/nowhere/Portato", args: ["serve", "--port", String(port)], env: {} }),
  };
  const servers = new ModelServers({
    data: dir,
    clock: time.clock,
    recipes: [recipe],
    users: () => 0,
    changed: () => changes++,
    portFree: async () => true,
    freePort: async () => 41_300,
  });

  assert.equal(servers.offered("portato"), false);
  await settle();
  assert.equal(missingCalls, 1);

  await servers.close();
  resolveMissing(null);
  await settle();
  assert.equal(changes, 0, "in-flight offered() resolving after close() must not fire changed()");

  await time.adjust(60_000);
  servers.offered("portato");
  await settle();
  assert.equal(missingCalls, 1, "offered() after close() must not re-probe missing()");
});

test("supervise(): detach() while reconnect next.opened is pending detaches the late link and stops watching", async () => {
  const time = testClock();
  const links: DeferredLink[] = [];
  const wantedChecks: Array<(() => boolean) | undefined> = [];
  const held = supervise({
    connect: (wanted) => {
      wantedChecks.push(wanted);
      const link = new DeferredLink(links.length === 0 ? true : "deferred");
      links.push(link);
      return link;
    },
    alive: async () => "yes",
    kill: async () => {},
    sleep: (ms) => Effect.runPromise(time.clock.sleep(Duration.millis(ms))),
    errors: () => "",
  });
  let gone = false;
  void held.exited.then(() => (gone = true));

  links[0]!.close();
  await settle();
  await time.adjust(1_000);
  await settle();
  assert.equal(links.length, 2, "reconnect attempt started");
  assert.equal(wantedChecks[1]?.(), true, "wanted() is true before detach");

  held.detach();
  assert.equal(wantedChecks[1]?.(), false, "wanted() becomes false on detach");
  links[1]!.resolveOpened(true);
  await settle();

  assert.equal(links[1]!.detached, true, "newly opened reconnect link must be detached");
  links[1]!.close();
  await time.adjust(60_000);
  await settle();
  assert.equal(links.length, 2, "must not reconnect again after detach");
  assert.equal(gone, false, "detach does not mark server exited");
});

test("supervise(): end() completing via process group while reconnect next.opened is pending calls next.done() and stops watching", async () => {
  const time = testClock();
  const links: DeferredLink[] = [];
  let alive: Alive = "yes";
  const held = supervise({
    connect: () => {
      const link = new DeferredLink(links.length === 0 ? true : "deferred");
      links.push(link);
      return link;
    },
    alive: async () => alive,
    kill: async (sig) => {
      if (sig === "TERM") alive = "no";
    },
    sleep: (ms) => Effect.runPromise(time.clock.sleep(Duration.millis(ms))),
    errors: () => "",
  });

  links[0]!.close();
  await settle();
  await time.adjust(1_000);
  await settle();
  assert.equal(links.length, 2);

  const ending = held.end();
  for (let i = 0; i < 4; i++) {
    await time.adjust(5_000);
    await settle();
  }
  await ending;

  links[1]!.resolveOpened(true);
  await settle();
  assert.equal(links[1]!.done_, true, "late reconnect after end() must tell the runner done");
  links[1]!.close();
  await time.adjust(60_000);
  await settle();
  assert.equal(links.length, 2, "must not reconnect again after exited");
});

test("supervise(): detach() during alive() or backoff sleep and exit during end() cancel waits immediately", async () => {
  // Case A: detach() while alive() is in flight skips sleep and reconnect.
  const linksA: DeferredLink[] = [];
  let resolveAliveA!: (v: Alive) => void;
  let sleepCallsA = 0;
  const heldA = supervise({
    connect: () => {
      const link = new DeferredLink(true);
      linksA.push(link);
      return link;
    },
    alive: () => new Promise<Alive>((resolve) => (resolveAliveA = resolve)),
    kill: async () => {},
    sleep: async () => {
      sleepCallsA++;
    },
    errors: () => "",
  });
  linksA[0]!.close();
  await settle();
  heldA.detach();
  resolveAliveA("yes");
  await settle();
  assert.equal(sleepCallsA, 0, "detach during alive() must not enter backoff sleep");
  assert.equal(linksA.length, 1, "detach during alive() must not reconnect");

  // Case B: detach() during reconnect backoff aborts sleep signal immediately.
  const linksB: DeferredLink[] = [];
  const signalsB: Array<AbortSignal | undefined> = [];
  let releaseSleepB!: () => void;
  const heldB = supervise({
    connect: () => {
      const link = new DeferredLink(true);
      linksB.push(link);
      return link;
    },
    alive: async () => "yes",
    kill: async () => {},
    sleep: (_ms, signal) => {
      signalsB.push(signal);
      return new Promise<void>((resolve) => (releaseSleepB = resolve));
    },
    errors: () => "",
  });
  linksB[0]!.close();
  await settle();
  assert.equal(signalsB.length, 1);
  assert.equal(signalsB[0]?.aborted, false, "backoff sleep receives live AbortSignal");
  heldB.detach();
  assert.equal(signalsB[0]?.aborted, true, "detach() aborts reconnect backoff signal immediately");
  releaseSleepB();
  await settle();
  assert.equal(linksB.length, 1, "must not reconnect after backoff aborted by detach");

  // Case C: runner exit during end() aborts the 5s exit wait signal immediately.
  const linksC: DeferredLink[] = [];
  const signalsC: Array<AbortSignal | undefined> = [];
  const heldC = supervise({
    connect: () => {
      const link = new DeferredLink(true);
      linksC.push(link);
      return link;
    },
    alive: async () => "yes",
    kill: async () => {},
    sleep: (_ms, signal) => {
      signalsC.push(signal);
      return new Promise<void>(() => {});
    },
    errors: () => "",
  });
  const endingC = heldC.end();
  await settle();
  assert.equal(signalsC.length, 1);
  assert.equal(signalsC[0]?.aborted, false);
  linksC[0]!.exit();
  await endingC;
  assert.equal(signalsC[0]?.aborted, true, "runner exit aborts end() wait signal immediately");
});

test("supervise(): rejecting alive(), throwing connect(), and rejecting opened never emit unhandledRejection", async (t) => {
  const time = testClock();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const links: DeferredLink[] = [];
  let aliveCalls = 0;
  let connectCalls = 0;
  const held = supervise({
    connect: () => {
      connectCalls++;
      if (connectCalls === 2) throw new Error("transient connect throw");
      if (connectCalls === 3) {
        const bad = new DeferredLink("deferred");
        bad.rejectOpened(new Error("transient opened reject"));
        links.push(bad);
        return bad;
      }
      const link = new DeferredLink(true);
      links.push(link);
      return link;
    },
    alive: async () => {
      aliveCalls++;
      if (aliveCalls === 1) throw new Error("transient alive failure");
      return "yes";
    },
    kill: async () => {},
    sleep: (ms) => Effect.runPromise(time.clock.sleep(Duration.millis(ms))),
    errors: () => "",
  });
  let gone = false;
  void held.exited.then(() => (gone = true));

  links[0]!.close();
  for (let i = 0; i < 6; i++) {
    await time.adjust(15_000);
    await settle();
  }
  assert.ok(connectCalls >= 4, "recovered after alive reject, connect throw, and opened reject");
  const last = links.at(-1)!;
  last.exit();
  await settle();
  assert.equal(gone, true, "final reconnected link delivers exit");
  assert.deepEqual(unhandled, [], "zero unhandledRejection events emitted");
});
