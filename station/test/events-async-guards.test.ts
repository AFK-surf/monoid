import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Events, type EventsDeps } from "../src/api/events.ts";
import type { StoreChange } from "../src/store/rows.ts";
import { settle, testClock } from "./hub-fakes.ts";

const viewer = { sub: "a@x", email: "a@x", name: "a@x", role: "member", workspace: "w", device: "d" };

function collect(body: AsyncIterable<Buffer>) {
  const it = body[Symbol.asyncIterator]();
  const frames: string[] = [];
  const pump = (async () => {
    for (;;) {
      const next = await it.next();
      if (next.done) return;
      frames.push(next.value.toString());
    }
  })();
  return {
    frames,
    close: async () => {
      await it.return?.();
      await pump;
    },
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

function makeEvents(overrides: Partial<EventsDeps> = {}) {
  const clock = testClock();
  let listener: (c: StoreChange) => void = () => {};
  const readers: any = {
    read: async (op: string) => {
      if (op === "sharedOf") return JSON.stringify({ rows: [], scope: [] });
      throw new Error(op);
    },
  };
  const events = new Events({
    readers,
    said: () => [],
    subscribe: (l) => ((listener = l), () => {}),
    host: async () => ({ cpu: 1 }),
    jobLog: () => null,
    logNow: async () => null,
    sessionExists: () => true,
    clock: clock.clock,
    ...overrides,
  });
  return { events, clock, emit: (c: StoreChange) => listener(c) };
}

test("late host() resolution after last host client closes does not poison lastHost for the next client", async () => {
  const firstPoll = Promise.withResolvers<any>();
  let hostCall = 0;
  const { events, clock } = makeEvents({
    host: () => {
      hostCall++;
      if (hostCall === 1) return Promise.resolve({ cpu: 0, checkedAt: 1 });
      if (hostCall === 2) return firstPoll.promise; // periodic poll while Client A is open
      if (hostCall === 3) return Promise.reject(new Error("transient initial host error")); // Client B initial
      return Promise.resolve({ cpu: 42, checkedAt: 4 }); // Client B periodic poll with same payload as stale poll
    },
  });

  // Client A opens with host=true and triggers the first periodic HOST_MS (10s) poll.
  const first = await events.open(viewer, "en", true, [], []);
  const s1 = collect(first.body as AsyncIterable<Buffer>);
  await settle();
  await clock.adjust(10_000);
  await settle();
  assert.equal(hostCall, 2);

  // Client A closes before the periodic host() finishes, resetting timers and lastHost.
  await s1.close();
  // Stale periodic host() resolves after all host clients have already disconnected.
  firstPoll.resolve({ cpu: 42, checkedAt: 2 });
  await settle();

  // Client B opens; its initial host() fails transiently, so it relies on the periodic HOST_MS tick.
  const second = await events.open(viewer, "en", true, [], []);
  const s2 = collect(second.body as AsyncIterable<Buffer>);
  await settle();
  await clock.adjust(10_000);
  await settle();
  await s2.close();

  const hostFrames = s2.frames.filter((f) => f.startsWith("event: host\n"));
  assert.equal(hostFrames.length, 1, "periodic host event must not be suppressed by a stale resolution after stopTimers");
  assert.match(hostFrames[0]!, /"cpu":42/);
});

test("unserializable host() results and synchronous host() throws do not leak unhandled rejections or break open()", async (t) => {
  const unhandled = captureUnhandled(t);
  let call = 0;
  const { events, clock } = makeEvents({
    host: (() => {
      call++;
      if (call === 1) return Promise.resolve({ bad: 1n }); // initial open -> JSON.stringify throws
      if (call === 2) return Promise.resolve({ bad: 2n }); // periodic tick -> JSON.stringify throws
      throw new Error("sync host failure"); // second client open -> synchronous throw
    }) as any,
  });

  const first = await events.open(viewer, "en", true, [], []);
  const s1 = collect(first.body as AsyncIterable<Buffer>);
  await settle();
  await clock.adjust(10_000);
  await settle();
  await s1.close();

  const second = await events.open(viewer, "en", true, [], []);
  const s2 = collect(second.body as AsyncIterable<Buffer>);
  await settle();
  await s2.close();

  assert.equal(unhandled.length, 0, "host() serialization and sync errors must not emit unhandled rejections");
});

test("heldNow returning nullish or throwing synchronously does not leak unhandled rejections or break open()", async (t) => {
  const unhandled = captureUnhandled(t);
  let call = 0;
  const { events } = makeEvents({
    held: () => ["s1"],
    heldNow: ((keys: string[]) => {
      call++;
      assert.deepEqual(keys, ["s1"]);
      if (call === 1) return Promise.resolve(null as any);
      throw new Error("sync heldNow failure");
    }) as any,
  });

  const first = await events.open(viewer, "en", false, [], [], null, false, [], true);
  const s1 = collect(first.body as AsyncIterable<Buffer>);
  await settle();
  await s1.close();

  const second = await events.open(viewer, "en", false, [], [], null, false, [], true);
  const s2 = collect(second.body as AsyncIterable<Buffer>);
  await settle();
  await s2.close();

  assert.equal(unhandled.length, 0, "heldNow nullish or synchronous failures must not leak unhandled rejections");
});

test("followLog catches synchronous logNow throws and job event catches malformed reader JSON without unhandled rejections", async (t) => {
  const unhandled = captureUnhandled(t);
  const dir = mkdtempSync(join(tmpdir(), "events-log-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "job.log");
  writeFileSync(logPath, "line1\n");

  const { events, emit } = makeEvents({
    readers: {
      read: async (op: string) => {
        if (op === "sharedOf") return JSON.stringify({ rows: [], scope: [] });
        if (op === "job") return "{broken-json";
        throw new Error(op);
      },
    } as any,
    jobLog: (id) => (id === "j1" ? logPath : null),
    logNow: (() => {
      throw new Error("sync logNow failure");
    }) as any,
  });

  const stream = await events.open(viewer, "en", false, [], [["j1", 50]]);
  const collected = collect(stream.body as AsyncIterable<Buffer>);
  await settle();
  emit({ type: "job", id: "j1" } as any);
  await settle();
  await collected.close();

  assert.equal(unhandled.length, 0, "followLog sync throws and malformed job payloads must not leak unhandled rejections");
});

test("stale host() resolution from an earlier timer generation is ignored even after a new host client connects", async () => {
  const stalePoll = Promise.withResolvers<any>();
  let hostCall = 0;
  const { events, clock } = makeEvents({
    host: () => {
      hostCall++;
      if (hostCall === 1) return Promise.resolve({ cpu: 1, checkedAt: 1 }); // Client A initial
      if (hostCall === 2) return stalePoll.promise; // Client A periodic poll
      if (hostCall === 3) return Promise.resolve({ cpu: 2, checkedAt: 3 }); // Client B initial
      return Promise.resolve({ cpu: 99, checkedAt: 4 }); // Client B periodic poll
    },
  });

  const first = await events.open(viewer, "en", true, [], []);
  const s1 = collect(first.body as AsyncIterable<Buffer>);
  await settle();
  await clock.adjust(10_000);
  await settle();
  await s1.close();

  // Client B reconnects BEFORE Client A's stale periodic poll resolves.
  const second = await events.open(viewer, "en", true, [], []);
  const s2 = collect(second.body as AsyncIterable<Buffer>);
  await settle();

  // Stale epoch-1 poll resolves while Client B is active; must not push stale data or poison lastHost.
  stalePoll.resolve({ cpu: 99, checkedAt: 2 });
  await settle();
  assert.equal(s2.frames.filter((f) => f.includes('"cpu":99')).length, 0, "stale poll from previous generation must not deliver to Client B");

  await clock.adjust(10_000);
  await settle();
  await s2.close();
  assert.equal(s2.frames.filter((f) => f.includes('"cpu":99')).length, 1, "Client B periodic poll must still deliver cpu:99");
});
