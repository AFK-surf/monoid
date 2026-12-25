// A burst of transcript changes while a head is large: the next transcript pass waits for what is left of
// TRANSCRIPT_BURST_MIN_MS since the last whole transcript pass (S3 takes the transcripts at most once a S3_LEVEL_MIN_MS
// anyway), where a small head, the first change after a quiet, a deletion, a whole sweep wanted, the clock gone back,
// `settle()` and close go as before. Pion holds the same in `host_upkeep`'s `copies_transcript_burst_test.pion`.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Effect, Exit, Scope, type Clock } from "effect";
import { TestClock } from "effect/testing";
import { Fibers } from "../src/ops/fibers.ts";
import type { NormalizedBackupConfig, NormalizedS3Target } from "../src/replica/backup-config.ts";
import { Copies, S3_LEVEL_MIN_MS, TRANSCRIPT_BURST_MIN_MS, TRANSCRIPT_GATHER_MS } from "../src/replica/copies.ts";
import type { Told } from "../src/replica/export.ts";
import type { Head } from "../src/replica/format.ts";
import type { StoreChange } from "../src/store/store.ts";
import { HOME, dataDir } from "./replica-fakes.ts";

const scopes: Scope.Closeable[] = [];
const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const c of closing.splice(0).reverse()) await c().catch(() => {});
  for (const s of scopes.splice(0)) await Effect.runPromise(Scope.close(s, Exit.void));
});

function testClock(): Clock.Clock & { move: (ms: number) => Promise<void> } {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return Object.assign(clock, { move: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)) });
}

const sid = (c: string) => c.repeat(64);

/// A head of `files` files, none of its batches (so no keeper is brought level with it).
function headOf(files: number): Head {
  const f: Record<string, number> = {};
  for (let i = 0; i < files; i++) f[i.toString(16).padStart(64, "0")] = 1;
  return { v: 1, origin: sid("a"), workspace: HOME, gen: "g", name: "a", dataDir: "/d", made: 0, to: 0, batches: [], files: f, partial: false, chats: 0, messages: 0, bytes: 0, runs: [] } as unknown as Head;
}

const LARGE = headOf(300);
const SMALL = headOf(2);
const session = (key = "chat:a"): StoreChange => ({ type: "session", key }) as StoreChange;
const removed: StoreChange = { type: "sessionRemoved", key: "chat:x", ws: null } as StoreChange;
const read: StoreChange = { type: "read", viewer: "lin@example.com", thread: 1 } as StoreChange;

type Pass = { at: number; told: Told };
type Made = {
  copies: Copies;
  clock: ReturnType<typeof testClock>;
  fibers: Fibers;
  passes: Pass[];
  setMore: (m: boolean[]) => void;
  setHead: (h: Head) => void;
  failNext: () => void;
  /// The pass asked as the `n`th (1-based) fails.
  failAt: (n: number) => void;
  /// The pass asked as the `n`th (1-based) waits until released.
  holdAt: (n: number) => () => void;
  hold: () => () => void;
  setBackup: (b: NormalizedBackupConfig) => void;
};

function made(tag: string, head: Head, backup?: NormalizedBackupConfig): Made {
  const clock = testClock();
  const fibers = new Fibers(`copies-tburst-${tag}`, clock);
  closing.push(async () => fibers.close());
  let more: boolean[] = [];
  let fail = false;
  let failIndex = -1;
  let holdIndex = -1;
  let heldAt: Promise<void> | null = null;
  let current = head;
  let held: Promise<void> | null = null;
  let config: NormalizedBackupConfig = backup ?? { mode: "manual", stations: [], acceptOthers: true, s3: [] } as unknown as NormalizedBackupConfig;
  const passes: Pass[] = [];
  const runner = {
    places: async () => {},
    pass: async (told: Told) => {
      passes.push({ at: fibers.now(), told: structuredClone(told) });
      const index = passes.length;
      if (held !== null) await held;
      if (index === holdIndex && heldAt !== null) await heldAt;
      if (fail || index === failIndex) {
        fail = false;
        throw new Error("database is locked");
      }
      return { heads: { [HOME]: current }, more: more.shift() ?? false, wrote: 1, read: 0, empty: false };
    },
    newGenerations: async () => {},
    sources: async () => ({}),
    close: async () => {},
  };
  const copies = new Copies({
    data: dataDir(`tburst-${tag}`),
    here: () => sid("a"),
    places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: "a" }] }),
    roster: () => [{ id: sid("a"), name: "a" }],
    ask: async () => { throw new Error("offline"); },
    runner,
    fibers,
    changed: () => {},
    restart: async () => null,
    backup: () => config,
  });
  closing.push(async () => copies.close());
  return {
    copies, clock, fibers, passes,
    setMore: (m) => { more = [...m]; },
    setHead: (h) => { current = h; },
    failNext: () => { fail = true; },
    failAt: (n) => { failIndex = n; },
    holdAt: (n) => {
      holdIndex = n;
      let release = () => {};
      heldAt = new Promise<void>((r) => { release = () => { heldAt = null; r(); }; });
      return release;
    },
    hold: () => {
      let release = () => {};
      held = new Promise<void>((r) => { release = () => { held = null; r(); }; });
      return release;
    },
    setBackup: (b) => { config = b; },
  };
}

const tellsTranscripts = (t: Told) => t.transcripts === true || (t.transcriptSessions?.length ?? 0) > 0;
const transcriptPasses = (m: Made) => m.passes.filter((p) => tellsTranscripts(p.told)).map((p) => p.at);
const settled = () => new Promise<void>((r) => setImmediate(r));

/// A session's transcript changed each second for `seconds` seconds, the clock moved a second after each.
async function everySecond(m: Made, seconds: number): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    m.copies.told(session());
    await m.clock.move(1_000);
  }
}

test("the transcript burst's wait is what S3 takes at most", () => {
  assert.equal(TRANSCRIPT_BURST_MIN_MS, S3_LEVEL_MIN_MS);
  assert.equal(TRANSCRIPT_BURST_MIN_MS, 60_000);
  assert.equal(TRANSCRIPT_GATHER_MS, 30_000);
});

test("a large head: a transcript change a second for 300 s is told a transcript pass a minute", async () => {
  const m = made("large", LARGE);
  await everySecond(m, 300);
  assert.deepEqual(transcriptPasses(m), [30_000, 90_000, 150_000, 210_000, 270_000], "a transcript pass each TRANSCRIPT_BURST_MIN_MS");
  const t = m.passes.filter((p) => tellsTranscripts(p.told));
  assert.equal(t[0]!.told.transcripts, true, "the run's first: whole");
  for (const p of t.slice(1)) assert.deepEqual([p.told.transcripts, p.told.transcriptSessions], [undefined, ["chat:a"]], "the session alone");
});

test("a small head: a transcript change a second is told a transcript pass each 30 s, as before", async () => {
  const m = made("small", SMALL);
  await everySecond(m, 300);
  assert.deepEqual(transcriptPasses(m), [30_000, 60_000, 90_000, 120_000, 150_000, 180_000, 210_000, 240_000, 270_000, 300_000]);
});

test("a large head: the first transcript change after TRANSCRIPT_BURST_MIN_MS of quiet waits TRANSCRIPT_GATHER_MS; less quiet, what is left", async () => {
  const m = made("quiet", LARGE);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  const last = transcriptPasses(m)[0]!;
  await m.clock.move(TRANSCRIPT_BURST_MIN_MS);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  assert.deepEqual(transcriptPasses(m), [last, last + TRANSCRIPT_BURST_MIN_MS + TRANSCRIPT_GATHER_MS], "quiet: TRANSCRIPT_GATHER_MS");
  // Less quiet: what is left of it, never less than TRANSCRIPT_GATHER_MS.
  const second = transcriptPasses(m)[1]!;
  await m.clock.move(10_000);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_BURST_MIN_MS - 10_000 - 1);
  assert.equal(transcriptPasses(m).length, 2, "not yet");
  await m.clock.move(1);
  assert.equal(transcriptPasses(m)[2], second + TRANSCRIPT_BURST_MIN_MS, "TRANSCRIPT_BURST_MIN_MS after the last");
  const third = transcriptPasses(m)[2]!;
  await m.clock.move(50_000);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  assert.equal(transcriptPasses(m)[3], third + 50_000 + TRANSCRIPT_GATHER_MS, "never less than TRANSCRIPT_GATHER_MS");
});

test("a burst's wait is cut short by the clock gone back and a deletion", async () => {
  const m = made("shorter", LARGE);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  m.copies.told(session());
  await m.clock.move(1_000);
  assert.equal(transcriptPasses(m).length, 1, "the burst waits");
  // The station's clock goes back a minute (the timers keep their own).
  const back = m.fibers.now.bind(m.fibers);
  m.fibers.now = () => back() - 60_000;
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  assert.equal(transcriptPasses(m).length, 2, "TRANSCRIPT_GATHER_MS after the change, not what was left of the burst");
  m.fibers.now = back;
  // A deletion while a burst waits: the transcripts whole with the chats' next pass, the gathering taken.
  m.copies.told(session());
  await m.clock.move(1_000);
  const before = m.passes.length;
  m.copies.told(removed);
  await m.clock.move(1_000);
  assert.equal(m.passes.length, before + 1, "the deletion at once");
  assert.equal(m.passes.at(-1)!.told.transcripts, true, "the transcripts whole with it");
  await m.clock.move(2 * TRANSCRIPT_BURST_MIN_MS);
  assert.equal(m.passes.length, before + 1, "nothing waits after it");
});

test("a whole sweep wanted (what places want changed) cuts a burst's wait short to TRANSCRIPT_GATHER_MS", async () => {
  const target: NormalizedS3Target = {
    id: "r2tr", name: "R2 Transcripts", endpoint: "http://127.0.0.1:9", region: "auto", bucket: "b", prefix: "p", forcePathStyle: true,
    accessKeyId: "AKIA_TEST", secretAccessKey: "SECRET_TEST", encryptionKey: "0".repeat(64), includeTranscripts: true,
    ws: HOME, legacy: true,
  };
  const m = made("config", LARGE);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  m.copies.told(session());
  await m.clock.move(1_000);
  const waiting = transcriptPasses(m).length;
  m.setBackup({ mode: "manual", stations: [], acceptOthers: true, s3: [target] } as unknown as NormalizedBackupConfig);
  const at = m.fibers.now();
  m.copies.configChanged();
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  const t = m.passes.filter((p) => tellsTranscripts(p.told));
  assert.equal(t.length, waiting + 1, "TRANSCRIPT_GATHER_MS after the change");
  assert.equal(t.at(-1)!.at, at + TRANSCRIPT_GATHER_MS);
  assert.equal(t.at(-1)!.told.transcripts, true, "whole");
});

test("a transcript pass over passes with more is timed from the whole one's end; a failed one times nothing", async () => {
  const m = made("more", LARGE);
  m.copies.told(session());
  await m.clock.move(1_000);
  m.setMore([true, true]);
  await m.clock.move(TRANSCRIPT_GATHER_MS - 1_000);
  assert.equal(m.passes.length, 4, "the chats' pass, then the transcripts' over three");
  assert.equal(tellsTranscripts(m.passes[3]!.told), false, "the passes going on tell none themselves");
  const ended = m.passes[3]!.at;
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_BURST_MIN_MS - 1);
  assert.equal(transcriptPasses(m).length, 1, "not yet");
  await m.clock.move(1);
  assert.equal(transcriptPasses(m).at(-1), ended + TRANSCRIPT_BURST_MIN_MS, "from the whole one's end");
  // A failed transcript pass times nothing: told again after the backoff, with its session.
  const second = transcriptPasses(m).at(-1)!;
  m.copies.told(session("chat:b"));
  await m.clock.move(TRANSCRIPT_BURST_MIN_MS - 1_000);
  m.failNext();
  await m.clock.move(1_000);
  assert.equal(transcriptPasses(m).at(-1), second + TRANSCRIPT_BURST_MIN_MS, "the failing one");
  const before = m.passes.length;
  await m.clock.move(5_000);
  assert.equal(m.passes.length, before + 1, "the retry");
  assert.deepEqual(m.passes.at(-1)!.told.transcriptSessions, ["chat:b"], "told again");
});

/// A large head's slow transcript pass under way as the next transcript gathering comes: it waits for the pass to end.
async function deferredDuringSlowTranscriptPass(m: Made): Promise<() => void> {
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  await m.clock.move(TRANSCRIPT_BURST_MIN_MS);
  m.copies.told(session());
  await m.clock.move(1_000);
  const release = m.hold();
  await m.clock.move(TRANSCRIPT_GATHER_MS - 1_000);
  assert.equal(transcriptPasses(m).length, 2, "the slow transcript pass begun");
  m.copies.told(session("chat:b"));
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  assert.equal(transcriptPasses(m).length, 2, "the gathering waits for it");
  return release;
}

test("a transcript gathering come while a slow transcript pass runs waits TRANSCRIPT_BURST_MIN_MS from its end", async () => {
  const m = made("defer", LARGE);
  const release = await deferredDuringSlowTranscriptPass(m);
  const releasedAt = m.fibers.now();
  release();
  await settled();
  await m.clock.move(TRANSCRIPT_BURST_MIN_MS - 1);
  assert.equal(transcriptPasses(m).length, 2, "not yet");
  await m.clock.move(1);
  assert.equal(transcriptPasses(m).at(-1), releasedAt + TRANSCRIPT_BURST_MIN_MS, "TRANSCRIPT_BURST_MIN_MS after it ended");
  assert.deepEqual(m.passes.filter((p) => tellsTranscripts(p.told)).at(-1)!.told.transcriptSessions, ["chat:b"]);
});

test("settle() while a transcript gathering waits for a slow pass leaves nothing waiting after it", async () => {
  const m = made("defer-settle", LARGE);
  const release = await deferredDuringSlowTranscriptPass(m);
  const settling = m.copies.settle();
  release();
  await settling;
  assert.deepEqual(m.passes.at(-1)!.told.transcriptSessions, ["chat:b"], "settle() took what was told");
  const n = m.passes.length;
  await settled();
  await m.clock.move(2 * TRANSCRIPT_BURST_MIN_MS);
  assert.equal(m.passes.length, n, "no pass after");
});

test("a deletion told while a transcript gathering waits for a slow pass cancels the wait; no pass after", async () => {
  const m = made("defer-removal", LARGE);
  const release = await deferredDuringSlowTranscriptPass(m);
  m.copies.told(removed);
  release();
  await settled();
  await m.clock.move(1_000);
  assert.equal(m.passes.at(-1)!.told.transcripts, true, "the deletion's pass tells the transcripts whole");
  const n = m.passes.length;
  await settled();
  await m.clock.move(2 * TRANSCRIPT_BURST_MIN_MS);
  assert.equal(m.passes.length, n, "no pass after");
});

test("close() while a transcript gathering waits for a slow pass leaves no pass after it", async () => {
  const m = made("defer-close", LARGE);
  const release = await deferredDuringSlowTranscriptPass(m);
  const closed = m.copies.close();
  release();
  await closed;
  const n = m.passes.length;
  await settled();
  await m.clock.move(2 * TRANSCRIPT_BURST_MIN_MS);
  assert.equal(m.passes.length, n, "no pass after close");
});

test("settle() tells what a transcript burst waits for at once", async () => {
  const m = made("settle", LARGE);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  m.copies.told(session("chat:b"));
  await m.clock.move(1_000);
  await m.copies.settle();
  assert.deepEqual(m.passes.at(-1)!.told.transcriptSessions, ["chat:b"]);
  const n = m.passes.length;
  await m.clock.move(2 * TRANSCRIPT_BURST_MIN_MS);
  assert.equal(m.passes.length, n, "nothing left waiting");
});

test("a gathering come while a transcript pass ended meanwhile waits only what is left of the burst, never TRANSCRIPT_GATHER_MS more", async () => {
  const m = made("left-short", SMALL);
  m.copies.told(session());
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  const last = transcriptPasses(m)[0]!;
  assert.equal(last, 30_000);
  // Gathered while the head is small (TRANSCRIPT_GATHER_MS), then the head grows large with the chats' next pass.
  await m.clock.move(25_000);
  m.copies.told(session());
  await m.clock.move(5_000);
  m.setHead(LARGE);
  m.copies.told(read);
  await m.clock.move(1_000);
  // At 85 s 5 s are left of the burst: told at 90 s, not 115 s.
  await m.clock.move(24_000);
  assert.equal(m.fibers.now(), 85_000);
  assert.equal(transcriptPasses(m).length, 1, "not at 85 s");
  await m.clock.move(5_000);
  assert.deepEqual(transcriptPasses(m), [last, last + TRANSCRIPT_BURST_MIN_MS], "what was left of the burst");
});

test("a whole sweep wanted while a gathering waits for a slow transcript pass goes with the next pass, not a burst later", async () => {
  const target: NormalizedS3Target = {
    id: "r2tr", name: "R2 Transcripts", endpoint: "http://127.0.0.1:9", region: "auto", bucket: "b", prefix: "p", forcePathStyle: true,
    accessKeyId: "AKIA_TEST", secretAccessKey: "SECRET_TEST", encryptionKey: "0".repeat(64), includeTranscripts: true,
    ws: HOME, legacy: true,
  };
  const m = made("defer-whole", LARGE);
  const release = await deferredDuringSlowTranscriptPass(m);
  m.setBackup({ mode: "manual", stations: [], acceptOthers: true, s3: [target] } as unknown as NormalizedBackupConfig);
  m.copies.configChanged();
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  const n = m.passes.length;
  release();
  await settled();
  await m.clock.move(0);
  await settled();
  assert.equal(m.passes.length, n + 1, "the whole sweep right after the slow pass");
  assert.equal(m.passes.at(-1)!.told.transcripts, true);
});

test("a transcript change during a whole sweep under way waits TRANSCRIPT_GATHER_MS, its session told alone", async () => {
  const m = made("sweeping", LARGE);
  m.copies.told(session());
  await m.clock.move(1_000);
  // The run's first transcript pass at 30 s sweeps whole over three passes, the second (the 3rd asked) slow.
  m.setMore([true, true]);
  const release = m.holdAt(3);
  await m.clock.move(TRANSCRIPT_GATHER_MS - 1_000);
  assert.equal(m.passes.length, 3, "the sweep under way, its second pass slow");
  assert.equal(m.passes[1]!.told.transcripts, true, "whole");
  m.copies.told(session("chat:b"));
  await m.clock.move(TRANSCRIPT_GATHER_MS);
  release();
  await settled();
  await m.clock.move(0);
  await settled();
  const t = m.passes.filter((p) => p.told.transcriptSessions?.includes("chat:b"));
  assert.equal(t.length, 1, "told once");
  assert.equal(t[0]!.at, 60_000, "TRANSCRIPT_GATHER_MS after, as the slow pass ends");
  assert.equal(t[0]!.told.transcripts, undefined, "alone, mid-sweep");
});

test("a pass going on after more failing keeps the transcript pass under way: its end timed as the retry ends", async () => {
  const m = made("more-fail", LARGE);
  m.copies.told(session());
  await m.clock.move(1_000);
  // The transcript pass at 30 s answers more; the pass going on (the 3rd asked) fails; its retry 5 s later ends it.
  m.setMore([true]);
  m.failAt(3);
  await m.clock.move(TRANSCRIPT_GATHER_MS - 1_000);
  assert.equal(m.passes.length, 3, "the transcript pass and the one going on");
  await m.clock.move(5_000);
  assert.equal(m.passes.length, 4, "the retry");
  const ended = m.passes[3]!.at;
  m.copies.told(session());
  await m.clock.move(ended + TRANSCRIPT_BURST_MIN_MS - m.fibers.now() - 1);
  assert.equal(transcriptPasses(m).length, 1, "the burst waits from the retry's end");
  await m.clock.move(1);
  assert.deepEqual(transcriptPasses(m), [30_000, ended + TRANSCRIPT_BURST_MIN_MS]);
});
