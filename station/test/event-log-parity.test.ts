import assert from "node:assert/strict";
import { test } from "node:test";
import { EventLog } from "../src/api/event-log.ts";
import { Events } from "../src/api/events.ts";
import type { StoreChange } from "../src/store/rows.ts";
import { settle, testClock } from "./hub-fakes.ts";

function collectFrames(body: AsyncIterable<Buffer>) {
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

test("EventLog rejects future sequence cursors beyond seq in seqOf, has, and after", () => {
  const log = new EventLog<string>("ab12");
  log.append("thread", { id: 1 }, "all", 100);
  log.append("thread", { id: 2 }, "all", 200);

  assert.equal(log.seqOf("ab12.0"), 0);
  assert.equal(log.seqOf("ab12.2"), 2);
  assert.equal(log.has("ab12.2"), true);

  for (const future of ["ab12.3", "ab12.4", "ab12.999999"]) {
    assert.equal(log.seqOf(future), null, `future cursor ${future} must not resolve`);
    assert.equal(log.has(future), false, `future cursor ${future} must not be resumable`);
    assert.deepEqual(log.after(future), [], `future cursor ${future} must return no events`);
  }

  assert.equal(log.nextSeq(), 3);
  assert.equal(log.seqOf("ab12.3"), 3);
  assert.equal(log.seqOf("ab12.4"), null);

  log.clear();
  assert.equal(log.seqOf("ab12.3"), null);
  assert.equal(log.seqOf("ab12.4"), 4);
  assert.equal(log.seqOf("ab12.5"), null);
});

test("EventLog rejects unsafe integers and cursors with more than 18 digits", () => {
  const log = new EventLog<string>("ab12");
  log.append("thread", { id: 1 }, "all", 100);

  const invalid = [
    "ab12.9007199254740992", // MAX_SAFE_INTEGER + 1
    "ab12.9999999999999999999", // 19 digits
    `ab12.${"0".repeat(19)}`, // 19 zero digits (exceeds Pion 18-digit bound)
    `ab12.${"0".repeat(18)}1`, // 19 digits with leading zeros
  ];
  for (const since of invalid) {
    assert.equal(log.seqOf(since), null, `invalid cursor ${since} must return null`);
    assert.equal(log.has(since), false, `invalid cursor ${since} must not be resumable`);
    assert.deepEqual(log.after(since), []);
  }
});

test("EventLog.from rejects null/non-object input, negative bounds, non-finite timestamps, and non-string of", () => {
  const bad: unknown[] = [
    null,
    undefined,
    "not-an-object",
    { run: "1f", seq: -1, forgotten: -2, events: [] },
    { run: "1f", seq: 2, forgotten: -1, events: [{ n: 0, to: "all", text: "x", at: 0 }] },
    { run: "1f", seq: 2, forgotten: 0, events: [null] },
    { run: "1f", seq: 2, forgotten: 0, events: [{ n: 1, to: "all", text: "x", at: Number.NaN }] },
    { run: "1f", seq: 2, forgotten: 0, events: [{ n: 1, to: "all", text: "x", at: Number.POSITIVE_INFINITY }] },
    { run: "1f", seq: 2, forgotten: 0, events: [{ n: 1, to: "all", text: "x", at: Number.NEGATIVE_INFINITY }] },
    { run: "1f", seq: 2, forgotten: 0, events: [{ n: 1, to: "all", text: "x", at: 0, of: 123 }] },
  ];
  for (const kept of bad) {
    assert.throws(() => EventLog.from(kept as never, 0), /not a log/, JSON.stringify(kept));
  }

  // Handover input events are cloned so subsequent eviction/replacement does not mutate caller objects.
  const inputEvent = { n: 1, to: "all", text: "id: 1f.1\nevent: overview\ndata: {}\n\n", at: 10, of: "ov" };
  const taken = EventLog.from<string>({ run: "1f", seq: 1, forgotten: 0, events: [inputEvent] }, 10);
  taken.append("overview", { v: 2 }, "all", 20, "ov");
  assert.equal(inputEvent.text, "id: 1f.1\nevent: overview\ndata: {}\n\n");

  // Null `of` in JSON handover is normalized to absent, matching Pion `EventLog::from_kept`.
  const nullOf = EventLog.from<string>({ run: "1f", seq: 1, forgotten: 0, events: [{ n: 1, to: "all", text: "x", at: 10, of: null } as never] }, 10);
  assert.equal(nullOf.kept().events[0]!.of, undefined);
});

test("Events.open reports missed and resets cursor anchor when a client sends a future cursor", async () => {
  const { clock } = testClock();
  let listener: (c: StoreChange) => void = () => {};
  const readers: any = {
    read: async (op: string) => {
      if (op === "sharedOf") return JSON.stringify({ rows: [{ id: "1", title: "one" }], scope: ["1"] });
      throw new Error(op);
    },
  };
  const events = new Events({
    readers,
    said: (_thread, entries) => entries.map((e) => ({ n: e.n, text: "hi" })),
    subscribe: (l) => ((listener = l), () => {}),
    host: async () => ({ cpu: 1 }),
    jobLog: () => null,
    logNow: async () => null,
    sessionExists: () => true,
    clock,
  });
  events.follow({ overview: async () => ({ running: 0 }) });

  const viewer = { sub: "a@x", email: "a@x", name: "a@x", role: "member", workspace: "w", device: "d" };
  const first = await events.open(viewer, "en", false, [], []);
  const firstStream = collectFrames(first.body as AsyncIterable<Buffer>);
  await settle();

  const anchorFrame = firstStream.frames.find((f) => /^id: ([0-9a-f]+)\.(\d+)\n\n$/.test(f));
  assert.ok(anchorFrame, "initial open emits cursor anchor");
  const match = /^id: ([0-9a-f]+)\.(\d+)\n\n$/.exec(anchorFrame!)!;
  const run = match[1]!;

  listener({ type: "thread", id: 7, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hi", at: 10 }] } as any);
  await settle();
  await firstStream.close();

  const futureSince = `${run}.99999`;
  const second = await events.open(viewer, "en", false, [], [], futureSince);
  const secondStream = collectFrames(second.body as AsyncIterable<Buffer>);
  await settle();
  await secondStream.close();

  assert.equal(second.headers["stillfail-resumed"], undefined, "future cursor must not report stillfail-resumed");
  assert.equal(second.headers["stillfail-head"], undefined, "future cursor must not report stillfail-head");
  assert.ok(secondStream.frames.some((f) => f === "event: missed\ndata: {}\n\n"), "future cursor must emit missed");
  const refreshedAnchor = secondStream.frames.find((f) => f.startsWith(`id: ${run}.`) && f.endsWith("\n\n") && !f.includes("\nevent:"));
  assert.ok(refreshedAnchor, "future cursor must emit fresh cursor anchor");
  assert.equal(secondStream.frames.some((f) => f.includes("event: replay-end")), false, "future cursor must not emit replay-end");

  // Reconnecting with the real anchored head still resumes cleanly.
  const validSince = /^id: ([0-9a-f]+\.\d+)\n\n$/.exec(refreshedAnchor!)![1]!;
  const third = await events.open(viewer, "en", false, [], [], validSince);
  const thirdStream = collectFrames(third.body as AsyncIterable<Buffer>);
  await settle();
  await thirdStream.close();
  assert.equal(third.headers["stillfail-resumed"], "1", "valid head cursor must resume cleanly");
  assert.equal(thirdStream.frames.some((f) => f === "event: missed\ndata: {}\n\n"), false);
});
